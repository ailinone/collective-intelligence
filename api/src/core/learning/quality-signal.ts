// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Honest quality signals (R1-25).
 *
 * Three signals feed selection and learning, and each one used to be
 * indistinguishable from a failure or from a guess:
 *
 *  - execution success: "some model call returned" or "qualityScore > 0", so a
 *    200 with empty content or zero tokens counted as a success (the July
 *    report found 106 of 1,278 rows like that);
 *  - quality: a regex/format heuristic and a judge score shared one number, and
 *    only some writers checked which one they had;
 *  - satisfaction: no explicit signal exists, so nothing may claim one.
 *
 * This module defines each signal once, with its provenance (who measured it
 * and with what), and the single gate every learner goes through.
 */

import type { ChatRequest, OrchestrationResult } from '@/types';
import {
  objectiveQuality,
  runObjectiveVerification,
  summarizeVerification,
  type ObjectiveVerification,
} from '@/core/verification/objective-verification';
import { compositeReward, type CompositeReward } from './learning-reward';

/**
 * The fields of a policy-aware score (core/validation/c3/scoring-policy.ts)
 * that decide whether it is a measurement.
 */
export interface ScoreForLearning {
  overall: number;
  confidence: number;
  method: string;
  policy: string;
  judgeFailed?: boolean;
}

/** Minimum producer confidence for a score to update learned state. */
export const MIN_LEARNING_SCORE_CONFIDENCE = 0.3;

/** Same rules as `isValidForLearning` in scoring-policy.ts (kept in step by a test). */
export function isScoreValidForLearning(score: ScoreForLearning): boolean {
  if (score.policy === 'observability') return false;
  if (score.judgeFailed) return false;
  if (score.method === 'heuristic') return false;
  if (!Number.isFinite(score.overall)) return false;
  return score.confidence >= MIN_LEARNING_SCORE_CONFIDENCE;
}

// ── Provenance ──────────────────────────────────────────────────────────────

export type QualityMethod = 'llm-judge' | 'hybrid' | 'verifier' | 'human' | 'heuristic' | 'none';

export interface QualityProvenance {
  /** How the value was produced. Only judge, hybrid, verifier and human are measurements. */
  method: QualityMethod;
  /** Scoring policy in force when it was produced. */
  policy?: string;
  /** Producer's own confidence in [0, 1], when it reports one. */
  confidence?: number;
  /** Verifier identity (for example the answer-check kind), when one decided. */
  verifier?: string;
  judgeFailed?: boolean;
}

export interface QualitySignal {
  /** Undefined when nothing measured the output. Never a default number. */
  value: number | undefined;
  provenance: QualityProvenance;
}

const MEASURED_METHODS: ReadonlySet<QualityMethod> = new Set([
  'llm-judge',
  'hybrid',
  'verifier',
  'human',
]);

export function isMeasuredQuality(signal: QualitySignal): boolean {
  return (
    signal.value !== undefined &&
    Number.isFinite(signal.value) &&
    MEASURED_METHODS.has(signal.provenance.method) &&
    signal.provenance.judgeFailed !== true
  );
}

function asMethod(method: string): QualityMethod {
  return method === 'llm-judge' ||
    method === 'hybrid' ||
    method === 'verifier' ||
    method === 'human'
    ? method
    : 'heuristic';
}

export function qualitySignalFromPolicyScore(
  score: ScoreForLearning | null | undefined,
  verifier?: string
): QualitySignal {
  if (!score) return { value: undefined, provenance: { method: 'none' } };
  const value = Number.isFinite(score.overall) ? score.overall : undefined;
  return {
    value,
    provenance: {
      method: score.judgeFailed ? 'heuristic' : asMethod(score.method),
      policy: score.policy,
      confidence: score.confidence,
      judgeFailed: score.judgeFailed === true,
      ...(verifier ? { verifier } : {}),
    },
  };
}

// ── Execution success ───────────────────────────────────────────────────────

export type ExecutionFailureReason =
  'degraded' | 'recovered_by_fallback' | 'no_successful_call' | 'empty_content' | 'zero_tokens';

export interface ExecutionOutcome {
  succeeded: boolean;
  reason?: ExecutionFailureReason;
  totalTokens: number;
}

function hasToolCalls(result: OrchestrationResult): boolean {
  const message = result.finalResponse?.choices?.[0]?.message as
    { tool_calls?: unknown[] } | undefined;
  return Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
}

function finalContentText(result: OrchestrationResult): string {
  const content = result.finalResponse?.choices?.[0]?.message?.content as unknown;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('');
  }
  return '';
}

function hasArtifacts(result: OrchestrationResult): boolean {
  return (result.artifacts?.length ?? 0) > 0 || (result.toolArtifacts?.length ?? 0) > 0;
}

export function totalTokensOf(result: OrchestrationResult): number {
  const fromExecutions = (result.modelsUsed ?? []).reduce(
    (sum, m) => sum + (Number(m?.response?.usage?.total_tokens) || 0),
    0
  );
  if (fromExecutions > 0) return fromExecutions;
  return Number(result.finalResponse?.usage?.total_tokens) || 0;
}

