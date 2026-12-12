// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Internal answer-check distiller (D-15, 2026-10-27).
 *
 * The best-of-N verification lever (`context.answerVerifier`) only arms when the
 * request carries an external `ailin_constraints.answer_check` spec — organic
 * production traffic never does, so the system's strongest mechanism stays
 * inert outside experiments (audit R2, mechanism 8: "não há gerador interno de
 * checker em produção"). This module distills a WEAK internal oracle from the
 * consensus's own voters: when ≥3 voters stated an EXPLICIT `FINAL:` answer and
 * a supermajority (≥ 0.67) agrees on the same answer, self-agreement is
 * promoted into a checker. The distilled checker then flows through the SAME
 * `selectWithVerification` sites as an external spec — a divergent synthesis
 * can be overridden to the agreeing voter — at ZERO additional model cost
 * (it reuses candidates the consensus already paid for).
 *
 * HONESTY CONTRACT: this is self-consistency, NOT objective verification. The
 * shared-blind-spot failure mode of majority voting applies in full — when all
 * voters agree on the same WRONG answer, the distilled oracle certifies that
 * wrong answer. Callers MUST stamp the verification artifact with
 * `source: 'internal_self_consistency'` (never present it as an external
 * objective spec) and gate arming behind
 * COLLECTIVE_INTERNAL_ANSWER_CHECK_ENABLED (default OFF).
 *
 * PURE: no I/O, no model calls. The checker is compiled by the existing
 * `resolveAnswerChecker` (locale-aware numeric parsing, trailing-punctuation
 * normalization) so a distilled "98,41" and a synthesis "98.41" grade equal.
 */

import {
  normalizeAnswer,
  resolveAnswerChecker,
  type AnswerCheckSpec,
} from './answer-check-resolver';
import { selfConsistency } from './best-of-n-verifier';
import { parseLocaleNumber } from './locale-number';

/** Supermajority share of parseable voters required to arm the oracle. Below
 *  this, agreement is noise, not evidence. */
const MIN_AGREEMENT = 0.67;
/** Minimum voters with an explicit FINAL answer — 2 agreeing voters prove
 *  nothing (the mode of 2 is always ≥ 0.5 and often 1.0 by chance). */
const MIN_PARSEABLE = 3;

export interface InternalOracleProvenance {
  readonly agreement: number;
  /** The mode in CANONICAL form (lowercase, trailing punctuation stripped) —
   *  the form the checker verifies against, not the voters' raw spelling. */
  readonly modeAnswer: string;
  readonly parseableCount: number;
  readonly voterCount: number;
}

export interface InternalOracle {
  /** Predicate over a candidate's SCOPED extracted answer (same contract as
   *  `context.answerVerifier`). */
  readonly checker: (answer: string) => boolean;
  readonly provenance: InternalOracleProvenance;
}

/** Explicit `FINAL: <content>` line — matched DIRECTLY (not via extractFinalAnswer)
 *  so the numeric-fallback extraction can never vote: a prose reply's incidental
 *  last number must not become an oracle candidate. LAST occurrence wins, exactly
 *  like extractFinalAnswer — a voter that revises ("FINAL: 5" … "FINAL: 7") must
 *  vote with its CONSIDERED answer, or the distiller could arm on an answer the
 *  voters themselves superseded while verification grades the revised one. */
const FINAL_LINE = /FINAL:\s*([^\n]+)/gi;

/**
 * Distill an internal weak oracle from voter outputs, or null when the
 * agreement gates are not met (the caller keeps its judge-driven decision).
 */
export function distillInternalOracle(
  candidateTexts: readonly (string | null | undefined)[]
): InternalOracle | null {
  const answers: string[] = [];
  for (const text of candidateTexts) {
    if (!text) continue;
    const finals = [...text.matchAll(FINAL_LINE)];
    const raw = finals.length > 0 ? finals[finals.length - 1][1].trim() : undefined;
    if (raw) answers.push(raw);
  }
  if (answers.length < MIN_PARSEABLE) return null;

  // Mode is counted over NORMALIZED answers: raw strings would split the vote
  // on spelling variants ("Canberra." vs "Canberra") — the same normalization
  // the compiled checker applies when comparing, so what groups together also
  // verifies together.
  const { answer: mode, agreement } = selfConsistency(answers.map((a) => normalizeAnswer(a)));
  if (mode == null || agreement < MIN_AGREEMENT) return null;

  // A numeric mode grades numerically (locale-aware, tolerance 0) so
  // formatting variants of the same value collapse; otherwise exact string
  // match with the resolver's normalization. resolveAnswerChecker returns
  // null only for structurally impossible specs (empty normalized target),
  // in which case we withhold rather than arm.
  const numeric = parseLocaleNumber(mode);
  const spec: AnswerCheckSpec =
    numeric !== null
      ? { kind: 'numeric_equals', expected: numeric }
      : { kind: 'one_of', accepted: [mode] };
  const checker = resolveAnswerChecker(spec);
  if (!checker) return null;

  return {
    checker,
    provenance: {
      agreement,
      modeAnswer: mode,
      parseableCount: answers.length,
      voterCount: candidateTexts.length,
    },
  };
}

/**
 * Persistence mapping (D-15): pull the best-of-N verification verdict off a
 * strategy result's metadata (consensus rides it on
 * `metadata.consensusArtifacts.verification`) so `finalizeLearningTail` can
 * persist it into `execution_outcomes.observed_metrics`. The verdict informs
 * SELECTION; the judge's qualityScore stays the quality axis — this helper
 * never mixes the two. Undefined for strategies that produced no verdict.
 */
export function extractVerificationOutcome(
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const artifacts = metadata?.consensusArtifacts as { verification?: Record<string, unknown> } | undefined;
  return artifacts?.verification;
}
