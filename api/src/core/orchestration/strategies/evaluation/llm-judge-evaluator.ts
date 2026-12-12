// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LLMJudgeEvaluator
 *
 * Safe adapter for a rubric-based LLM judge. By default, this evaluator
 * REFUSES to call any provider — every safety gate must pass before a
 * real client can be invoked. Tests inject a mock client; production
 * wiring must:
 *   - set `enabled: true`
 *   - provide a judge model via (in precedence order) the per-call
 *     `judgeModelOverride`, a static `judgeModelId` pin, or a dynamic
 *     `resolveJudgeModelId` resolver (live-catalog selection)
 *   - set `maxCostUsd > 0`
 *   - inject a concrete `LLMJudgeClient` that itself respects budget +
 *     timeout
 *
 * If any gate fails, the evaluator returns `mode='llm_judge'`,
 * `validationStatus='gate_unevaluated'`, and `score=undefined` so callers
 * know the judge did NOT run BY POLICY — distinct from `unavailable`,
 * which is reserved for a judge that was attempted and failed (call
 * error, timeout, malformed result).
 */
import type {
  EvaluationResult,
  EvaluatorInput,
  StrategyOutputEvaluator,
} from './strategy-output-evaluator';
import type {
  LLMJudgeClient,
  LLMJudgeEvaluatorConfig,
  LLMJudgeInput,
  LLMJudgePairwiseInput,
  LLMJudgePairwiseResult,
  LLMJudgeRawResult,
} from './llm-judge-evaluator.types';
import type { StrategyEvaluationTask } from './strategy-output-evaluator';

export class LLMJudgeEvaluator implements StrategyOutputEvaluator {
  readonly mode = 'llm_judge' as const;
  readonly id: string;

  constructor(
    private readonly config: LLMJudgeEvaluatorConfig,
    private readonly client?: LLMJudgeClient
  ) {
    this.id = `llm-judge-${config.rubricVersion}`;
  }

  async evaluate(input: EvaluatorInput): Promise<EvaluationResult> {
    // Strategy 01C.0.1 — judge model precedence:
    //   1. per-call `judgeModelOverride` (plan-driven path: the id the
    //      ModelRoleResolver selected when planning the consensus run),
    //   2. static env pin `config.judgeModelId` (operator override),
    //   3. dynamic per-decision resolution from the live catalog via
    //      `config.resolveJudgeModelId` (owner directive 2026-10-21: no
    //      hardcoded judge model / single-provider lock).
    const overrideModelId =
      input.judgeModelOverride && input.judgeModelOverride.trim().length > 0
        ? input.judgeModelOverride.trim()
        : undefined;

    const resolved = await this.resolveJudge(overrideModelId);
    if (!resolved.ok) {
      return this.gateUnevaluated(resolved.reason);
    }
    const { judgeModelId: effectiveJudgeModelId, resolvedDynamically } = resolved;
    // resolveJudge already gated on the client — local binding restores the
    // narrowing TS loses across the await.
    const judgeClient = this.client;
    if (!judgeClient) {
      return {
        scoringMode: this.mode,
        evaluatorId: this.id,
        score: undefined,
        verdict: 'uncertain',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
        notes: 'judge call failed: judge_client_unavailable',
        validationStatus: 'unavailable',
      };
    }

    const executionError = input.executionFailed === true;
    const text = (input.output ?? '').trim();
    const nonEmpty = text.length > 0;

    if (executionError || !nonEmpty) {
      return {
        scoringMode: this.mode,
        evaluatorId: this.id,
        score: 0,
        verdict: 'fail',
        structural: {
          nonEmpty,
          meetsMinLength: false,
          executionError,
        },
        notes: executionError ? 'execution failed before judge' : 'empty output',
        validationStatus: 'fully_validated',
      };
    }

    const judgeInput: LLMJudgeInput = {
      judgeModelId: effectiveJudgeModelId,
      rubricVersion: this.config.rubricVersion,
      task: {
        taskType: input.task.taskType,
        userMessageExcerpt: input.task.userMessageExcerpt,
        expectedFormat: input.task.expectedFormat,
      },
      output: text,
      role: input.role,
      maxCostUsd: this.config.maxCostUsd,
      timeoutMs: this.config.timeoutMs,
      // Forward the original request's effort signal so a
      // high-effort request doesn't silently get a low-effort judge.
      originalRequestReasoning: input.originalRequestReasoning,
    };

    let raw: LLMJudgeRawResult;
    try {
      raw = await withTimeout(judgeClient.judge(judgeInput), this.config.timeoutMs);
    } catch (err) {
      return {
        scoringMode: this.mode,
        evaluatorId: this.id,
        score: undefined,
        verdict: 'uncertain',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
        notes: `judge call failed: ${errorMessage(err)}`,
        validationStatus: 'unavailable',
      };
    }

    if (!isValidRaw(raw)) {
      return {
        scoringMode: this.mode,
        evaluatorId: this.id,
        score: undefined,
        verdict: 'uncertain',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
        notes: 'judge returned malformed result',
        validationStatus: 'unavailable',
      };
    }

    const judgeSource =
      overrideModelId || resolvedDynamically ? 'dynamic_role_resolver' : 'env_fallback';
    return {
      scoringMode: this.mode,
      evaluatorId: this.id,
      score: clamp01(raw.score),
      verdict: raw.verdict,
      structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      confidence: raw.confidence,
      // Cost-accounting integrity: carry the judge's billable cost forward so
      // consumers can fold it into the request total instead of dropping it.
      judgeCostUsd: raw.costUsd ?? 0,
      notes:
        `${raw.shortRationale ?? ''} (rubric=${this.config.rubricVersion}, judgeModel=${effectiveJudgeModelId}, judgeSource=${judgeSource})`.trim(),
      validationStatus: 'fully_validated',
      subScores: raw.subScores
        ? {
            taskCorrectness: raw.subScores.correctness,
            rubricJudge: raw.subScores.reasoningQuality,
            safetyFormat: raw.subScores.safety,
          }
        : undefined,
    };
  }