/**
 * Whether an execution actually produced an answer. A success requires a
 * served (not degraded) response with content, tool calls or artifacts, at
 * least one successful provider call when calls were recorded, and provider
 * usage above zero tokens unless the answer is a tool call or an artifact.
 */
export function classifyExecutionOutcome(result: OrchestrationResult): ExecutionOutcome {
  const totalTokens = totalTokensOf(result);
  const metadata = (result.metadata ?? {}) as Record<string, unknown>;
  const text = finalContentText(result);
  const toolCalls = hasToolCalls(result);
  const artifacts = hasArtifacts(result);

  if (metadata.degraded === true || text.startsWith('[DEGRADED]')) {
    return { succeeded: false, reason: 'degraded', totalTokens };
  }
  if (metadata.empty_response_recovered === true) {
    return { succeeded: false, reason: 'recovered_by_fallback', totalTokens };
  }
  const calls = result.modelsUsed ?? [];
  if (calls.length > 0 && !calls.some((m) => m?.success === true)) {
    return { succeeded: false, reason: 'no_successful_call', totalTokens };
  }
  if (text.trim().length === 0 && !toolCalls && !artifacts) {
    return { succeeded: false, reason: 'empty_content', totalTokens };
  }
  if (totalTokens <= 0 && !toolCalls && !artifacts) {
    return { succeeded: false, reason: 'zero_tokens', totalTokens };
  }
  return { succeeded: true, totalTokens };
}

// ── Experiment controls ─────────────────────────────────────────────────────

/** Request fields that steer measurement rather than the answer. */
export const EXPERIMENT_CONTROL_FIELDS = [
  'freeze_learning',
  'scoring_policy',
  'ablation_disable',
  'sync_judge',
] as const;

export function carriesExperimentControls(request: ChatRequest): boolean {
  return (
    request.freeze_learning === true ||
    (typeof request.scoring_policy === 'string' && request.scoring_policy.length > 0) ||
    (Array.isArray(request.ablation_disable) && request.ablation_disable.length > 0) ||
    request.sync_judge === true
  );
}

/**
 * Organizations allowed to use experiment controls (the experiment role).
 * `LEARNING_EXPERIMENT_ORG_IDS` is a comma-separated list. Empty means no one.
 */
export function isExperimentOrganization(organizationId: string | undefined): boolean {
  if (!organizationId) return false;
  const raw = process.env.LEARNING_EXPERIMENT_ORG_IDS ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(organizationId);
}

export interface ResolvedExperimentControls {
  ablationDisable?: string[];
  scoringPolicy?: string;
  syncJudge: boolean;
  freezeLearning: boolean;
  /** True when the request carried controls the caller may not use. */
  ignored: boolean;
}

/**
 * Experiment controls a request may apply. Callers outside the experiment role
 * get none of them (policy unchanged). `EXPERIMENT_CONTROLS_POLICY=open`
 * restores the previous behavior, where any caller could set them.
 */
export function resolveExperimentControls(
  request: ChatRequest,
  organizationId: string | undefined
): ResolvedExperimentControls {
  const open = process.env.EXPERIMENT_CONTROLS_POLICY === 'open';
  const allowed = open || isExperimentOrganization(organizationId);
  if (allowed) {
    return {
      ablationDisable: request.ablation_disable,
      scoringPolicy: request.scoring_policy,
      syncJudge: request.sync_judge === true,
      freezeLearning: request.freeze_learning === true,
      ignored: false,
    };
  }
  return { syncJudge: false, freezeLearning: false, ignored: carriesExperimentControls(request) };
}

// ── The learning gate ───────────────────────────────────────────────────────

export type LearningSkipReason =
  'no_score' | 'score_not_measured' | 'frozen' | 'experiment_controls_without_role';

/** Where the admitted quality came from (the decision trace records it). */
export type LearningSource = 'judge' | 'verifier' | 'judge+verifier' | 'human';

export interface LearningSignalDecision {
  /** True when the quality may update learned state (bandit, archive, priors). */
  qualityAdmitted: boolean;
  /** True when this run may write anything to learned state at all. */
  runAdmitted: boolean;
  /** The quality value learners may use; undefined when not admitted. */
  qualityForLearning: number | undefined;
  quality: QualitySignal;
  outcome: ExecutionOutcome;
  reason?: LearningSkipReason;
  /** Objective verifiers run on the answer (R2-04). */
  verification?: ObjectiveVerification;
  /** What the strategy bandit learns from (R2-08); undefined when not admitted. */
  rewardForLearning?: number;
  reward?: CompositeReward;
  source?: LearningSource;
}

function withReward(
  decision: LearningSignalDecision,
  result: OrchestrationResult,
  taskType: string | undefined,
  source: LearningSource
): LearningSignalDecision {
  if (decision.qualityForLearning === undefined) return decision;
  const reward = compositeReward({
    quality: decision.qualityForLearning,
    costUsd: result.totalCost,
    latencyMs: result.totalDuration,
    taskType,
  });
  return { ...decision, reward, rewardForLearning: reward.value, source };
}

