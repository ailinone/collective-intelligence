// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Training trace, schema v2 (R1-44).
 *
 * v1 (execution_outcomes, shadow_evaluations, collective_*) holds metrics and decisions but not the
 * prompt, the candidates' answers, the label of each answer or where the label came from. v2 is one
 * row per orchestrated request that carries all of that, for organizations that allowed it:
 *
 *   prompt            the redacted messages (or why they are withheld)
 *   candidates        every model answer: redacted text, cost, latency, tokens, and a LABEL
 *   final             the answer the collective delivered, and its label
 *   decision          which strategy, from which decision source, the propensity (not logged yet)
 *   outcome           what the run measured (cost, latency, tokens, quality score)
 *   score_provenance  how the quality score was produced (heuristic, judge, verifier)
 *   consent           the grant that covered the row when it was written
 *
 * A label is `accepted`, `rejected` or null (unknown), always with its source. Only a label whose
 * source is objective (`verifier`, `task_specific_evaluator`) and that is not weak (an internal
 * self-consistency check is weak) is something a dataset may train on as ground truth.
 *
 * Not written yet (the fields exist and are null so the schema does not change when they land):
 * the prompt embedding (needs the embedder call), the propensity of the decision (the bandits do
 * not log it), the sampled strong-judge label calibrated against the verifier.
 *
 * Pure: no I/O. The capture side is `trace-store.ts`.
 */

import { sanitizeForTraining, type SanitizedValue } from './pii-measure';
import type { ChatMessage, ChatRequest, ModelExecution, OrchestrationResult } from '@/types';
import { recentDecisionPropensity } from '@/core/orchestration/decision-audit';

export const TRACE_SCHEMA_VERSION = 2;

/** Limits that keep a row bounded; a longer text is withheld, never truncated into a fragment. */
export const MAX_PROMPT_CHARS = 64_000;
export const MAX_CANDIDATE_CHARS = 32_000;
export const MAX_CANDIDATES = 16;

export type ContentStatus =
  | 'ok'
  | 'withheld_no_content_consent'
  | 'withheld_pii_residual'
  | 'withheld_too_large'
  | 'withheld_empty';

export type LabelSource =
  'verifier' | 'task_specific_evaluator' | 'composite_evaluator' | 'llm_judge' | 'none';

export interface CandidateLabel {
  value: 'accepted' | 'rejected' | null;
  source: LabelSource;
  /** Objective source (execution, numeric check, schema) and not a weak oracle. */
  objective: boolean;
  /** True for an internal self-consistency oracle: it agrees with itself, it is not ground truth. */
  weak: boolean;
  method?: string;
  confidence?: number;
}

export interface TraceCandidate {
  index: number;
  model_id: string;
  provider_id: string | null;
  role: string;
  success: boolean;
  /** This candidate's text is the text that was delivered. */
  selected: boolean;
  response: string | null;
  response_status: ContentStatus;
  cost_usd: number;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  label: CandidateLabel;
}

export interface TrainingTraceV2 {
  schema_version: typeof TRACE_SCHEMA_VERSION;
  request_id: string;
  strategy: string;
  task_type: string | null;
  complexity: string | null;
  consent: { version: string; legal_basis: string | null; include_content: boolean };
  prompt: { status: ContentStatus; messages: Array<{ role: string; content: string }> | null };
  embedding: null;
  decision: {
    decision_source: string | null;
    propensity: number | null;
    propensity_source: 'not_logged' | 'logged';
    logging_policy: string | null;
    candidate_set: Record<string, number> | null;
  };
  candidates: TraceCandidate[];
  final: { response: string | null; response_status: ContentStatus; label: CandidateLabel };
  outcome: {
    success: boolean;
    quality_score: number | null;
    cost_usd: number;
    latency_ms: number;
    total_tokens: number;
  };
  score_provenance: {
    method: 'heuristic' | 'llm-judge' | 'hybrid' | null;
    policy: string | null;
    judge_failed: boolean;
    confidence: number | null;
    heuristic_score: number | null;
    judge_score: number | null;
    verification: Record<string, unknown> | null;
    calibrated_against_verifier: false;
  };
  /** What the PII passes saw while building the row. */
  pii: { redacted: string[]; residual: string[] };
}

/** The part of the engine's policy-aware score the trace records. */
export interface TraceScoreInput {
  method: 'heuristic' | 'llm-judge' | 'hybrid';
  policy: string;
  confidence: number;
  judgeFailed?: boolean;
  heuristicScore?: number;
  judgeScore?: number;
}

export interface TraceBuildInput {
  requestId: string;
  request: Pick<ChatRequest, 'messages'>;
  result: Pick<
    OrchestrationResult,
    'strategyUsed' | 'modelsUsed' | 'finalResponse' | 'totalCost' | 'metadata' | 'qualityScore'
  >;
  taskType?: string | null;
  complexity?: string | null;
  decisionSource?: string | null;
  totalDurationMs: number;
  policyAwareScore: TraceScoreInput | null;
  consent: { version: string; legalBasis: string | null; includeContent: boolean };
}

