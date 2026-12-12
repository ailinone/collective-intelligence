// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { BaseStrategy, mergeArtifacts, type StrategyMetadata } from '../base-strategy';
import { resolvePreferredExecutor, assembleExecutors } from './preferred-model-helper';
import { PROMPTS } from '../prompts/sota-system-prompts';
import { z } from 'zod/v3';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
  ModelExecution,
  Model,
} from '@/types';
import {
  isCogsBudgetBreached,
  resolveCogsBudgetDegradation,
  type DegradationResult,
} from '../strategy-degradation';
import { compareDeciders } from './decider-selection';
import {
  executionToFamilySignal,
  familyRunTotals,
  persistFamilyRunIfEnabled,
} from './family-persist';
import { redactPii } from '@/core/coordination/signal-validator';
import { executeWithDeadline } from './deadline-signal';
import { logger } from '@/utils/logger';
import { collectiveTaskText } from '../task-context';
import { renderPeerOutputs } from '../peer-output-blocks';

/**
 * Hierarchical Delegation Strategy — REAL manager→worker delegation (SOTA wave 2).
 *
 * Replaces the honest single-model stub (2026-07-11 → 2026-10-22). The manager
 * (pinned or highest-quality model) now:
 *   1. Decomposes the task into 2-6 worker sub-tasks with a dependency DAG
 *      (JSON contract, Zod-validated, one LLM repair attempt).
 *   2. Dispatches sub-tasks to worker models in topological order —
 *      independent sub-tasks run in parallel, dependent ones receive the
 *      upstream outputs as context. Worker calls use executeModelWithRetry
 *      (cross-provider failover) and walk the sorted pool when an adapter
 *      is missing.
 *   3. Synthesizes the worker components into the definitive answer
 *      (executeModelWithRetry on the manager slot, streamable via
 *      streamSynthesisWithFallback).
 *
 * Failure semantics are honest, not silent:
 *   - unparseable/empty plan (after repair) → single manager pass, reported
 *     as planCreated:false + singlePass:true (NEVER advertised as delegation)
 *   - failed sub-task → recorded in metadata.subtaskResults, downstream
 *     dependents skip its input, the manager is told to fill the gap
 *   - dependency cycle → remaining sub-tasks reported as skipped-cycle,
 *     synthesis still runs on what completed
 */
const log = logger.child({ component: 'hierarchical-strategy' });
const TIMEOUT_MS = Number(process.env.HIERARCHICAL_TIMEOUT_MS ?? 150000);

interface SubTask {
  id: string;
  task: string;
  depends_on: string[];
}

interface SubTaskResult {
  id: string;
  task: string;
  worker: string | null;
  status: 'completed' | 'failed' | 'skipped-cycle' | 'skipped-budget' | 'skipped-cancelled';
  dependsOn: string[];
  error?: string;
}

/** SOTA wave-4: recorded when the COGS margin guard cut the fan-out short. */
interface CogsBreachTrace {
  capUsd: number;
  spentUsd: number;
  skipped: number;
  degradation: DegradationResult;
}

const SubTaskSchema = z
  .array(
    z.object({
      id: z.string().min(1),
      task: z.string().min(1),
      depends_on: z.array(z.string()).optional().default([]),
    })
  )
  .max(6);

