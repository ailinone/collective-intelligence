// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LLMJudgeEvaluator types — kept in their own file so consumers (tests,
 * factory, future real client) can import the contracts without pulling
 * in the implementation.
 */
import type { ReasoningEffort } from '@/types';

export interface LLMJudgeEvaluatorConfig {
  /** Master switch. When false, the evaluator returns `unavailable`
   *  WITHOUT calling any provider — even with a mock client. */
  readonly enabled: boolean;
  /** Concrete model id used as a STATIC pin. When absent AND no
   *  `resolveJudgeModelId` dep is wired, the evaluator skips. Absence of
   *  the pin (with the resolver dep wired) means DYNAMIC selection — the
   *  judge is resolved per decision from the live catalog. */
  readonly judgeModelId?: string;
  /** Dynamic judge resolution (owner directive 2026-10-21): when neither
   *  the per-call override nor the static `judgeModelId` pin is present,
   *  the evaluator calls this per decision to select the judge from the
   *  live catalog (capabilities + health + credits + cost via
   *  ModelRoleResolver). Unwired → judge unavailable. */
  readonly resolveJudgeModelId?: () => Promise<string | undefined>;
  /** Hard budget gate. When 0 (default), no real provider call. */
  readonly maxCostUsd: number;
  /** Wall-clock timeout for the judge call. */
  readonly timeoutMs: number;
  /** Identifies the rubric version embedded in the result. */
  readonly rubricVersion: string;
}

export interface LLMJudgeRawResult {
  /** Quality score in [0, 1]. NaN / out-of-range → treated as malformed. */
  readonly score: number;
  readonly verdict: 'pass' | 'fail' | 'uncertain';
  readonly confidence?: number;
  readonly shortRationale?: string;
  /**
   * Billable cost (USD) of the judge LLM call. Cost-accounting integrity
   * (TIER 0): the judge is a real paid sub-call; its cost was previously
   * discarded in `coerceRawResult`. Populated by the provider client from the
   * response usage; 0 / undefined when usage is unavailable.
   */
  readonly costUsd?: number;
  /** Per-axis sub-scores when the judge surfaces them. All optional. */
  readonly subScores?: {
    readonly correctness?: number;
    readonly completeness?: number;
    readonly instructionAdherence?: number;
    readonly formatAdherence?: number;
    readonly grounding?: number;
    readonly safety?: number;
    readonly reasoningQuality?: number;
  };
}

export interface LLMJudgeInput {
  readonly judgeModelId: string;
  readonly rubricVersion: string;
  readonly task: {
    readonly taskType?: string;
    readonly userMessageExcerpt?: string;
    readonly expectedFormat?: 'json' | 'code' | 'reasoning' | 'free_text';
  };
  readonly output: string;
  readonly role?: 'voter' | 'synthesis';
  readonly maxCostUsd: number;
  readonly timeoutMs: number;
  /** The original request's resolved reasoning-effort (2026-09)
   *  signal, forwarded from `EvaluatorInput.originalRequestReasoning` so the
   *  concrete client (`ProviderLLMJudgeClient`) can carry it onto the judge's
   *  own `ChatRequest` instead of silently dropping it. */
  readonly originalRequestReasoning?: {
    readonly effort?: ReasoningEffort;
    readonly thinkingBudget?: number;
  };
}

/**
 * Pluggable judge client. The default implementation is `undefined` —
 * tests inject a mock; production wiring must inject a concrete client
 * that respects `maxCostUsd` + `timeoutMs` and NEVER falls back to
 * unbounded calls.
 *
 * SOTA wave 4.3: `judgePairwise` is OPTIONAL — clients that don't
 * implement it simply leave the pairwise preference signal unavailable
 * (`LLMJudgeEvaluator.evaluatePairwise` returns status='unavailable'
 * with reason 'pairwise_client_unsupported'). Existing mock clients and
 * `ProviderLLMJudgeClient` keep working unchanged.
 */
export interface LLMJudgeClient {
  judge(input: LLMJudgeInput): Promise<LLMJudgeRawResult>;
  /** Direct A/B preference comparison (wave 4.3). Higher-signal than
   *  diffing two independent pointwise scores — the judge sees both
   *  candidates side by side. */
  judgePairwise?(input: LLMJudgePairwiseInput): Promise<LLMJudgePairwiseResult>;
}

export interface LLMJudgePairwiseInput {
  readonly judgeModelId: string;
  readonly rubricVersion: string;
  readonly task: {
    readonly taskType?: string;
    readonly userMessageExcerpt?: string;
    readonly expectedFormat?: 'json' | 'code' | 'reasoning' | 'free_text';
  };
  readonly candidateA: string;
  readonly candidateB: string;
  readonly maxCostUsd: number;
  readonly timeoutMs: number;
}

export interface LLMJudgePairwiseResult {
  /** Which candidate the judge prefers. */
  readonly preferred: 'a' | 'b' | 'tie';
  /** Preference strength in [0, 1]: 0 = coin flip, 1 = decisive. */
  readonly margin: number;
  readonly shortRationale?: string;
  /** Billable cost (USD) of the pairwise judge call. */
  readonly costUsd?: number;
}
