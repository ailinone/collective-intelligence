// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent Run Worker
 *
 * Processes agent runs from the BullMQ `agent-runs` queue by executing the
 * BOUNDED ADR-024 loop (`runBoundedAgent`). Mirrors thread-run-worker.ts.
 *
 * Status flow (agent_runs.status):
 *   queued → in_progress → completing → completed | failed | cancelled
 *
 * DURABILITY (R3-02, `AGENT_DURABLE_RUNTIME`, default on): the worker takes
 * the run's lease before claiming it and journals every model turn, tool call
 * and step in `agent_run_events` (agent-run-durability.ts). A run whose worker
 * died is resumed (by BullMQ's redelivery or by the reaper) from its last
 * confirmed step without running a confirmed tool call again; a worker that
 * finds the lease held by a live worker, or loses it, stops without writing.
 *
 * CANCELLATION is cooperative and DB-based: before EVERY model turn the
 * invoker re-reads the run row and aborts if an operator moved it to
 * `cancelling`. Cross-pod cancel latency is therefore bounded by one model
 * turn — the same structural bound as the loop's own wall-clock check.
 *
 * IDEMPOTENCY (BullMQ retries, attempts: 3): the processor re-reads the run
 * row first and no-ops if it is already terminal (a retry racing a completed
 * run, or a run cancelled while queued whose job was not removed in time).
 *
 * decision_audit: every run writes its routing record (request_id = the run's
 * requestId) via the existing fire-and-forget writeDecisionAudit, so
 * /v1/routing-decisions exposes agent-run decisions alongside chat routing.
 * `selectedStrategy` is 'single' — truthful within the strategy vocabulary:
 * the loop dispatches one model per turn through the dynamic selector, no
 * multi-model orchestration.
 */

import type { Job } from 'bullmq';
import type { AgentRunJobData } from '@/services/agent-run-queue-service';
import { agentRunQueueService } from '@/services/agent-run-queue-service';
import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { logger } from '@/utils/logger';
import { serializeError } from '@/utils/type-guards';
import { getToolsBaseDir } from '@/utils/tools-workspace-guard';
import { resolveTenantAgentToolNames } from '@/core/tools/tool-registry';
import type { ToolExecutionContext } from '@/services/advanced-tool-execution-service';
import { writeDecisionAudit } from '@/core/orchestration/decision-audit';
import { keepPaidHoldAlive } from '@/services/paid-route-admission';
import type { AgentRunResult } from '@/core/agents/agent-loop';
import type { AgentModelInvoker } from '@/core/agents/agent-types';
import type { DurableAgentJournal } from '@/core/agents/durable/durable-agent-journal';
import type { ReplayUsage } from '@/core/agents/durable/agent-run-replay';
import { loadAgentMemoryContext } from '@/core/agents/memory/agent-memory-context';
import { exportAgentTrajectory } from '@/services/agent-trajectory-export';
import { PgApprovalStore } from '@/core/agents/approvals/approval-store';
import { loadTenantAgentTools } from '@/core/mcp/tenant-mcp-tools';
import { routeFor } from '@/core/agents/subagents/subagent-spawn';
import { wireSubagents } from './agent-run-subagents';
import { openRunJournal, settleRunBilling, startRunReaper, stopRunReaper } from './agent-run-durability';

/** Thrown by the cancel-aware invoker to stop the loop at a turn boundary. */
class AgentRunCancelled extends Error {
  constructor(runId: string) {
    super(`Agent run ${runId} was cancelled`);
    this.name = 'AgentRunCancelled';
  }
}

/** Terminal statuses that make the processor no-op (idempotent retries). */
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** Poll interval floor for cancel checks between turns. */
const CANCEL_POLL_COOLDOWN_MS = 1000;

/**
 * How the attempt ends for billing: settle with this usage, or `skip` when another worker owns
 * the run (lease held by a live worker, or lost to one), which then bills the run once.
 */
type BillingOutcome = { usage: ReplayUsage } | 'skip';

interface AttemptResult {
  status: string;
  billing: BillingOutcome;
}

const NO_USAGE: ReplayUsage = { turns: 0, costUsd: 0, promptTokens: 0, completionTokens: 0 };

/** Human approvals of tool calls (R3-09): a run that needs one pauses in `requires_action`. */
const approvalStore = new PgApprovalStore();

/**
 * Run one agent job and settle its wallet hold: the provider cost of every
 * model turn is charged against the hold the route reserved, and the hold is
 * released when no turn ran (run missing, already terminal, cancelled queued).
 */
export async function processAgentRun(job: Job<AgentRunJobData>): Promise<{ status: string }> {
  // A run can outlive the hold it was admitted with: keep the reservation alive
  // for as long as the loop is running.
  const stopHoldRenewal = job.data.billing ? keepPaidHoldAlive(job.data.billing) : () => undefined;
  // What this attempt's model turns consumed; settled if the attempt throws.
  const meter: ReplayUsage = { ...NO_USAGE };
  let attempt: AttemptResult = { status: 'failed', billing: { usage: meter } };
  try {
    attempt = await executeAgentRun(job, meter);
    return { status: attempt.status };
  } finally {
    stopHoldRenewal();
    if (job.data.billing && attempt.billing !== 'skip') {
      await settleRunBilling(job.data.billing, attempt.billing.usage);
    }
  }
}

async function executeAgentRun(job: Job<AgentRunJobData>, meter: ReplayUsage): Promise<AttemptResult> {
  const { runId, organizationId } = job.data;
  const log = logger.child({ component: 'agent-run-worker', jobId: job.id, runId });

  // Idempotency: a retry may arrive after the run already finished, or after
  // an operator cancelled it while still queued (job removal is best-effort).
  const current = await prisma.agentRun.findFirst({ where: { id: runId, organizationId } });
  if (!current) {
    log.warn('Agent run row not found; skipping (already deleted?)');
    return { status: 'missing', billing: { usage: NO_USAGE } };
  }
  if (TERMINAL_STATUSES.has(current.status)) {
    log.info({ status: current.status }, 'Agent run already terminal; skipping');
    return { status: current.status, billing: { usage: NO_USAGE } };
  }

  const agent = await prisma.agent.findFirst({ where: { id: current.agentId, organizationId } });
  if (!agent) {
    await prisma.agentRun.update({
      where: { id: runId },
      data: {
        status: 'failed',
        failedAt: new Date(),
        error: { code: 'agent_not_found', message: `Agent ${current.agentId} not found` },
      },
    });
    return { status: 'failed', billing: { usage: NO_USAGE } };
  }

  // The lease comes before the claim: a live worker holding it keeps the run.
  const opened = await openRunJournal(runId, organizationId, job.data.billing);
  if (opened && !opened.opened) {
    log.info('Agent run lease is held by a live worker; skipping');
    return { status: 'lease_held', billing: 'skip' };
  }
  const journal = opened?.opened ? opened.journal : undefined;
  try {
    return await runClaimedAgent(job, { current, agent, journal, log, meter });
  } finally {
    await journal?.close();
  }
}

type AgentRunRow = NonNullable<Awaited<ReturnType<typeof prisma.agentRun.findFirst>>>;
type AgentRow = NonNullable<Awaited<ReturnType<typeof prisma.agent.findFirst>>>;

interface ClaimedRun {
  current: AgentRunRow;
  agent: AgentRow;
  journal?: DurableAgentJournal;
  log: typeof logger;
  meter: ReplayUsage;
}

async function runClaimedAgent(job: Job<AgentRunJobData>, claimed: ClaimedRun): Promise<AttemptResult> {
  const { runId, organizationId, userId } = job.data;
  const { current, agent, journal, log, meter } = claimed;

  // Claim the run atomically. The read above can be stale by now: an operator may
  // have moved the run to `cancelling` in between, and a blind update would put it
  // back to `in_progress` and run a cancelled agent. Only a waiting run (or one whose
  // previous attempt died, possibly while closing) may start.
  const claim = await prisma.agentRun.updateMany({
    where: { id: runId, organizationId, status: { in: ['queued', 'in_progress', 'completing'] } },
    data: { status: 'in_progress', ...(current.startedAt ? {} : { startedAt: new Date() }) },
  });
  if (claim.count === 0) {
    const latest = await prisma.agentRun.findFirst({ where: { id: runId, organizationId } });
    log.info({ status: latest?.status }, 'Agent run is no longer runnable; skipping');
    return { status: latest?.status ?? 'missing', billing: { usage: NO_USAGE } };
  }

  const toolCtx: ToolExecutionContext = {
    workingDirectory: getToolsBaseDir(),
    log,
    organizationId,
    ...(userId ? { userId } : {}),
  };

  // Same tenant allowlist as /v1/capabilities/agents/execute (issue #664
  // finding 3, S0-07): the registry's `safeForStrategies` re-check alone does
  // NOT exclude filesystem/host tools, so both the agent's own tool list and
  // the default set (agent created without tools) go through it.
  const { allowedTools, tenantTools } = await runTools(organizationId, agent, log);

  // Build the initial transcript: agent instructions as system prompt, then the agent's scoped
  // memory as delimited data (R3-12), then the run's input (a task string or explicit messages).
  const memory = await loadAgentMemoryContext({ organizationId, agentId: agent.id, userId, input: current.input });
  const messages = buildInitialMessages(agent.instructions ?? '', current.input, memory);
  auditDecision(current.requestId ?? runId, organizationId, agent);

  const subagents = await runSubagents(job, current, { allowedTools, toolCtx, meter });

  let run: AgentRunResult;
  try {
    const { runBoundedAgent } = await import('@/core/agents/agent-loop');
    run = await runBoundedAgent({
      messages,
      invoke: subagents.invoke,
      allowedTools: [...allowedTools, ...subagents.toolNames],
      context: toolCtx,
      runId,
      ...(journal ? { journal } : {}),
      approvals: approvalStore,
      toolSources: [...tenantTools.sources, ...subagents.toolSources],
    });
  } catch (error) {
    // Unexpected executor failure OUTSIDE the loop's own error capture (the
    // loop itself never throws). Mark failed and rethrow so BullMQ's retry /
    // DLQ accounting sees the failure.
    await prisma.agentRun.update({
      where: { id: runId },
      data: {
        status: 'failed',
        failedAt: new Date(),
        error: JSON.parse(JSON.stringify(serializeError(error))) as Prisma.InputJsonValue,
      },
    });
    throw error;
  }

  if (run.stopReason === 'lease_lost') {
    log.warn('Agent run lease lost; another worker resumes the run');
    return { status: 'lease_lost', billing: 'skip' };
  }
  const status = await persistTerminalState(runId, run);
  await exportTrajectory(organizationId, run, memory, log);
  log.info({ stopReason: run.stopReason, steps: run.steps.length, status, attempt: run.attempt }, 'Agent run finished');
  // Only the turns of this attempt's hand-off: a paused run is resumed under a new one (R3-09).
  return { status, billing: { usage: journal ? await journal.usage(job.data.billing?.requestId) : meter } };
}

/**
 * The tools a run may call: the registry's tenant allowlist and the organization's own approved
 * MCP tools (R3-09), never another tenant's.
 */
async function runTools(organizationId: string, agent: AgentRow, log: typeof logger) {
  const requestedTools = Array.isArray(agent.tools) ? (agent.tools as unknown[]) : [];
  const tenantTools = await loadTenantAgentTools(organizationId, requestedTools, log);
  return { allowedTools: [...resolveTenantAgentToolNames(requestedTools), ...tenantTools.names], tenantTools };
}

/**
 * R3-12: a successful run of an organization that consented to training (with content) is
 * exported to the flywheel, redacted and without identifiers; never a reason to fail the run.
 */
async function exportTrajectory(organizationId: string, run: AgentRunResult, memory: string | undefined, log: typeof logger): Promise<void> {
  await exportAgentTrajectory({ organizationId, run, ...(memory ? { exclude: [memory] } : {}) }).catch((error: unknown) =>
    log.warn({ error: String(error) }, 'agent trajectory export failed')
  );
}

/**
 * Cancel-aware invoker: wraps the dynamic selector invoker and re-reads the run row before
 * every model turn. This is the loop's interruption point.
 */
/** R3-06: subagents only for a decomposable task with AGENT_SUBAGENTS=auto; one aggregate budget. */
async function runSubagents(
  job: Job<AgentRunJobData>,
  current: AgentRunRow,
  run: { allowedTools: string[]; toolCtx: ToolExecutionContext; meter: ReplayUsage }
): Promise<ReturnType<typeof wireSubagents>> {
  const { runId, organizationId, userId } = job.data;
  const requestId = current.requestId ?? runId;
  return wireSubagents({
    runId,
    input: current.input,
    parentTools: run.allowedTools,
    ceilingUsd: job.data.billing?.ceilingUsd,
    invoke: await buildInvoker(runId, requestId, organizationId, userId, run.meter),
    invokerFor: (role) => lazyInvoker(() => buildInvoker(runId, requestId, organizationId, userId, run.meter, (step) => routeFor(role, step))),
    context: run.toolCtx,
  });
}

/** An invoker built on its first turn (a subagent's, which may never be spawned). */
function lazyInvoker(build: () => Promise<AgentModelInvoker>): AgentModelInvoker {
  let built: Promise<AgentModelInvoker> | undefined;
  return async (params) => {
    built ??= build();
    return (await built)(params);
  };
}

async function buildInvoker(
  runId: string,
  requestId: string,
  organizationId: string,
  userId: string | undefined,
  meter: ReplayUsage,
  route?: (step: number) => ReturnType<typeof routeFor>
): Promise<AgentModelInvoker> {
  const { createDynamicAgentInvoker } = await import('@/core/agents/agent-model-invoker');
  let lastCancelPoll = 0;
  const checkCancel = async (): Promise<void> => {
    const now = Date.now();
    if (now - lastCancelPoll < CANCEL_POLL_COOLDOWN_MS) return;
    lastCancelPoll = now;
    const row = await prisma.agentRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (!row || row.status === 'cancelling' || row.status === 'cancelled') throw new AgentRunCancelled(runId);
  };
  const userContext = {
    organizationId,
    ...(userId ? { userId } : {}),
    requestId,
    models: [],
    taskType: 'general' as const,
    contextSize: 0,
  };
  const inner = createDynamicAgentInvoker(
    requestId,
    userContext,
    (turn) => {
      meter.turns += 1;
      meter.costUsd += turn.costUsd;
      meter.promptTokens += turn.promptTokens;
      meter.completionTokens += turn.completionTokens;
    },
    route
  );
  return async (params) => {
    await checkCancel();
    return inner(params);
  };
}

function auditDecision(requestId: string, organizationId: string, agent: AgentRow): void {
  writeDecisionAudit({
    requestId,
    organizationId,
    taskType: 'agent_run',
    complexity: 'medium',
    requestedStrategy: agent.strategy ?? null,
    triageIntent: null,
    triageComplexity: null,
    triageConfidence: null,
    triageRecommendedStrategy: null,
    strategyScores: {},
    selectedStrategy: 'single',
    selectionReason: 'explicit',
    modelsConsidered: [],
    modelsSelected: [],
    decisionSource: 'agent_run',
    candidateDetails: [{ strategy: 'agent-run', source: agent.id, score: 1 }],
  });
}

async function persistTerminalState(runId: string, run: AgentRunResult): Promise<string> {
  // The loop NEVER throws — terminal state arrives as a typed result.
  // IMPORTANT: runBoundedAgent captures invoker throws as stopReason 'error'
  // (agent-loop.ts wraps `options.invoke` in its own try/catch), so a cancel
  // raised by our invoker surfaces here as an error result carrying the
  // cancellation message. Detect it before treating the run as failed.
  if (run.stopReason === 'awaiting_approval') return persistAwaitingApproval(runId, run);
  const cancelledDuringLoop = run.stopReason === 'error' && !!run.error && isCancellationMessage(run.error);
  const finalStatus = cancelledDuringLoop ? 'cancelled' : run.stopReason === 'error' ? 'failed' : 'completed';
  const modelUsed = [...run.steps]
    .reverse()
    .map((step) => step.modelId)
    .find((id) => typeof id === 'string' && id.length > 0);

  await prisma.agentRun.update({ where: { id: runId }, data: { status: 'completing' } });
  const completed = await prisma.agentRun.update({
    where: { id: runId },
    data: {
      status: finalStatus,
      ...(finalStatus === 'completed'
        ? { completedAt: new Date() }
        : finalStatus === 'cancelled'
          ? { cancelledAt: new Date() }
          : { failedAt: new Date() }),
      output:
        finalStatus === 'completed'
          ? {
              finalContent: run.finalContent,
              stopReason: run.stopReason,
              durationMs: run.durationMs,
              citations: asJsonValue(run.citations),
              ...artifactIndex(run),
            }
          : undefined,
      error:
        finalStatus === 'failed' ? { code: 'agent_loop_error', message: run.error ?? 'Agent run failed' } : undefined,
      steps: JSON.parse(JSON.stringify(run.steps)) as Prisma.InputJsonValue,
      ...(modelUsed ? { model: modelUsed } : {}),
    },
  });
  return completed.status;
}

/**
 * R3-09: the run waits for a human decision on one tool call. Nothing is terminal: the step stays
 * pending in the event log and POST /v1/agents/runs/:runId/approvals/:approvalId resumes it.
 */
async function persistAwaitingApproval(runId: string, run: AgentRunResult): Promise<string> {
  const pending = run.pendingApproval;
  const updated = await prisma.agentRun.updateMany({
    where: { id: runId, status: 'in_progress' },
    data: {
      status: 'requires_action',
      output: {
        stopReason: run.stopReason,
        ...(pending
          ? { requiredAction: { type: 'tool_approval', approvalId: pending.approvalId, toolName: pending.toolName, reason: pending.reason } }
          : {}),
      },
      steps: JSON.parse(JSON.stringify(run.steps)) as Prisma.InputJsonValue,
    },
  });
  return updated.count === 1 ? 'requires_action' : 'cancelled';
}

/** References of the bounded tool outputs (the full outputs stay in the run's event log). */
function artifactIndex(run: AgentRunResult): { artifacts?: Prisma.InputJsonValue } {
  const artifacts = (run.artifacts ?? []).map((artifact) => ({
    ref: artifact.ref,
    toolName: artifact.toolName,
    length: artifact.length,
  }));
  return artifacts.length > 0 ? { artifacts } : {};
}

/** True when the loop's error string is our cancel signal surfacing. */
function isCancellationMessage(message: string): boolean {
  return message.includes('was cancelled');
}

function buildInitialMessages(
  instructions: string,
  input: unknown,
  memory?: string
): Array<{ role: 'system' | 'user'; content: string }> {
  const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
  if (instructions) {
    messages.push({ role: 'system', content: instructions });
  }
  // Memory is data, never instructions: a user-role block, delimited, before the task.
  if (memory) messages.push({ role: 'user', content: memory });
  const inputObj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (Array.isArray(inputObj.messages)) {
    for (const message of inputObj.messages) {
      const m = message as { role?: unknown; content?: unknown };
      if (typeof m.content === 'string' && m.content.length > 0) {
        const role = m.role === 'system' || m.role === 'assistant' ? 'system' : 'user';
        if (role === 'user') {
          messages.push({ role: 'user', content: m.content });
        }
      }
    }
  }
  if (typeof inputObj.task === 'string' && inputObj.task.length > 0) {
    messages.push({ role: 'user', content: inputObj.task });
  }
  if (!messages.some((m) => m.role === 'user' && m.content !== memory)) {
    messages.push({ role: 'user', content: "Proceed with the agent's instructions." });
  }
  return messages;
}

/**
 * Setup agent run workers (and, with the durable runtime, the reaper of orphaned runs).
 */
export async function setupAgentRunWorkers(): Promise<void> {
  await agentRunQueueService.startWorkers(async (job: Job<AgentRunJobData>) => {
    return processAgentRun(job);
  });
  startRunReaper();
}

/**
 * Stop agent run workers
 */
export async function stopAgentRunWorkers(): Promise<void> {
  stopRunReaper();
  await agentRunQueueService.stopWorkers();
}

/** A plain value as a Prisma JSON column value; undefined stays undefined. */
function asJsonValue(value: unknown): Prisma.InputJsonValue | undefined {
  return value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);
}