const NO_LABEL: CandidateLabel = { value: null, source: 'none', objective: false, weak: false };

// ─── Text helpers ───────────────────────────────────────────────────────────

function textOf(content: ChatMessage['content'] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? part.text
        : ''
    )
    .filter((t) => t.length > 0)
    .join('\n');
}

function responseText(response: ModelExecution['response'] | undefined): string {
  return textOf(response?.choices?.[0]?.message?.content);
}

interface Gated<T> {
  value: T | null;
  status: ContentStatus;
  sanitized: SanitizedValue<unknown> | null;
}

/** Redact `value`; withhold it if it is too large or the residual scan still finds something. */
function gate<T>(value: T, size: number, limit: number, includeContent: boolean): Gated<T> {
  if (!includeContent)
    return { value: null, status: 'withheld_no_content_consent', sanitized: null };
  if (size === 0) return { value: null, status: 'withheld_empty', sanitized: null };
  if (size > limit) return { value: null, status: 'withheld_too_large', sanitized: null };
  const sanitized = sanitizeForTraining(value);
  if (sanitized.residual.length > 0) {
    return { value: null, status: 'withheld_pii_residual', sanitized };
  }
  return { value: sanitized.value, status: 'ok', sanitized };
}

// ─── Labels ─────────────────────────────────────────────────────────────────

interface VerificationArtifact {
  decision?: string;
  method?: string;
  confidence?: number;
  synthesisVerified?: boolean;
  verifiedModelId?: string;
  source?: string;
  internalProvenance?: unknown;
}

