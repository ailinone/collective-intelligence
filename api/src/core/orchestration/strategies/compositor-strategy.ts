// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { BaseStrategy, mergeArtifacts, type StrategyMetadata } from '../base-strategy';
import type {
  ChatRequest,
  ChatResponse,
  ExecutionStrategyName,
  OrchestrationContext,
  OrchestrationResult,
  ModelExecution,
} from '@/types';
import { getOrchestrationEngine } from '../orchestration-engine';
import {
  isGatedCollectiveFamily,
  resolveCollectiveStrategyFamilyEnabled,
} from '@/core/coordination/collective-strategy-gate';
import type { StrategyFamily } from '@/services/strategy-family';
import { familyRunTotals, persistFamilyRunIfEnabled } from './family-persist';
import { redactPii } from '@/core/coordination/signal-validator';
import { executeWithDeadline } from './deadline-signal';
import { logger } from '@/utils/logger';

/**
 * Compositor Strategy — REAL strategy composition (SOTA wave 2).
 *
 * Runs a PIPELINE or DAG of already-registered strategies, passing each
 * stage's final answer forward as context for the next stage. Two request
 * shapes (both pre-declared on ChatRequest):
 *
 *   request.strategyPipeline?: string[]                    — sequential stages
 *   request.strategyWorkflow?: { steps: [{ id, strategy,
 *       depends_on?: string[], context?: string }] }        — dependency DAG
 *
 * Semantics:
 *   - Each stage dispatches the named strategy DIRECTLY via
 *     engine.getStrategy(name).execute() (no re-entry into triage/billing —
 *     precedent: media-planner's engine re-entry is deliberately heavier).
 *     A `compositor` stage is rejected (no recursion). A stage naming a
 *     gated collective family runs ONLY if that family is enabled for the
 *     request's org (route gate covers compositor itself; per-stage re-check
 *     keeps the family granularity) — otherwise it is 'skipped-gate'.
 *   - Output-passing: every stage receives the original conversation PLUS
 *     its dependencies' final answers as a PRIOR STAGE OUTPUTS block; the
 *     LAST stage's finalResponse is the compositor's response.
 *   - Failure: non-final stages that throw are recorded and skipped (the
 *     run continues with prior outputs); if the FINAL stage fails, the last
 *     successful stage output is returned with degraded:true — or the error
 *     rethrown when nothing succeeded.
 *   - Budget guard (first production consumer of the per-request COGS cap):
 *     context.budget ?? context.maxCost bounds cumulative stage cost; a
 *     non-final stage is skipped (status 'skipped-budget') when the cap is
 *   - Depth cap: max 6 stages (COMPOSITOR_MAX_STAGES env override) — extra
 *     stages are truncated and reported.
 */
const log = logger.child({ component: 'compositor-strategy' });
const TIMEOUT_MS = Number(process.env.COMPOSITOR_TIMEOUT_MS ?? 300000);
const MAX_STAGES = Number(process.env.COMPOSITOR_MAX_STAGES ?? 6);

interface StageSpec {
  id: string;
  strategy: string;
  dependsOn: string[];
  /** Optional per-stage instruction appended to the stage context block. */
  instruction?: string;
  /** True for the last stage in execution order — required to succeed. */
  isFinal: boolean;
}

interface StageOutcome {
  id: string;
  strategy: string;
  status:
    | 'completed'
    | 'failed'
    | 'skipped-budget'
    | 'skipped-unknown'
    | 'skipped-recursion'
    | 'skipped-gate';
  cost: number;
  durationMs: number;
  error?: string;
}