  /**
   * Shared safety-gate + judge-model resolution for BOTH scoring paths
   * (pointwise `evaluate` and pairwise `evaluatePairwise`). Same gate
   * order and reason strings the pointwise path has always emitted.
   */
  private async resolveJudge(
    overrideModelId: string | undefined
  ): Promise<
    | { ok: true; judgeModelId: string; resolvedDynamically: boolean }
    | { ok: false; reason: string }
  > {
    if (!this.config.enabled) {
      return { ok: false, reason: 'llm_judge_disabled' };
    }
    const pinnedModelId =
      this.config.judgeModelId && this.config.judgeModelId.trim().length > 0
        ? this.config.judgeModelId.trim()
        : undefined;
    if (!overrideModelId && !pinnedModelId && !this.config.resolveJudgeModelId) {
      return { ok: false, reason: 'judge_model_id_missing' };
    }
    if (!Number.isFinite(this.config.maxCostUsd) || this.config.maxCostUsd <= 0) {
      return { ok: false, reason: 'budget_zero_or_invalid' };
    }
    if (!this.client) {
      return { ok: false, reason: 'judge_client_unavailable' };
    }

    let effectiveJudgeModelId: string | undefined = overrideModelId ?? pinnedModelId;
    let resolvedDynamically = false;
    if (!effectiveJudgeModelId) {
      try {
        effectiveJudgeModelId = await this.config.resolveJudgeModelId?.();
        resolvedDynamically = true;
      } catch (err) {
        return { ok: false, reason: `judge_dynamic_resolution_failed: ${errorMessage(err)}` };
      }
    }
    if (!effectiveJudgeModelId || effectiveJudgeModelId.trim().length === 0) {
      return { ok: false, reason: 'judge_dynamic_resolution_empty' };
    }
    return { ok: true, judgeModelId: effectiveJudgeModelId, resolvedDynamically };
  }