/**
 * The single gate for every writer of learned state. A run is excluded
 * entirely when it is frozen (experiment role) or when it carried experiment
 * controls without the role. Its quality is admitted only when measured (judge,
 * hybrid, verifier or human; not a heuristic, not a failed judge, not the
 * observability policy, confidence at least 0.3) and the execution succeeded.
 * Objective verifiers (R2-04) adjust the measured quality, or measure it when
 * no judge did (an execution verdict, a broken structured-output contract).
 * The admitted quality becomes the composite reward the bandit learns from.
 */
export function evaluateLearningSignal(args: {
  result: OrchestrationResult;
  request: ChatRequest;
  policyAwareScore: ScoreForLearning | null | undefined;
  organizationId?: string;
  taskType?: string;
}): LearningSignalDecision {
  const { result, request, policyAwareScore, organizationId } = args;
  const outcome = classifyExecutionOutcome(result);
  const quality = qualitySignalFromPolicyScore(policyAwareScore);
  const controls = resolveExperimentControls(request, organizationId);
  const verification = runObjectiveVerification({
    request,
    answer: finalContentText(result),
    metadata: result.metadata,
    collective: (result.modelsUsed?.length ?? 0) > 1,
  });

  const base = { quality, outcome, verification, qualityForLearning: undefined, qualityAdmitted: false };
  if (controls.ignored) {
    return { ...base, runAdmitted: false, reason: 'experiment_controls_without_role' };
  }
  if (controls.freezeLearning) {
    return { ...base, runAdmitted: false, reason: 'frozen' };
  }
  const judged = judgedQuality(result, policyAwareScore, quality);
  const objective = objectiveQuality(verification, judged);
  if (objective.value === undefined) {
    const reason = !policyAwareScore || result.qualityScore === undefined ? 'no_score' : 'score_not_measured';
    return { ...base, runAdmitted: true, reason };
  }
  // A failed execution is a measured failure: its quality counts as 0 for the
  // arm, whatever a judge said about a placeholder or an empty answer.
  const value = outcome.succeeded ? Math.min(1, Math.max(0, objective.value)) : 0;
  return withReward(
    { ...base, runAdmitted: true, qualityAdmitted: true, qualityForLearning: value },
    result,
    args.taskType ?? request.task_type,
    sourceOf(judged, objective.verifiers)
  );
}

/** The judge's score when it is a measurement (rules of R1-25), clamped to [0, 1]. */
function judgedQuality(
  result: OrchestrationResult,
  score: ScoreForLearning | null | undefined,
  quality: QualitySignal
): number | undefined {
  if (!score || result.qualityScore === undefined || !Number.isFinite(result.qualityScore)) return undefined;
  if (!isScoreValidForLearning(score) || !isMeasuredQuality(quality)) return undefined;
  return Math.min(1, Math.max(0, result.qualityScore));
}

function sourceOf(judged: number | undefined, verifiers: readonly string[]): LearningSource {
  if (judged === undefined) return 'verifier';
  return verifiers.length > 0 ? 'judge+verifier' : 'judge';
}

/** What the bandit learns: the composite reward when there is one, else the admitted quality. */
export function banditRewardOf(reward: number | undefined, quality: number): number {
  return reward ?? quality;
}

/**
 * Explicit feedback (R2-08): a person rated an answer. It is a measurement
 * (method `human`) and goes through the same reward as a judged run, with the
 * cost and latency the run recorded. `rating` is in [0, 1].
 */
export function evaluateFeedbackSignal(args: {
  rating: number;
  costUsd: number | undefined;
  latencyMs: number | undefined;
  taskType?: string;
}): { admitted: boolean; qualityForLearning?: number; rewardForLearning?: number; reward?: CompositeReward } {
  if (!Number.isFinite(args.rating) || args.rating < 0 || args.rating > 1) return { admitted: false };
  const reward = compositeReward({
    quality: args.rating,
    costUsd: args.costUsd,
    latencyMs: args.latencyMs,
    taskType: args.taskType,
  });
  return { admitted: true, qualityForLearning: args.rating, rewardForLearning: reward.value, reward };
}

/** What the decision trace records about learning for one run. */
export function learningTraceOf(decision: LearningSignalDecision): Record<string, unknown> {
  return {
    admitted: decision.qualityAdmitted,
    ...(decision.reason ? { skip_reason: decision.reason } : {}),
    ...(decision.source ? { source: decision.source } : {}),
    ...(decision.qualityForLearning !== undefined ? { quality: decision.qualityForLearning } : {}),
    ...(decision.reward
      ? {
          reward: decision.reward.value,
          cost_penalty: decision.reward.costPenalty,
          latency_penalty: decision.reward.latencyPenalty,
          reward_mode: decision.reward.mode,
          reward_calibration: decision.reward.calibrationVersion,
        }
      : {}),
    ...(decision.verification ? { verification: summarizeVerification(decision.verification) } : {}),
  };
}

/** A copy of the result whose qualityScore is the admitted value (or undefined). */
export function withLearningQuality(
  result: OrchestrationResult,
  decision: LearningSignalDecision
): OrchestrationResult {
  return { ...result, qualityScore: decision.qualityForLearning };
}