function parseSubTasks(content: string): SubTask[] | null {
  const match = content.match(/\[[\s\S]*\]/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  const result = SubTaskSchema.safeParse(parsed);
  if (!result.success) return null;
  return result.data.map((t) => ({ id: t.id, task: t.task.trim(), depends_on: t.depends_on }));
}

export class HierarchicalStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'hierarchical',
      name: 'hierarchical',
      displayName: 'Hierarchical Delegation',
      description:
        'Manager decomposes the task into a dependency DAG, dispatches sub-tasks to worker models (topological, cross-provider failover), then synthesizes the definitive answer.',
      minModels: 2,
      maxModels: 5,
      estimatedCostMultiplier: 3.0,
      estimatedQualityBoost: 0.25,
      estimatedDurationMultiplier: 3.0,
      suitableFor: ['code-generation', 'refactoring', 'analysis', 'debugging'],
    };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    const startTime = Date.now();
    return executeWithDeadline('Hierarchical', TIMEOUT_MS, context, (deadlineContext) =>
      this.executeCore(request, deadlineContext, startTime)
    );
  }

  private async executeCore(
    request: ChatRequest,
    context: OrchestrationContext,
    startTime: number
  ): Promise<OrchestrationResult> {
    const prep = await this.planAndDelegate(request, context);

    if (prep.mode === 'single-pass') {
      this.persistFamilyAudit(context, startTime, {
        executions: prep.executions,
        workerExecs: [],
        subtaskResults: [],
        completedCount: 0,
        totalSubTasks: 0,
        hops: 0,
        planCreated: false,
      });
      return {
        finalResponse: prep.directExec.response,
        strategyUsed: 'hierarchical',
        modelsUsed: prep.executions,
        totalCost: prep.executions.reduce((s, e) => s + e.cost, 0),
        totalDuration: Date.now() - startTime,
        toolArtifacts: mergeArtifacts(prep.executions),
        metadata: {
          strategy: 'hierarchical',
          manager: prep.manager.id,
          planCreated: false,
          singlePass: true,
        },
      };
    }

    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      modelName: prep.manager.name || prep.manager.id,
      summary: `Manager synthesizing ${prep.completedCount} worker components into the final answer.`,
    });

    const synthExec = await this.executeModelWithRetry(
      prep.managerAdapter,
      prep.manager,
      prep.synthReq,
      'synthesizer',
      context
    );
    prep.executions.push(synthExec);

    this.persistFamilyAudit(context, startTime, {
      executions: prep.executions,
      workerExecs: prep.workerExecs,
      subtaskResults: prep.subtaskResults,
      completedCount: prep.completedCount,
      totalSubTasks: prep.plan.length,
      hops: prep.hops,
      planCreated: true,
      synthesisExec: synthExec,
    });

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary: `Hierarchical complete: ${prep.completedCount}/${prep.plan.length} sub-tasks completed, ${prep.hops} dispatch wave(s).`,
    });

    const reasoningTracesMeta = prep.reasoningEnabled
      ? prep.executions
          .filter((e) => e.reasoning)
          .map((e) => ({
            model_id: e.modelId,
            model_name: e.modelName,
            role: e.role,
            reasoning: e.reasoning,
            reasoning_tokens: e.reasoningTokens,
          }))
      : undefined;

    return {
      finalResponse: synthExec.response,
      strategyUsed: 'hierarchical',
      modelsUsed: prep.executions,
      totalCost: prep.executions.reduce((s, e) => s + e.cost, 0),
      totalDuration: Date.now() - startTime,
      // Measurable completion ratio — never a hardcoded quality constant.
      qualityScore: prep.plan.length > 0 ? prep.completedCount / prep.plan.length : undefined,
      toolArtifacts: mergeArtifacts(prep.executions),
      metadata: {
        strategy: 'hierarchical',
        manager: prep.manager.id,
        planCreated: true,
        subTasks: prep.plan.length,
        subtaskResults: prep.subtaskResults,
        hops: prep.hops,
        ...(prep.cogsBreach
          ? {
              cogs_budget_breach: {
                capUsd: prep.cogsBreach.capUsd,
                spentUsd: prep.cogsBreach.spentUsd,
                skipped: prep.cogsBreach.skipped,
                degradationPath: prep.cogsBreach.degradation.degradationPath,
                degradationReason: prep.cogsBreach.degradation.degradationReason,
              },
            }
          : {}),
        ...(reasoningTracesMeta?.length ? { reasoning_traces: reasoningTracesMeta } : {}),
      },
    };
  }

  /**
   * Shared by executeCore() (buffered) and executeStream() (real token
   * streaming): phases 1+2 — plan decomposition and topological worker
   * dispatch — are IDENTICAL for both paths. Only phase 3 (manager
   * synthesis) differs. Returns either a 'single-pass' answer (plan
   * unparseable/empty after repair — that IS the final answer, already
   * executed) or everything needed to run/stream the manager synthesis.
   */
  private async planAndDelegate(
    request: ChatRequest,
    context: OrchestrationContext
  ): Promise<
    | {
        mode: 'single-pass';
        manager: Model;
        directExec: ModelExecution;
        executions: ModelExecution[];
      }
    | {
        mode: 'synthesize';
        synthReq: ChatRequest;
        managerAdapter: import('@/providers/base/provider-adapter').ProviderAdapter;
        manager: Model;
        executions: ModelExecution[];
        plan: SubTask[];
        subtaskResults: SubTaskResult[];
        /** Attempted workers with their dispatch wave — audit-trail mapping (0018). */
        workerExecs: Array<{ id: string; exec: ModelExecution; wave: number }>;
        completedCount: number;
        hops: number;
        reasoningEnabled: boolean;
        lastWorkerOutput: string;
        cogsBreach?: CogsBreachTrace;
      }
  > {
    const models = this.getEligibleModels(context);
    if (models.length < 2) throw new Error('Hierarchical strategy requires at least 2 models');

    // Caminho-C Q2 cross-strategy honor: pin biases the manager slot
    // (sorted[0]) — the model that plans AND synthesizes.
    const preference = resolvePreferredExecutor(models, context, []);
    if (preference.pinReason === 'pin-not-in-pool') {
      log.warn(
        {
          requestId: context.requestId,
          requestedModel: preference.requestedId,
          poolSize: models.length,
        },
        'Hierarchical: requested model not in operational pool — falling back to quality-sorted manager'
      );
    }
    const sorted = assembleExecutors(
      preference,
      models.length,
      // SOTA wave 4.2 decider-first: the manager plans AND synthesizes the
      // whole fan-in — scored, not raw-quality-sorted (flag-gated, exact
      // legacy parity when OFF).
      (a, b) =>
        compareDeciders(a, b, {
          legacyDefaultQuality: 0.5,
          fanInOutputs: Math.min(5, models.length),
        })
    );
    let manager: Model = sorted[0];
    const workers = sorted.slice(0, Math.min(5, sorted.length));
    const reasoningEnabled = this.isReasoningEnabled(request);
    const executions: ModelExecution[] = [];
    const originalTask = collectiveTaskText(request);

    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    // Local binding: TS loses the `this.x` optional-property narrowing across
    // the awaits below (hence the non-null use sites would each re-check).
    const getAdapterForModel = this.getAdapterForModel;

    // Single-candidate-bail pattern (same as multi-hop): walk `sorted` for
    // an operational manager adapter instead of hard-failing on sorted[0].
    let managerAdapter = await getAdapterForModel(manager, context);
    if (!managerAdapter) {
      for (let i = 1; i < sorted.length; i++) {
        const candidate = sorted[i];
        const adapter = await getAdapterForModel(candidate, context);
        if (adapter) {
          log.warn(
            { requestId: context.requestId, primary: manager.name, fallback: candidate.name },
            'Hierarchical manager: primary had no adapter, using fallback from sorted pool'
          );
          manager = candidate; // `manager` is a local rebinding of the plan+synthesize slot
          managerAdapter = adapter;
          break;
        }
      }
    }
    if (!managerAdapter) throw new Error('No operational manager in candidate pool');

    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: [manager.name || manager.id],
      summary: 'Hierarchical: manager planning the delegation.',
    });

    // ── Phase 1: decompose into sub-tasks (JSON contract + one repair) ──
    const planSystem = this.withReasoningPrompt(PROMPTS.hierarchicalPlanner, request, manager);
    const decomposeReq: ChatRequest = {
      ...request,
      messages: [{ role: 'system', content: planSystem }, ...request.messages],
      response_format: { type: 'json_object' },
      max_tokens: 800,
      temperature: 0.2,
    };
    const decomposeExec = await this.executeModelWithRetry(
      managerAdapter,
      manager,
      decomposeReq,
      'planner',
      context
    );
    executions.push(decomposeExec);

    const decomposeContent = decomposeExec.response?.choices?.[0]?.message?.content;
    let rawContent = typeof decomposeContent === 'string' ? decomposeContent : '';
    let plan: SubTask[] | null = decomposeExec.success ? parseSubTasks(rawContent) : null;

    if (!plan && decomposeExec.success) {
      // One LLM repair attempt (same pattern as war-room decompose).
      const repairReq: ChatRequest = {
        ...request,
        messages: [
          { role: 'system', content: planSystem },
          ...request.messages,
          {
            role: 'user',
            content: `Your previous response was not the required JSON array. Respond with ONLY the JSON array of sub-tasks — [{"id": "...", "task": "...", "depends_on": ["..."]}] — or [] if the task needs a single pass.`,
          },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 800,
        temperature: 0,
      };
      const repairExec = await this.executeModelWithRetry(
        managerAdapter,
        manager,
        repairReq,
        'planner',
        context
      );
      executions.push(repairExec);
      const repairContent = repairExec.response?.choices?.[0]?.message?.content;
      rawContent = typeof repairContent === 'string' ? repairContent : '';
      plan = repairExec.success ? parseSubTasks(rawContent) : null;
    }

    if (!plan || plan.length === 0) {
      // Honest degradation: the manager answers directly. Reported as a
      // single pass, NEVER dressed up as delegation.
      const directExec = await this.executeModelWithRetry(
        managerAdapter,
        manager,
        request,
        'primary',
        context
      );
      executions.push(directExec);
      return { mode: 'single-pass', manager, directExec, executions };
    }

    // Drop depends_on entries pointing at unknown ids so they can never
    // wedge the topological loop.
    const knownIds = new Set(plan.map((t) => t.id));
    plan = plan.map((t) => ({ ...t, depends_on: t.depends_on.filter((d) => knownIds.has(d)) }));

    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 1,
      totalRounds: plan.length + 2,
      summary: `Plan created: ${plan.length} sub-tasks. Dispatching workers.`,
    });

    // ── Phase 2: topological worker dispatch ─────────────────────────────
    const answers = new Map<string, string>();
    const completed = new Set<string>();
    // A task gets ONE dispatch attempt: executeModelWithRetry already does
    // provider-level failover, so a second wave must never re-attempt a task
    // whose execution failed — otherwise it burns a wave per iteration until
    // maxIterations and duplicates its failure in subtaskResults.
    const attempted = new Set<string>();
    const subtaskResults: SubTaskResult[] = [];
    const workerExecs: Array<{ id: string; exec: ModelExecution; wave: number }> = [];
    let hops = 0;
    const maxIterations = plan.length + 1;
    let workerCursor = 0;
    let cogsBreach: CogsBreachTrace | undefined;

    while (completed.size < plan.length && hops < maxIterations) {
      hops++;
      const ready = plan.filter(
        (t) =>
          !completed.has(t.id) &&
          !attempted.has(t.id) &&
          t.depends_on.every((d) => completed.has(d))
      );
      if (ready.length === 0) {
        log.warn(
          { requestId: context.requestId, completed: completed.size, total: plan.length },
          'Hierarchical: no ready sub-tasks — cycle in the dependency DAG'
        );
        break;
      }

      // Whole-request backstop: once the engine's request signal is aborted
      // (overall deadline fired, client gone), no further worker dispatch may
      // START. boundModelExecution would abandon each call anyway (parent
      // signal already aborted) — this stops the loop itself and surfaces the
      // stop honestly in subtaskResults instead of a wave of per-call
      // deadline failures, mirroring the COGS skip pattern below. Synthesis
      // still runs on what completed.
      if (context.signal?.aborted) {
        log.warn(
          {
            requestId: context.requestId,
            completed: completed.size,
            skipped: plan.length - completed.size,
          },
          'Hierarchical: request signal aborted — skipping remaining sub-tasks'
        );
        for (const t of plan) {
          if (completed.has(t.id)) continue;
          attempted.add(t.id);
          subtaskResults.push({
            id: t.id,
            task: t.task,
            worker: null,
            status: 'skipped-cancelled',
            dependsOn: t.depends_on,
            error: 'request deadline exceeded or client disconnected before dispatch',
          });
        }
        break;
      }

      // SOTA wave-4 COGS margin guard: project the next wave's cost from the
      // average cost per executed call so far (conservative — planner calls
      // inflate the average) and refuse to fan out past the tier's COGS cap.
      // Breach ⇒ remaining sub-tasks are skipped-budget, the degradation
      // trace is recorded, and synthesis still runs on what completed.
      const cogsCap = context.cogsBudgetUsd;
      if (cogsCap !== undefined) {
        const spentUsd = executions.reduce((s, e) => s + e.cost, 0);
        const perCallAvg = executions.length ? spentUsd / executions.length : 0;
        const projectedWaveCost = spentUsd + perCallAvg * ready.length;
        if (isCogsBudgetBreached(cogsCap, projectedWaveCost)) {
          const degradation = resolveCogsBudgetDegradation(
            'hierarchical',
            models.length,
            spentUsd,
            cogsCap
          );
          log.warn(
            {
              requestId: context.requestId,
              capUsd: cogsCap,
              spentUsd,
              projectedWaveCost,
              skipped: ready.length,
            },
            'Hierarchical: COGS budget breached — skipping remaining sub-tasks'
          );
          for (const t of plan) {
            if (completed.has(t.id)) continue;
            attempted.add(t.id);
            subtaskResults.push({
              id: t.id,
              task: t.task,
              worker: null,
              status: 'skipped-budget',
              dependsOn: t.depends_on,
            });
          }
          cogsBreach = {
            capUsd: cogsCap,
            spentUsd,
            skipped: plan.length - completed.size,
            degradation,
          };
          break;
        }
      }

      const wave = await Promise.all(
        ready.map(async (t) => {
          attempted.add(t.id);
          const dispatchWave = hops;
          // Raw on purpose: the hierarchicalWorker catalog role delimits it (untrusted-delimiting.ts).
          const upstream = t.depends_on
            .filter((d) => answers.has(d))
            .map((d) => `### ${d}\n${answers.get(d)}`)
            .join('\n\n');

          // Round-robin worker selection; walk the sorted pool when the
          // picked worker has no operational adapter. The manager itself is
          // a legitimate worker candidate (it is in `sorted`).
          // workers is a non-empty slice of `sorted`; the modulo cursor can
          // never produce an out-of-range index.
          let worker = workers[workerCursor++ % workers.length] as Model;
          let adapter = await getAdapterForModel(worker, context);
          if (!adapter) {
            for (const candidate of sorted) {
              if (candidate.id === worker.id) continue;
              const a = await getAdapterForModel(candidate, context);
              if (a) {
                log.warn(
                  {
                    requestId: context.requestId,
                    subTask: t.id,
                    primary: worker.name,
                    fallback: candidate.name,
                  },
                  'Hierarchical worker: primary had no adapter, using fallback from sorted pool'
                );
                worker = candidate;
                adapter = a;
                break;
              }
            }
          }
          if (!adapter) {
            return {
              result: {
                id: t.id,
                task: t.task,
                worker: null,
                status: 'failed' as const,
                dependsOn: t.depends_on,
                error: 'no operational worker in candidate pool',
              } satisfies SubTaskResult,
            };
          }

          const workerReq: ChatRequest = {
            ...request,
            messages: [
              {
                role: 'system',
                content: this.withReasoningPrompt(
                  PROMPTS.hierarchicalWorker(t.id, t.task, upstream),
                  request,
                  worker
                ),
              },
              { role: 'user', content: t.task },
            ],
          };

          const exec = reasoningEnabled
            ? await this.executeModelWithReasoning(adapter, worker, workerReq, 'worker')
            : await this.executeModelWithRetry(adapter, worker, workerReq, 'worker', context);
          executions.push(exec);
          workerExecs.push({ id: t.id, exec, wave: dispatchWave });

          const workerContent = exec.response?.choices?.[0]?.message?.content;
          const content = typeof workerContent === 'string' ? workerContent : '';
          if (exec.success && content.trim()) {
            return {
              result: {
                id: t.id,
                task: t.task,
                worker: worker.id,
                status: 'completed' as const,
                dependsOn: t.depends_on,
              } satisfies SubTaskResult,
              output: content,
            };
          }
          return {
            result: {
              id: t.id,
              task: t.task,
              worker: worker.id,
              status: 'failed' as const,
              dependsOn: t.depends_on,
              error: exec.success ? 'empty worker response' : (exec.error ?? 'execution failed'),
            } satisfies SubTaskResult,
          };
        })
      );

      for (const w of wave) {
        subtaskResults.push(w.result);
        if (w.result.status === 'completed' && 'output' in w && w.output) {
          answers.set(w.result.id, w.output);
          completed.add(w.result.id);
        }
      }

      this.emitObserverEvent(context, {
        type: 'round_complete',
        round: hops + 1,
        totalRounds: plan.length + 2,
        summary: `Dispatch wave ${hops}: ${ready.length} sub-task(s) attempted (${completed.size}/${plan.length} complete).`,
      });
    }

    for (const t of plan) {
      if (!completed.has(t.id) && !subtaskResults.some((r) => r.id === t.id)) {
        subtaskResults.push({
          id: t.id,
          task: t.task,
          worker: null,
          status: 'skipped-cycle',
          dependsOn: t.depends_on,
        });
      }
    }

    // ── Phase 3 request build — execution owned by the two callers ───────
    const completedCount = completed.size;
    // R1-31: worker components reach the synthesizer as delimited data.
    const answeredTasks = plan.filter((t) => answers.has(t.id));
    const orderedOutputs =
      answeredTasks.length === 0
        ? ''
        : renderPeerOutputs(
            answeredTasks.map((t) => ({
              label: `${t.id}: ${t.task}`,
              content: answers.get(t.id) ?? '',
            })),
            () =>
              answeredTasks
                .map((t) => `### ${t.id}: ${t.task}\n${answers.get(t.id)}`)
                .join('\n\n---\n\n')
          );
    const failedCount = subtaskResults.filter((r) => r.status !== 'completed').length;

    const reasoningTraces = reasoningEnabled
      ? this.formatReasoningForSynthesizer(executions, { anonymize: true })
      : '';

    const synthReq: ChatRequest = {
      ...request,
      messages: [
        { role: 'system', content: PROMPTS.hierarchicalSynthesizer(completedCount) },
        {
          role: 'user',
          content: `ORIGINAL TASK:\n${originalTask}\n\nWORKER COMPONENTS:\n${orderedOutputs || '(no worker components completed)'}${
            failedCount > 0
              ? `\n\nNOTE: ${failedCount} sub-task(s) did not complete — fill those gaps from your own expertise.`
              : ''
          }${reasoningTraces}\n\nSynthesize into the definitive answer.`,
        },
      ],
    };

    const lastWorkerOutput =
      plan
        .filter((t) => answers.has(t.id))
        .map((t) => answers.get(t.id)!)
        .pop() ?? '';

    return {
      mode: 'synthesize',
      synthReq,
      managerAdapter,
      manager,
      executions,
      plan,
      subtaskResults,
      workerExecs,
      completedCount,
      hops,
      reasoningEnabled,
      lastWorkerOutput,
      ...(cogsBreach ? { cogsBreach } : {}),
    };
  }

  supportsStreaming(): boolean {
    return true;
  }

  /**
   * CI-CHAT-0018 — durable audit trail (best-effort, fire-and-forget;
   * gated by the org's persistAuditTrail flag inside the helper).
   * Rounds: 1 = planner (and repair), 2..hops+1 = dispatch waves,
   * final = synthesis. Worker parents mirror the depends_on DAG via the
   * agentId convention `worker-<model>:<taskId>-round-<wave+1>`.
   */
  private persistFamilyAudit(
    context: OrchestrationContext,
    startTime: number,
    input: {
      executions: ModelExecution[];
      workerExecs: Array<{ id: string; exec: ModelExecution; wave: number }>;
      subtaskResults: SubTaskResult[];
      completedCount: number;
      totalSubTasks: number;
      hops: number;
      planCreated: boolean;
      synthesisExec?: ModelExecution;
      streamPath?: boolean;
    }
  ): void {
    const byId = new Map(input.workerExecs.map((w) => [w.id, w]));
    const agentIdOf = (id: string): string | null => {
      const w = byId.get(id);
      return w ? `worker-${w.exec.modelName || w.exec.modelId}:${id}-round-${w.wave + 1}` : null;
    };

    const workerSignals = input.workerExecs.map(({ id, exec, wave }) => {
      const result = input.subtaskResults.find((r) => r.id === id);
      const parents = (result?.dependsOn ?? []).flatMap((d) => {
        const parentAgentId = agentIdOf(d);
        return parentAgentId ? [{ round: byId.get(d)!.wave + 1, agentId: parentAgentId }] : [];
      });
      return executionToFamilySignal(exec, {
        round: wave + 1,
        role: 'worker',
        decisionType: result?.status === 'completed' ? 'worker-output' : 'worker-failed',
        agentName: `${exec.modelName || exec.modelId}:${id}`,
        decisionRationale: result?.error,
        parents,
      });
    });

    const plannerSignals = input.executions
      .filter((e) => e.role === 'planner')
      .map((e) => executionToFamilySignal(e, { round: 1, role: 'manager', decisionType: 'plan' }));

    const synthesisSignals = input.synthesisExec
      ? [
          executionToFamilySignal(input.synthesisExec, {
            round: input.hops + 2,
            role: 'synthesizer',
            decisionType: 'synthesis',
          }),
        ]
      : [];

    const totals = familyRunTotals(input.executions);
    // Redact at the durable boundary only: `task` is manager-generated free
    // text derived from the user prompt and `error` is provider/exception
    // text — the caller-facing result metadata keeps them raw.
    const persistedResults = input.subtaskResults.map((r) => ({
      ...r,
      task: redactPii(r.task).redacted,
      ...(r.error ? { error: redactPii(r.error).redacted } : {}),
    }));
    void persistFamilyRunIfEnabled(context, {
      strategy: 'hierarchical',
      rounds: input.planCreated ? input.hops + 2 : 1,
      stopReason: input.planCreated
        ? input.completedCount === input.totalSubTasks
          ? 'completed'
          : 'partial'
        : 'single-pass',
      convergenceScore:
        input.totalSubTasks > 0 ? input.completedCount / input.totalSubTasks : undefined,
      totalLatencyMs: Date.now() - startTime,
      totalCostUsd: totals.totalCostUsd,
      totalTokens: totals.totalTokens,
      participatingModels: totals.participatingModels,
      metadata: {
        subtaskResults: persistedResults,
        hops: input.hops,
        ...(input.streamPath ? { streamPath: true } : {}),
      },
      signals: [...plannerSignals, ...workerSignals, ...synthesisSignals],
    });
  }

  async *executeStream(
    request: ChatRequest,
    context: OrchestrationContext
  ): AsyncGenerator<ChatResponse, void, unknown> {
    // Phases 1+2 (plan + topological dispatch) stay non-streaming — genuinely
    // parallel/sequential model calls with no single final-answer shape.
    // Phase 3 (manager synthesis) streams real tokens.
    this.emitObserverEvent(context, {
      type: 'phase_start',
      summary: 'Hierarchical: manager planning the delegation.',
    });
    yield this.progressChunk('Planning delegation...', 0, 3, { key: 'Planning delegation...' });
    for (const c of await this.drainObserverChunks(context)) yield c;

    const prep = await this.planAndDelegate(request, context);

    if (prep.mode === 'single-pass') {
      yield this.progressChunk('Plan degenerated — answering directly.', 2, 3, {
        key: 'Plan degenerated — answering directly.',
      });
      for (const c of await this.drainObserverChunks(context)) yield c;
      yield prep.directExec.response;
      for (const c of await this.drainObserverChunks(context)) yield c;
      this.persistFamilyAudit(context, Date.now(), {
        executions: prep.executions,
        workerExecs: [],
        subtaskResults: [],
        completedCount: 0,
        totalSubTasks: 0,
        hops: 0,
        planCreated: false,
        streamPath: true,
      });
      return;
    }

    yield this.progressChunk(
      `${prep.completedCount}/${prep.plan.length} sub-tasks complete. Manager synthesizing...`,
      2,
      3,
      {
        key: '{{count}}/{{total}} sub-tasks complete. Manager synthesizing...',
        params: { count: prep.completedCount, total: prep.plan.length },
      }
    );
    for (const c of await this.drainObserverChunks(context)) yield c;

    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      modelName: prep.manager.name || prep.manager.id,
      summary: `Manager synthesizing ${prep.completedCount} worker components.`,
    });

    yield* this.streamSynthesisWithFallback(
      prep.synthReq,
      [{ adapter: prep.managerAdapter, model: prep.manager }],
      () => prep.lastWorkerOutput
    );

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary: `Hierarchical complete: ${prep.completedCount}/${prep.plan.length} sub-tasks.`,
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    // CI-CHAT-0018 — stream path: synthesis was streamed (no
    // ModelExecution record) — planner + worker signals persist.
    this.persistFamilyAudit(context, Date.now(), {
      executions: prep.executions,
      workerExecs: prep.workerExecs,
      subtaskResults: prep.subtaskResults,
      completedCount: prep.completedCount,
      totalSubTasks: prep.plan.length,
      hops: prep.hops,
      planCreated: true,
      streamPath: true,
    });
  }
}