interface ParticipantArtifact {
  modelId?: string;
  evaluatorVerdict?: 'pass' | 'fail' | 'uncertain';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function consensusArtifacts(metadata: Record<string, unknown> | undefined): {
  verification: VerificationArtifact | null;
  participants: ParticipantArtifact[];
  scoringMode: string | null;
} {
  const artifacts = isRecord(metadata?.consensusArtifacts) ? metadata?.consensusArtifacts : null;
  if (!artifacts) return { verification: null, participants: [], scoringMode: null };
  return {
    verification: isRecord(artifacts.verification)
      ? (artifacts.verification as VerificationArtifact)
      : null,
    participants: Array.isArray(artifacts.participantOutputs)
      ? (artifacts.participantOutputs.filter(isRecord) as ParticipantArtifact[])
      : [],
    scoringMode: typeof artifacts.scoringMode === 'string' ? artifacts.scoringMode : null,
  };
}

/**
 * The verdict, without the answer: an internal oracle's provenance carries `modeAnswer` (model
 * text), which only the content-gated fields of the trace may hold.
 */
function safeVerification(verification: VerificationArtifact): Record<string, unknown> {
  const { internalProvenance, ...rest } = verification as VerificationArtifact &
    Record<string, unknown>;
  const agreement = isRecord(internalProvenance) ? internalProvenance : null;
  return {
    ...rest,
    ...(agreement
      ? {
          internalProvenance: {
            agreement: agreement.agreement,
            parseableCount: agreement.parseableCount,
            voterCount: agreement.voterCount,
          },
        }
      : {}),
  };
}

function verifierLabel(verification: VerificationArtifact): CandidateLabel {
  const weak = verification.source === 'internal_self_consistency';
  return {
    value: 'accepted',
    source: 'verifier',
    objective: !weak,
    weak,
    method: verification.method,
    confidence: typeof verification.confidence === 'number' ? verification.confidence : undefined,
  };
}

function evaluatorSource(scoringMode: string | null): LabelSource {
  switch (scoringMode) {
    case 'task_specific':
      return 'task_specific_evaluator';
    case 'composite':
      return 'composite_evaluator';
    case 'llm_judge':
      return 'llm_judge';
    default:
      return 'none'; // structural, heuristic_test_only, mock, unavailable: not a label
  }
}

function evaluatorLabel(
  verdict: ParticipantArtifact['evaluatorVerdict'],
  scoringMode: string | null
): CandidateLabel {
  const source = evaluatorSource(scoringMode);
  if (source === 'none' || (verdict !== 'pass' && verdict !== 'fail')) return NO_LABEL;
  return {
    value: verdict === 'pass' ? 'accepted' : 'rejected',
    source,
    // A task-specific evaluator runs something (tests, a numeric check, a schema); a judge or a
    // composite that includes one is a model's opinion and is not ground truth.
    objective: source === 'task_specific_evaluator',
    weak: false,
  };
}

// ─── Builder ────────────────────────────────────────────────────────────────

export function buildTrainingTraceV2(input: TraceBuildInput): TrainingTraceV2 {
  const includeContent = input.consent.includeContent;
  const { verification, participants, scoringMode } = consensusArtifacts(input.result.metadata);
  const pii = { redacted: new Set<string>(), residual: new Set<string>() };
  const note = (sanitized: SanitizedValue<unknown> | null): void => {
    sanitized?.redacted.forEach((p) => pii.redacted.add(p));
    sanitized?.residual.forEach((p) => pii.residual.add(p));
  };

  // prompt
  const rawMessages = (input.request.messages ?? []).map((m) => ({
    role: String(m.role),
    content: textOf(m.content),
  }));
  const promptSize = rawMessages.reduce((n, m) => n + m.content.length, 0);
  const prompt = gate(rawMessages, promptSize, MAX_PROMPT_CHARS, includeContent);
  note(prompt.sanitized);

  // final answer and which candidate it is
  const finalText = responseText(input.result.finalResponse);
  const finalGate = gate(finalText, finalText.length, MAX_CANDIDATE_CHARS, includeContent);
  note(finalGate.sanitized);

  const verifiedFinal =
    verification !== null &&
    ((verification.decision === 'keep_synthesis' && verification.synthesisVerified === true) ||
      verification.decision === 'override_to_voter');
  const finalLabel: CandidateLabel =
    verifiedFinal && verification ? verifierLabel(verification) : NO_LABEL;

  // candidates
  const executions = (input.result.modelsUsed ?? []).slice(0, MAX_CANDIDATES);
  const participantByModel = new Map<string, ParticipantArtifact[]>();
  for (const p of participants) {
    if (typeof p.modelId !== 'string') continue;
    participantByModel.set(p.modelId, [...(participantByModel.get(p.modelId) ?? []), p]);
  }
  const candidates: TraceCandidate[] = executions.map((execution, index) => {
    const text = responseText(execution.response);
    const gated = gate(text, text.length, MAX_CANDIDATE_CHARS, includeContent);
    note(gated.sanitized);

    let label: CandidateLabel = NO_LABEL;
    if (verification?.verifiedModelId && verification.verifiedModelId === execution.modelId) {
      label = verifierLabel(verification);
    } else {
      const queue = participantByModel.get(execution.modelId);
      const participant = queue?.shift();
      if (participant) label = evaluatorLabel(participant.evaluatorVerdict, scoringMode);
    }
    return {
      index,
      model_id: execution.modelId,
      provider_id: execution.provider ?? null,
      role: String(execution.role),
      success: execution.success,
      selected: text.length > 0 && text === finalText,
      response: gated.value,
      response_status: gated.status,
      cost_usd: Number(execution.cost) || 0,
      latency_ms: Number(execution.durationMs) || 0,
      input_tokens: execution.response?.usage?.prompt_tokens ?? null,
      output_tokens: execution.response?.usage?.completion_tokens ?? null,
      label,
    };
  });

  const score = input.policyAwareScore;
  return {
    schema_version: TRACE_SCHEMA_VERSION,
    request_id: input.requestId,
    strategy: String(input.result.strategyUsed),
    task_type: input.taskType ?? null,
    complexity: input.complexity ?? null,
    consent: {
      version: input.consent.version,
      legal_basis: input.consent.legalBasis,
      include_content: includeContent,
    },
    prompt: { status: prompt.status, messages: prompt.value },
    embedding: null,
    decision: decisionOf(input.requestId, input.decisionSource),
    candidates,
    final: { response: finalGate.value, response_status: finalGate.status, label: finalLabel },
    outcome: {
      // Same definitions as the execution_outcomes row the engine writes for this request.
      success: (input.result.qualityScore ?? 0) > 0,
      quality_score: input.result.qualityScore ?? null,
      cost_usd: Number(input.result.totalCost) || 0,
      latency_ms: input.totalDurationMs,
      total_tokens:
        input.result.modelsUsed.length > 0
          ? input.result.modelsUsed.reduce((n, m) => n + (m.response?.usage?.total_tokens ?? 0), 0)
          : (input.result.finalResponse.usage?.total_tokens ?? 0),
    },
    score_provenance: {
      method: score?.method ?? null,
      policy: score?.policy ?? null,
      judge_failed: score?.judgeFailed === true,
      confidence: score?.confidence ?? null,
      heuristic_score: score?.heuristicScore ?? null,
      judge_score: score?.judgeScore ?? null,
      verification: verification ? safeVerification(verification) : null,
      calibrated_against_verifier: false,
    },
    pii: { redacted: [...pii.redacted], residual: [...pii.residual] },
  };
}

/** The decision of a trace, with the propensity the decision audit logged (R2-09). */
function decisionOf(requestId: string, decisionSource: string | null | undefined): TrainingTraceV2['decision'] {
  const logged = recentDecisionPropensity(requestId);
  return {
    decision_source: decisionSource ?? null,
    propensity: logged ? logged.propensity : null,
    propensity_source: logged ? 'logged' : 'not_logged',
    logging_policy: logged?.loggingPolicy ?? null,
    candidate_set: logged?.candidatePropensities ?? null,
  };
}
