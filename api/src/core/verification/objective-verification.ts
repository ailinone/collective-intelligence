// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Objective verification of one answer (R2-04): the checks that need no model.
 *
 *  - structured output: the answer honours the request's `response_format`;
 *  - groundedness: the answer's claims are supported by the passages native
 *    RAG injected into the request;
 *  - execution: the verdict an execution verifier already produced (the
 *    `verified-code` strategy runs tests in a sandbox).
 *
 * The verdicts feed the learning gate (quality-signal.ts) and the response.
 * How each one moves the measured quality is defined once, in
 * `objectiveQuality`.
 */

import promClient from 'prom-client';
import { verifyGroundedness, type GroundednessVerdict } from './groundedness-verifier';
import { verifyStructuredOutput, type StructuredOutputVerdict } from './structured-output-verifier';

/** Delimiters of the native-RAG context block (services/chat-request-processor.ts). */
export const RAG_CONTEXT_BEGIN = '<untrusted_context_begin>';
export const RAG_CONTEXT_END = '<untrusted_context_end>';
const RAG_SOURCE_HEADER = /^\[source \d+ \| store=[^\n]*\]$/m;

export interface ExecutionVerdict {
  kind: 'execution';
  applicable: boolean;
  decision?: string;
  source?: string;
  /** Measured value: 1 (client tests) or the verifier's confidence when verified, 0 when every candidate failed. */
  value?: number;
}

export interface ObjectiveVerification {
  structured: StructuredOutputVerdict;
  groundedness: GroundednessVerdict;
  execution: ExecutionVerdict;
  /** True when at least one verifier applied to this answer. */
  covered: boolean;
}

interface MessageLike {
  role?: unknown;
  content?: unknown;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('\n');
  }
  return '';
}

/** The passages of the native-RAG block in the request's system messages. */
export function extractRagPassages(messages: readonly MessageLike[] | undefined): string[] {
  const passages: string[] = [];
  for (const message of messages ?? []) {
    if (message?.role !== 'system') continue;
    const text = textOf(message.content);
    const begin = text.indexOf(RAG_CONTEXT_BEGIN);
    const end = text.indexOf(RAG_CONTEXT_END);
    if (begin === -1 || end <= begin) continue;
    const body = text.slice(begin + RAG_CONTEXT_BEGIN.length, end);
    for (const chunk of body.split(RAG_SOURCE_HEADER)) {
      const passage = chunk.trim();
      if (passage.length > 0) passages.push(passage);
    }
  }
  return passages;
}

/** The execution verdict a strategy left in its metadata. */
export function executionVerdictOf(metadata: Record<string, unknown> | undefined): ExecutionVerdict {
  const artifacts = metadata?.consensusArtifacts as { verification?: Record<string, unknown> } | undefined;
  const v = artifacts?.verification;
  if (!v || v.method !== 'execution_tests') return { kind: 'execution', applicable: false };
  const decision = typeof v.decision === 'string' ? v.decision : undefined;
  const source = typeof v.source === 'string' ? v.source : undefined;
  if (decision === 'verified') {
    const confidence = Number(v.confidence);
    const value = Number.isFinite(confidence) && confidence > 0 ? Math.min(1, confidence) : 1;
    return { kind: 'execution', applicable: true, decision, source, value };
  }
  if (decision === 'abstain') return { kind: 'execution', applicable: true, decision, source, value: 0 };
  return { kind: 'execution', applicable: false, decision, source };
}

const verificationTotal =
  (promClient.register.getSingleMetric('ci_objective_verification_total') as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_objective_verification_total',
    help: 'Answers checked by an objective verifier, by verifier and outcome',
    labelNames: ['verifier', 'outcome'],
  });

const coverageTotal =
  (promClient.register.getSingleMetric('ci_objective_verification_coverage_total') as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_objective_verification_coverage_total',
    help: 'Learning-tail answers, by whether a collective strategy served them and whether any objective verifier applied',
    labelNames: ['collective', 'covered'],
  });

function count(verification: ObjectiveVerification, collective: boolean): void {
  try {
    coverageTotal.inc({ collective: String(collective), covered: String(verification.covered) });
    const { structured, groundedness, execution } = verification;
    if (structured.applicable) verificationTotal.inc({ verifier: 'structured_output', outcome: structured.status ?? 'unknown' });
    if (groundedness.applicable) {
      verificationTotal.inc({ verifier: 'groundedness', outcome: groundedness.unsupported.length > 0 ? 'unsupported_claims' : 'supported' });
    }
    if (execution.applicable) verificationTotal.inc({ verifier: 'execution', outcome: execution.decision ?? 'unknown' });
  } catch {
    /* metrics never break learning */
  }
}

/** Run every objective verifier that applies to this answer. */
export function runObjectiveVerification(args: {
  request: { response_format?: unknown; messages?: readonly MessageLike[] };
  answer: string;
  metadata?: Record<string, unknown>;
  collective?: boolean;
  /** False when the same answer is already counted elsewhere (the response projection). */
  record?: boolean;
}): ObjectiveVerification {
  const structured = verifyStructuredOutput(args.request.response_format, args.answer);
  const groundedness = verifyGroundedness(args.answer, extractRagPassages(args.request.messages));
  const execution = executionVerdictOf(args.metadata);
  const verification = {
    structured,
    groundedness,
    execution,
    covered: structured.applicable || groundedness.applicable || execution.applicable,
  };
  if (args.record !== false) count(verification, args.collective === true);
  return verification;
}

export interface ObjectiveQuality {
  /** Measured quality after the verifiers, or undefined when nothing measured. */
  value: number | undefined;
  /** Verifiers that changed or produced the value. */
  verifiers: string[];
}

/**
 * How the verifiers move a measured quality (`judged`, undefined when no judge
 * measured it):
 *  - an execution verdict is a measurement: averaged with the judge, or alone;
 *  - a broken structured-output contract is a measured failure: 0;
 *  - groundedness caps the quality at the fraction of supported claims; it is
 *    lexical evidence, so it never produces a value on its own.
 */
export function objectiveQuality(v: ObjectiveVerification, judged: number | undefined): ObjectiveQuality {
  const verifiers: string[] = [];
  let value = judged;
  if (v.execution.applicable && v.execution.value !== undefined) {
    value = value === undefined ? v.execution.value : (value + v.execution.value) / 2;
    verifiers.push('execution');
  }
  if (v.structured.applicable && (v.structured.status === 'invalid_json' || v.structured.status === 'schema_violation')) {
    value = 0;
    verifiers.push('structured_output');
  }
  if (value !== undefined && v.groundedness.applicable && v.groundedness.supportedFraction !== undefined) {
    if (v.groundedness.supportedFraction < value) verifiers.push('groundedness');
    value = Math.min(value, v.groundedness.supportedFraction);
  }
  return { value, verifiers };
}

/** Compact form for responses and the decision trace. */
export function summarizeVerification(v: ObjectiveVerification): Record<string, unknown> {
  return {
    covered: v.covered,
    ...(v.structured.applicable
      ? { structured_output: { status: v.structured.status, contract: v.structured.contract, errors: v.structured.errors } }
      : {}),
    ...(v.groundedness.applicable
      ? {
          groundedness: {
            method: v.groundedness.method,
            claims: v.groundedness.claims,
            supported: v.groundedness.supported,
            unsupported: v.groundedness.unsupported.map((c) => ({ claim: c.claim.slice(0, 300), reasons: c.reasons })),
          },
        }
      : {}),
    ...(v.execution.applicable ? { execution: { decision: v.execution.decision, source: v.execution.source } } : {}),
  };
}
