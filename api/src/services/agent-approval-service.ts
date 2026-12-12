// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Human approvals of agent tool calls, the run's receipts and its event stream (R3-09, R3-10).
 *
 * A run that needs a human sits in `requires_action` with its step pending in the event log. A
 * decision (approve or deny) is recorded with a compare-and-set, the run goes back to `queued`
 * and a worker resumes it from the log: an approved call runs once, a denied one is refused and
 * the model is told. The decision is paid like the start of a run (`max_cost`): the hold the run
 * was admitted with was settled when it paused, and the rest of the run is charged to the new one.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { ApplicationError, ResourceNotFoundError } from '@/utils/custom-errors';
import { PgApprovalStore, type ApprovalRecord, type ApprovalStore } from '@/core/agents/approvals/approval-store';
import { PgReceiptStore } from '@/core/agents/policy/pg-receipt-store';
import {
  ReceiptKeyUnavailableError,
  receiptKeyFor,
  verifyReceiptChain,
  type ReceiptStore,
  type ReceiptVerification,
  type ToolReceipt,
} from '@/core/agents/policy/tool-receipts';
import { PgAgentRunStore, type AgentRunStore } from '@/core/agents/durable/agent-run-store';
import { releasePaidHandOff, type PaidHandOff } from '@/services/paid-route-admission';
import { agentRunQueueService } from '@/services/agent-run-queue-service';
import { serializeAgentRun } from '@/services/agent-service';

const log = logger.child({ service: 'agent-approvals' });

function serializeApproval(record: ApprovalRecord): Record<string, unknown> {
  return {
    id: record.id,
    object: 'agent.run.approval',
    run_id: record.runId,
    step_index: record.stepIndex,
    tool_call_id: record.toolCallId,
    tool_name: record.toolName,
    call_digest: record.callDigest,
    risk_classes: record.riskClasses,
    rule: record.rule,
    reason: record.reason,
    status: record.status,
    requested_at: Math.floor(record.requestedAt.getTime() / 1000),
    expires_at: Math.floor(record.expiresAt.getTime() / 1000),
    decided_at: record.decidedAt ? Math.floor(record.decidedAt.getTime() / 1000) : null,
  };
}

/** One run event in the shape of the AG-UI event vocabulary (type names), without tool outputs. */
function toRunEvent(event: Awaited<ReturnType<AgentRunStore['listEvents']>>[number]): Record<string, unknown> {
  const base = { seq: event.seq, attempt: event.attempt, timestamp: event.createdAtMs };
  const payload = event.payload as Record<string, unknown>;
  switch (event.kind) {
    case 'run_started':
      return { ...base, type: 'RUN_STARTED' };
    case 'model_turn': {
      const turn = (payload.turn ?? {}) as { content?: string; toolCalls?: Array<{ id: string; name: string }> };
      return { ...base, type: 'STEP_STARTED', step: event.stepIndex, content: turn.content ?? null, tool_calls: (turn.toolCalls ?? []).map((c) => ({ id: c.id, name: c.name })) };
    }
    case 'tool_call_started':
      return { ...base, type: 'TOOL_CALL_START', step: event.stepIndex, tool_call_id: event.toolCallId, tool_name: payload.name ?? null };
    case 'tool_call_confirmed': {
      const record = (payload.record ?? {}) as { name?: string; success?: boolean; refusedReason?: string };
      return { ...base, type: 'TOOL_CALL_END', step: event.stepIndex, tool_call_id: event.toolCallId, tool_name: record.name ?? null, success: record.success ?? null, refused_reason: record.refusedReason ?? null };
    }
    case 'step_completed':
      return { ...base, type: 'STEP_FINISHED', step: event.stepIndex };
    default:
      return { ...base, type: 'RUN_FINISHED', stop_reason: payload.stopReason ?? null };
  }
}