export class CompositorStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'compositor',
      name: 'compositor',
      displayName: 'Strategy Compositor',
      description:
        'Composes multiple registered strategies as a pipeline or dependency DAG, passing each stage output forward. The final stage produces the answer.',
      minModels: 1,
      maxModels: 9,
      estimatedCostMultiplier: 8.0,
      estimatedQualityBoost: 0.4,
      estimatedDurationMultiplier: 6.0,
      suitableFor: ['analysis', 'reasoning', 'documentation', 'code-generation'],
    };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    const startTime = Date.now();
    return executeWithDeadline('Compositor', TIMEOUT_MS, context, (deadlineContext) =>
      this.executeCore(request, deadlineContext, startTime)
    );
  }

  private async executeCore(
    request: ChatRequest,
    context: OrchestrationContext,
    startTime: number
  ): Promise<OrchestrationResult> {
    const { stages, truncated } = this.resolveStages(request);
    if (stages.length === 0) {
      throw new Error(
        'Compositor requires request.strategyPipeline or request.strategyWorkflow with at least one stage'
      );
    }

    const engine = getOrchestrationEngine();
    // SOTA wave-4: prefer the explicit COGS cap — the engine sets
    // context.budget = min(maxCost, cogsBudgetUsd), so context.budget already
    // carries the cap for tiered targets; the explicit cogsBudgetUsd ?? chain
    // keeps the guard correct even for a hand-built context where budget was
    // left unset.
    const budget = context.cogsBudgetUsd ?? context.budget ?? context.maxCost;
    const executions: ModelExecution[] = [];
    const outcomes: StageOutcome[] = [];
    const stageOutputs = new Map<string, string>();
    let cumulativeCost = 0;

    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: stages.map((s) => s.strategy),
      summary: `Compositor: ${stages.length} stage(s) — ${stages.map((s) => s.id).join(' → ')}.`,
    });

    // Topological execution (pipeline = trivial linear DAG).
    const completed = new Set<string>();
    let iteration = 0;
    const maxIterations = stages.length + 1;

    while (completed.size < stages.length && iteration < maxIterations) {
      iteration++;
      const ready = stages.filter(
        (s) => !completed.has(s.id) && s.dependsOn.every((d) => completed.has(d))
      );
      if (ready.length === 0) break;

      for (const stage of ready) {
        // Whole-request backstop: once the engine's request signal is aborted
        // (overall deadline fired, client gone), no further stage may START.
        // boundModelExecution would abandon the underlying calls anyway —
        // this stops the pipeline itself and reports the skipped stages
        // honestly instead of silently falling into the dependency-cycle
        // accounting below. Marking completed keeps the cycle-report block
        // from double-reporting the same stage.
        if (context.signal?.aborted) {
          outcomes.push({
            id: stage.id,
            strategy: stage.strategy,
            status: 'failed',
            cost: 0,
            durationMs: 0,
            error: 'cancelled — request deadline exceeded or client disconnected before dispatch',
          });
          completed.add(stage.id);
          continue;
        }
        const outcome = await this.runStage(
          stage,
          request,
          context,
          engine,
          stageOutputs,
          budget,
          cumulativeCost
        );
        outcomes.push(outcome.outcome);
        executions.push(...outcome.stageExecutions);
        cumulativeCost += outcome.outcome.cost;
        if (outcome.output !== null) stageOutputs.set(stage.id, outcome.output);
        completed.add(stage.id);
        this.emitObserverEvent(context, {
          type: 'round_complete',
          round: iteration,
          totalRounds: stages.length,
          summary: `Stage ${stage.id} (${stage.strategy}): ${outcome.outcome.status}.`,
        });
      }
    }

    // Anything that never became ready = dependency cycle → reported honestly.
    for (const s of stages) {
      if (!completed.has(s.id)) {
        outcomes.push({
          id: s.id,
          strategy: s.strategy,
          status: 'failed',
          cost: 0,
          durationMs: 0,
          error: 'unreachable — dependency cycle or failed dependency',
        });
      }
    }

    const finalStage = stages[stages.length - 1];
    const finalOutput = stageOutputs.get(finalStage.id) ?? null;
    const lastGood = [...stageOutputs.values()].pop() ?? null;

    if (finalOutput === null) {
      if (lastGood === null) {
        throw new Error(
          `Compositor: final stage '${finalStage.id}' produced no output and no prior stage succeeded`
        );
      }
      this.emitObserverEvent(context, {
        type: 'synthesis_complete',
        summary: `Compositor degraded: final stage failed, returning last successful stage output.`,
      });
      void this.persistRun(context, startTime, {
        executions,
        outcomes,
        stages,
        truncated,
        budget,
        cumulativeCost,
        stopReason: 'degraded',
        mode: request.strategyPipeline ? 'pipeline' : 'workflow',
      });
      return {
        finalResponse: this.responseFromText(request, lastGood, null),
        strategyUsed: 'compositor',
        modelsUsed: executions,
        totalCost: cumulativeCost,
        totalDuration: Date.now() - startTime,
        toolArtifacts: mergeArtifacts(executions),
        metadata: {
          strategy: 'compositor',
          mode: request.strategyPipeline ? 'pipeline' : 'workflow',
          stages: stages.length,
          stageOutcomes: outcomes,
          budgetUsd: budget ?? null,
          spentUsd: cumulativeCost,
          truncated,
          degraded: true,
        },
      };
    }

    void this.persistRun(context, startTime, {
      executions,
      outcomes,
      stages,
      truncated,
      budget,
      cumulativeCost,
      stopReason:
        outcomes.filter((o) => o.status === 'completed').length === stages.length
          ? 'completed'
          : 'partial',
      mode: request.strategyPipeline ? 'pipeline' : 'workflow',
    });

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary: `Compositor complete: ${outcomes.filter((o) => o.status === 'completed').length}/${stages.length} stages completed.`,
    });

    return {
      finalResponse: this.responseFromText(request, finalOutput, null),
      strategyUsed: 'compositor',
      modelsUsed: executions,
      totalCost: cumulativeCost,
      totalDuration: Date.now() - startTime,
      toolArtifacts: mergeArtifacts(executions),
      metadata: {
        strategy: 'compositor',
        mode: request.strategyPipeline ? 'pipeline' : 'workflow',
        stages: stages.length,
        stageOutcomes: outcomes,
        budgetUsd: budget ?? null,
        spentUsd: cumulativeCost,
        truncated,
      },
    };
  }

  /**
   * CI-CHAT-0018 — durable audit trail for the compositor PARENT run
   * (best-effort, fire-and-forget; gated by the org's persistAuditTrail
   * flag inside the helper). The compositor makes no LLM calls of its own
   * and each stage's strategy persists its own run — so this run carries
   * NO signals and references its children via `metadata.stageOutcomes`
   * (stage id/strategy/status/cost). Stage executions still feed the
   * run-level cost/token totals.
   */
  private async persistRun(
    context: OrchestrationContext,
    startTime: number,
    input: {
      executions: ModelExecution[];
      outcomes: StageOutcome[];
      stages: StageSpec[];
      truncated: number;
      budget: number | undefined;
      cumulativeCost: number;
      stopReason: string;
      mode: 'pipeline' | 'workflow';
    }
  ): Promise<void> {
    const totals = familyRunTotals(input.executions);
    // Stage error strings are provider/exception text — redact at the durable
    // boundary only (the caller-facing result metadata keeps the raw error).
    const persistedOutcomes = input.outcomes.map((o) =>
      o.error ? { ...o, error: redactPii(o.error).redacted } : o
    );
    void persistFamilyRunIfEnabled(context, {
      strategy: 'compositor',
      rounds: input.stages.length,
      stopReason: input.stopReason,
      totalLatencyMs: Date.now() - startTime,
      totalCostUsd: totals.totalCostUsd,
      totalTokens: totals.totalTokens,
      participatingModels: totals.participatingModels,
      metadata: {
        mode: input.mode,
        stageOutcomes: persistedOutcomes,
        budgetUsd: input.budget ?? null,
        spentUsd: input.cumulativeCost,
        truncated: input.truncated,
      },
      signals: [],
    });
  }

  /**
   * Resolve the stage list from the request. Pipeline order = array order;
   * workflow order = declared step order with depends_on references
   * validated (unknown deps dropped so they can never wedge the loop).
   * Depth cap: stages beyond MAX_STAGES are truncated (count returned for
   * metadata).
   */
  private resolveStages(request: ChatRequest): { stages: StageSpec[]; truncated: number } {
    let raw: StageSpec[];
    if (Array.isArray(request.strategyWorkflow?.steps) && request.strategyWorkflow.steps.length) {
      const ids = new Set(request.strategyWorkflow.steps.map((s) => s.id));
      raw = request.strategyWorkflow.steps.map((s, i) => ({
        id: s.id || `stage-${i + 1}`,
        strategy: s.strategy,
        dependsOn: (s.depends_on ?? []).filter((d) => ids.has(d) && d !== s.id),
        instruction: s.context,
        isFinal: false,
      }));
    } else if (Array.isArray(request.strategyPipeline) && request.strategyPipeline.length) {
      raw = request.strategyPipeline.map((strategy, i) => ({
        id: `stage-${i + 1}`,
        strategy,
        dependsOn: i > 0 ? [`stage-${i}`] : [],
        isFinal: false,
      }));
    } else {
      return { stages: [], truncated: 0 };
    }

    const stages = raw.slice(0, MAX_STAGES).map((s, i, arr) => ({
      ...s,
      isFinal: i === arr.length - 1,
    }));
    return { stages, truncated: raw.length - stages.length };
  }

  private async runStage(
    stage: StageSpec,
    request: ChatRequest,
    context: OrchestrationContext,
    engine: ReturnType<typeof getOrchestrationEngine>,
    stageOutputs: Map<string, string>,
    budget: number | undefined,
    cumulativeCost: number
  ): Promise<{ outcome: StageOutcome; stageExecutions: ModelExecution[]; output: string | null }> {
    // Budget guard (COGS cap): skip non-final stages once the cap is spent.
    // The final stage always runs — the request must still get an answer.
    if (!stage.isFinal && budget !== undefined && cumulativeCost >= budget) {
      log.warn(
        { requestId: context.requestId, stage: stage.id, budget, spent: cumulativeCost },
        'Compositor: budget exhausted — skipping non-final stage'
      );
      return {
        outcome: {
          id: stage.id,
          strategy: stage.strategy,
          status: 'skipped-budget',
          cost: 0,
          durationMs: 0,
        },
        stageExecutions: [],
        output: null,
      };
    }

    if (stage.strategy === 'compositor') {
      return {
        outcome: {
          id: stage.id,
          strategy: stage.strategy,
          status: 'skipped-recursion',
          cost: 0,
          durationMs: 0,
          error: 'nested compositor stages are not allowed',
        },
        stageExecutions: [],
        output: null,
      };
    }

    // Per-family gate re-check (defense-in-depth): the route-level gate only
    // polices the ENTRY strategy (compositor itself). Stages are
    // client-supplied strategy names, so without this check a compositor cell
    // enabled for one family would let the same org execute ANY gated family
    // as a stage — the per-family granularity of the rollout lever would be
    // void. A disabled gated stage is SKIPPED (not a 403): the run keeps its
    // compositor semantics (non-final skips degrade gracefully; a final gated
    // stage failing degrades to the last successful output or a typed throw).
    if (isGatedCollectiveFamily(stage.strategy)) {
      const familyEnabled = await resolveCollectiveStrategyFamilyEnabled(
        context.organizationId,
        stage.strategy as StrategyFamily
      );
      if (!familyEnabled) {
        log.warn(
          { requestId: context.requestId, stage: stage.id, family: stage.strategy },
          'Compositor: stage names a gated collective family that is disabled for this org — skipping'
        );
        return {
          outcome: {
            id: stage.id,
            strategy: stage.strategy,
            status: 'skipped-gate',
            cost: 0,
            durationMs: 0,
            error: `strategy '${stage.strategy}' is a collective family not enabled for this organization`,
          },
          stageExecutions: [],
          output: null,
        };
      }
    }

    const sub = engine.getStrategy(stage.strategy as ExecutionStrategyName);
    if (!sub) {
      return {
        outcome: {
          id: stage.id,
          strategy: stage.strategy,
          status: 'skipped-unknown',
          cost: 0,
          durationMs: 0,
          error: `strategy '${stage.strategy}' is not registered`,
        },
        stageExecutions: [],
        output: null,
      };
    }

    const stageStart = Date.now();
    try {
      const stageReq = this.buildStageRequest(request, stage, stageOutputs);
      const result = await sub.execute(stageReq, context);
      const content = result.finalResponse?.choices?.[0]?.message?.content;
      const output = typeof content === 'string' ? content : '';
      if (!output.trim()) {
        return {
          outcome: {
            id: stage.id,
            strategy: stage.strategy,
            status: 'failed',
            cost: result.totalCost ?? 0,
            durationMs: Date.now() - stageStart,
            error: 'empty final response',
          },
          stageExecutions: result.modelsUsed ?? [],
          output: null,
        };
      }
      return {
        outcome: {
          id: stage.id,
          strategy: stage.strategy,
          status: 'completed',
          cost: result.totalCost ?? 0,
          durationMs: Date.now() - stageStart,
        },
        stageExecutions: result.modelsUsed ?? [],
        output,
      };
    } catch (err) {
      // ANY stage failure (final included) is recorded and skipped; a failed
      // final stage degrades to the last successful output in executeCore,
      // which throws only when nothing succeeded at all.
      return {
        outcome: {
          id: stage.id,
          strategy: stage.strategy,
          status: 'failed',
          cost: 0,
          durationMs: Date.now() - stageStart,
          error: err instanceof Error ? err.message : String(err),
        },
        stageExecutions: [],
        output: null,
      };
    }
  }

  /**
   * Stage input = the original conversation + a PRIOR STAGE OUTPUTS block
   * carrying the stage's dependency outputs (and the optional per-stage
   * instruction). strategy/pipeline/workflow fields are stripped so the
   * sub-strategy cannot re-read compositor configuration.
   */
  private buildStageRequest(
    request: ChatRequest,
    stage: StageSpec,
    stageOutputs: Map<string, string>
  ): ChatRequest {
    const upstream = stage.dependsOn
      .filter((d) => stageOutputs.has(d))
      .map((d) => `### Stage '${d}' output:\n${stageOutputs.get(d)}`)
      .join('\n\n');

    const priorBlock = upstream
      ? `\n\nPRIOR STAGE OUTPUTS (build on these):\n${upstream}`
      : '';
    const instructionBlock = stage.instruction ? `\n\nSTAGE INSTRUCTION: ${stage.instruction}` : '';

    const messages = [...(request.messages || [])];
    if (priorBlock || instructionBlock) {
      const lastUserIdx = [...messages].reverse().findIndex((m) => m.role === 'user');
      const insertAt = lastUserIdx === -1 ? messages.length : messages.length - lastUserIdx;
      messages.splice(insertAt, 0, {
        role: 'user',
        content: `[Compositor stage '${stage.id}' — strategy: ${stage.strategy}]${priorBlock}${instructionBlock}`,
      });
    }

    return {
      ...request,
      messages,
      strategy: undefined,
      strategyPipeline: undefined,
      strategyWorkflow: undefined,
    } as ChatRequest;
  }

  /**
   * Wrap a stage's text output as the compositor's ChatResponse. Prefers the
   * sub-strategy's own response object (preserves model attribution) when
   * available; synthesizes a minimal completion object otherwise.
   */
  private responseFromText(
    request: ChatRequest,
    text: string,
    exec: ModelExecution | null
  ): ChatResponse {
    if (exec?.response && exec.response.choices?.[0]?.message?.content === text) {
      return exec.response;
    }
    return {
      id: `compositor-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: typeof request.model === 'string' ? request.model : 'compositor',
      choices: [
        {
          index: 0,
          message: { role: 'assistant' as const, content: text },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
    } as ChatResponse;
  }

  supportsStreaming(): boolean {
    return true;
  }

  /**
   * Streaming: stages run exactly as in executeCore (they are whole
   * strategies, not token sources); progress is narrated between stages and
   * the final stage output is delivered as the response chunk.
   */
  async *executeStream(
    request: ChatRequest,
    context: OrchestrationContext
  ): AsyncGenerator<ChatResponse, void, unknown> {
    const { stages } = this.resolveStages(request);
    if (stages.length === 0) {
      throw new Error(
        'Compositor requires request.strategyPipeline or request.strategyWorkflow with at least one stage'
      );
    }

    this.emitObserverEvent(context, {
      type: 'phase_start',
      summary: `Compositor: ${stages.length} stage(s).`,
    });
    yield this.progressChunk(`Compositor: running ${stages.length} stage(s)...`, 0, stages.length + 1, {
      key: 'Compositor: running {{count}} stage(s)...',
      params: { count: stages.length },
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    const result = await this.executeCore(request, context, Date.now());

    const meta = result.metadata as { stageOutcomes?: StageOutcome[] };
    for (const o of meta.stageOutcomes ?? []) {
      yield this.progressChunk(`Stage ${o.id} (${o.strategy}): ${o.status}`, 1, stages.length + 1);
      for (const c of await this.drainObserverChunks(context)) yield c;
    }

    yield result.finalResponse;
    for (const c of await this.drainObserverChunks(context)) yield c;
  }
}