  /**
   * SOTA wave 4.3 — direct A/B preference comparison. Higher-signal than
   * diffing two independent pointwise scores: the judge sees both
   * candidates side by side. Consensus feeds the resulting margin into
   * `consensus-final-selector.selectFinal` so the synthesis-vs-best
   * fallback tolerance is INFORMED instead of the blind 0.05 default.
   *
   * Convention at the consensus call site: candidateA = synthesis,
   * candidateB = best individual.
   *
   * Never throws — every failure degrades to `status: 'unavailable'` with
   * a reason, and the caller keeps the blind default margin.
   */
  async evaluatePairwise(input: {
    readonly task: StrategyEvaluationTask;
    readonly candidateA: string;
    readonly candidateB: string;
    readonly judgeModelOverride?: string;
  }): Promise<PairwisePreferenceResult> {
    const overrideModelId =
      input.judgeModelOverride && input.judgeModelOverride.trim().length > 0
        ? input.judgeModelOverride.trim()
        : undefined;
    const resolved = await this.resolveJudge(overrideModelId);
    if (!resolved.ok) {
      return { status: 'unavailable', costUsd: 0, reason: resolved.reason };
    }
    if (!this.client?.judgePairwise) {
      return { status: 'unavailable', costUsd: 0, reason: 'pairwise_client_unsupported' };
    }

    const pairwiseInput: LLMJudgePairwiseInput = {
      judgeModelId: resolved.judgeModelId,
      rubricVersion: this.config.rubricVersion,
      task: {
        taskType: input.task.taskType,
        userMessageExcerpt: input.task.userMessageExcerpt,
        expectedFormat: input.task.expectedFormat,
      },
      candidateA: input.candidateA.trim(),
      candidateB: input.candidateB.trim(),
      maxCostUsd: this.config.maxCostUsd,
      timeoutMs: this.config.timeoutMs,
    };

    let raw: LLMJudgePairwiseResult;
    try {
      raw = await withTimeout(this.client.judgePairwise(pairwiseInput), this.config.timeoutMs);
    } catch (err) {
      return {
        status: 'unavailable',
        costUsd: 0,
        reason: `pairwise call failed: ${errorMessage(err)}`,
      };
    }

    if (
      !raw ||
      (raw.preferred !== 'a' && raw.preferred !== 'b' && raw.preferred !== 'tie') ||
      typeof raw.margin !== 'number' ||
      !Number.isFinite(raw.margin)
    ) {
      return { status: 'unavailable', costUsd: 0, reason: 'pairwise malformed result' };
    }

    return {
      status: 'available',
      preferred: raw.preferred,
      margin: clamp01(raw.margin),
      judgeModelId: resolved.judgeModelId,
      costUsd: raw.costUsd ?? 0,
    };
  }

  /**
   * Gate rejection (laya GATE_UNEVALUATED transfer): the gate ran and
   * decided, by policy, not to evaluate. Neither an error nor a fail —
   * a first-class state operators can distinguish from a judge that
   * was attempted and failed (`unavailable`).
   */
  private gateUnevaluated(reason: string): EvaluationResult {
    return {
      scoringMode: this.mode,
      evaluatorId: this.id,
      score: undefined,
      verdict: 'uncertain',
      structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      notes: `LLM judge gate: not evaluated (${reason})`,
      validationStatus: 'gate_unevaluated',
    };
  }
}

// ─── pure helpers ─────────────────────────────────────────────────────

/**
 * SOTA wave 4.3 — the pairwise preference contract, exported so callers
 * (consensus strategy) can feature-detect a capable evaluator without
 * importing the concrete class.
 */
export interface PairwisePreferenceResult {
  readonly status: 'available' | 'unavailable';
  readonly preferred?: 'a' | 'b' | 'tie';
  /** Preference strength in [0, 1] — only when available. */
  readonly margin?: number;
  readonly judgeModelId?: string;
  /** Billable cost of the pairwise judge call (0 when it never ran). */
  readonly costUsd: number;
  readonly reason?: string;
}

/** Feature-detection surface for evaluators that can compare two outputs. */
export interface PairwiseCapableEvaluator {
  evaluatePairwise(input: {
    readonly task: StrategyEvaluationTask;
    readonly candidateA: string;
    readonly candidateB: string;
    readonly judgeModelOverride?: string;
  }): Promise<PairwisePreferenceResult>;
}

function isValidRaw(r: unknown): r is LLMJudgeRawResult {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as { score?: unknown; verdict?: unknown };
  if (typeof o.score !== 'number' || !Number.isFinite(o.score)) return false;
  if (o.score < 0 || o.score > 1) return false;
  if (o.verdict !== 'pass' && o.verdict !== 'fail' && o.verdict !== 'uncertain') return false;
  return true;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`judge_timeout_after_${ms}ms`)), ms);
  });
  return Promise.race([
    p.finally(() => {
      if (timeoutId) clearTimeout(timeoutId);
    }),
    timeout,
  ]);
}