export class AgentApprovalService {
  constructor(
    private readonly approvals: ApprovalStore = new PgApprovalStore(),
    private readonly receipts: ReceiptStore = new PgReceiptStore(),
    private readonly runs: AgentRunStore = new PgAgentRunStore()
  ) {}

  private async requireRun(organizationId: string, runId: string) {
    const run = await prisma.agentRun.findFirst({ where: { id: runId, organizationId } });
    if (!run) throw new ResourceNotFoundError('Agent run', runId);
    return run;
  }

  async list(organizationId: string, runId: string): Promise<Record<string, unknown>[]> {
    await this.requireRun(organizationId, runId);
    return (await this.approvals.list(organizationId, runId)).map(serializeApproval);
  }

  /** Record the decision and resume the run under `billing`. */
  async decide(params: {
    organizationId: string;
    runId: string;
    approvalId: string;
    decision: 'approved' | 'denied';
    actor: string | null;
    note: string | null;
    billing?: PaidHandOff;
  }): Promise<{ approval: Record<string, unknown>; run: Record<string, unknown> }> {
    const run = await this.requireRun(params.organizationId, params.runId);
    if (run.status !== 'requires_action') {
      throw new ApplicationError(`Run ${params.runId} is not waiting for an approval (status: ${run.status})`, 409, 'run_not_waiting_for_approval');
    }
    const decided = await this.approvals.decide(params.organizationId, params.runId, params.approvalId, params.decision, params.actor, params.note, new Date());
    if (!decided) throw new ApplicationError('The approval is not pending (unknown, already decided or expired)', 409, 'approval_not_pending');
    const resumed = await prisma.agentRun.updateMany({
      where: { id: params.runId, organizationId: params.organizationId, status: 'requires_action' },
      data: { status: 'queued' },
    });
    if (resumed.count !== 1) throw new ApplicationError('The run changed state while the decision was recorded', 409, 'run_not_waiting_for_approval');
    try {
      await agentRunQueueService.enqueue(
        {
          runId: run.id,
          agentId: run.agentId,
          organizationId: params.organizationId,
          ...(run.userId ? { userId: run.userId } : {}),
          priority: 1,
          queuedAt: Date.now(),
          ...(params.billing ? { billing: params.billing } : {}),
        },
        { jobId: `${run.id}-approval-${decided.id}` }
      );
    } catch (error) {
      log.error({ runId: run.id, error: String(error) }, 'resuming an approved agent run failed; the run waits again');
      await prisma.agentRun.updateMany({ where: { id: run.id, status: 'queued' }, data: { status: 'requires_action' } });
      throw new ApplicationError('Run queue is not available', 503, 'run_queue_unavailable');
    }
    const latest = await this.requireRun(params.organizationId, params.runId);
    return { approval: serializeApproval(decided), run: serializeAgentRun(latest) };
  }

  async receiptsOf(organizationId: string, runId: string): Promise<{ receipts: ToolReceipt[]; verification: ReceiptVerification | { valid: false; count: number; reason: 'key_unavailable' } }> {
    await this.requireRun(organizationId, runId);
    const receipts = await this.receipts.list(organizationId, runId);
    try {
      return { receipts, verification: verifyReceiptChain(organizationId, receipts, receiptKeyFor(organizationId)) };
    } catch (error) {
      if (error instanceof ReceiptKeyUnavailableError) return { receipts, verification: { valid: false, count: receipts.length, reason: 'key_unavailable' } };
      throw error;
    }
  }

  async eventsOf(organizationId: string, runId: string, afterSeq: number): Promise<Record<string, unknown>[]> {
    await this.requireRun(organizationId, runId);
    const events = await this.runs.listEvents(runId, organizationId);
    return events.filter((event) => event.seq > afterSeq).map(toRunEvent);
  }
}

/** Release the hold of a decision that did not resume the run. */
export async function releaseDecisionHold(billing: PaidHandOff | undefined, reason: string): Promise<void> {
  if (billing) await releasePaidHandOff(billing, reason);
}
