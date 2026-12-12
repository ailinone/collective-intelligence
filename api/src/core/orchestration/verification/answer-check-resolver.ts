// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Declarative answer-check resolver (2026-07-03).
 *
 * The best-of-N verifier (#2) and the consensus verification short-circuit
 * consume an in-process `(answer: string) => boolean` predicate on
 * `OrchestrationContext.answerVerifier`. But the experiment driver — and any
 * external caller — reaches orchestration over HTTP `/v1/chat/completions`,
 * where a function cannot be serialized. This module bridges that gap: a
 * SERIALIZABLE `AnswerCheckSpec` travels on `ailin_constraints.answer_check`,
 * and the orchestration engine resolves it into the predicate before dispatch.
 *
 * This is the piece that lets the v4 benchmark test the collective's thesis in
 * its *winnable* form (select the objectively-verified candidate) instead of
 * re-running the plain LLM-judge form v3 already showed to be a wash.
 *
 * PURE: no I/O. The predicate compares a candidate's already-extracted final
 * answer (see best-of-n-verifier.extractFinalAnswer) against the spec.
 */

import { parseLocaleNumber } from './locale-number';
import { compileLinearRegex } from './linear-regex';
import { parseExecutionTestsSpec, type ExecutionTestsSpec } from './execution-check';

/** Serializable objective check for a task with a verifiable answer. */
export type AnswerCheckSpec =
  /** Exact string match after trim + trailing-punctuation strip
   *  (case-insensitive unless `caseSensitive`). */
  | { readonly kind: 'string_equals'; readonly expected: string; readonly caseSensitive?: boolean }
  /** Numeric equality within `tolerance` (default 0). Non-numeric answers fail. */
  | { readonly kind: 'numeric_equals'; readonly expected: number; readonly tolerance?: number }
  /** Answer must contain every listed substring (case-insensitive unless flagged). */
  | {
      readonly kind: 'contains_all';
      readonly needles: readonly string[];
      readonly caseSensitive?: boolean;
    }
  /** Answer must match against exactly one of a fixed set of accepted strings
   *  (same normalization as `string_equals`). */
  | {
      readonly kind: 'one_of';
      readonly accepted: readonly string[];
      readonly caseSensitive?: boolean;
    }
  /** Full-answer regex (anchored by the pattern itself). `flags` forwarded to RegExp. */
  | { readonly kind: 'regex'; readonly pattern: string; readonly flags?: string }
  /** Run the candidate's code against these tests in an isolated sandbox
   *  (execution-check.ts). Not a text predicate: `resolveAnswerChecker`
   *  returns null for it and the engine resolves it with
   *  `resolveExecutionCheck` for the `verified-code` strategy. */
  | ExecutionTestsSpec;

const norm = (s: string, caseSensitive?: boolean): string => {
  const t = s.trim();
  return caseSensitive ? t : t.toLowerCase();
};

/** A compliant model often ends the FINAL line with sentence punctuation
 *  (`FINAL: Canberra.`) — since the objective grade is authoritative, that
 *  period must not fail an exact match. TRAILING characters only, and applied
 *  SYMMETRICALLY to candidate and expected, so equivalent variants collapse
 *  together but a genuinely wrong answer can never be flipped into a pass.
 *  String-comparison specs only: numeric_equals extracts the number itself,
 *  contains_all is substring-based, and regex owns its own pattern.
 *  Stripped one character at a time (no `+` quantifier) rather than via a
 *  single `[...]+$` regex: that shape is polynomial-time on strings that
 *  DON'T end in the class (e.g. many punctuation chars followed by one
 *  non-punctuation char), since an unanchored `String#replace` retries the
 *  whole quantified run from every start index. */
const TRAILING_PUNCT_CHAR = /[.,;:!?'"`)\]\s]/u;
const stripTrailingPunct = (s: string): string => {
  let end = s.length;
  while (end > 0 && TRAILING_PUNCT_CHAR.test(s[end - 1])) end--;
  return s.slice(0, end);
};

const normEq = (s: string, caseSensitive?: boolean): string =>
  stripTrailingPunct(norm(s, caseSensitive));

/**
 * Canonical form used for exact-match specs — exposed so producers of answers
 * (e.g. the D-15 internal-oracle distiller, which must group spelling variants
 * of the same answer BEFORE counting a mode) normalize with the SAME rules the
 * compiled checker applies when comparing. `caseSensitive` mirrors the spec flag.
 */
export function normalizeAnswer(s: string, caseSensitive?: boolean): string {
  return normEq(s, caseSensitive);
}

/** Parse a candidate answer to a finite number, tolerating surrounding punctuation
 *  and BOTH separator locales ("1,234.56" and "1.234,56" — see locale-number.ts).
 *  The LAST numeric token wins, consistent with extractFinalAnswer, so prose like
 *  "answer 2: 98.41" grades on 98.41. Returns null when nothing numeric is present. */
const toNumber = parseLocaleNumber;

/**
 * Compile a spec into an objective predicate over a candidate's final answer.
 * The predicate NEVER throws — a malformed spec or answer yields `false`, so a
 * bad check can only ever *withhold* verification, never crash a request or
 * falsely pass. Returns null when the spec itself is structurally invalid, so
 * the caller can leave `answerVerifier` unset (task treated as unverifiable).
 */
export function resolveAnswerChecker(
  spec: AnswerCheckSpec | undefined | null
): ((answer: string) => boolean) | null {
  if (!spec || typeof spec !== 'object') return null;

  switch (spec.kind) {
    case 'string_equals': {
      if (typeof spec.expected !== 'string') return null;
      const target = normEq(spec.expected, spec.caseSensitive);
      // An expected that normalizes to nothing (empty / pure punctuation)
      // would match any punctuation-only answer — withhold instead.
      if (target === '') return null;
      return (a) => normEq(a, spec.caseSensitive) === target;
    }
    case 'numeric_equals': {
      if (typeof spec.expected !== 'number' || !Number.isFinite(spec.expected)) return null;
      const tol = typeof spec.tolerance === 'number' && spec.tolerance >= 0 ? spec.tolerance : 0;
      return (a) => {
        const n = toNumber(a);
        return n !== null && Math.abs(n - spec.expected) <= tol;
      };
    }
    case 'contains_all': {
      if (!Array.isArray(spec.needles) || spec.needles.length === 0) return null;
      const needles = spec.needles.map((n) => norm(String(n), spec.caseSensitive));
      return (a) => {
        const hay = norm(a, spec.caseSensitive);
        return needles.every((n) => hay.includes(n));
      };
    }
    case 'one_of': {
      if (!Array.isArray(spec.accepted) || spec.accepted.length === 0) return null;
      const accepted = new Set(
        spec.accepted.map((s) => normEq(String(s), spec.caseSensitive)).filter((s) => s !== '')
      );
      if (accepted.size === 0) return null;
      return (a) => accepted.has(normEq(a, spec.caseSensitive));
    }
    case 'regex': {
      if (typeof spec.pattern !== 'string') return null;
      // spec.pattern/flags are caller-supplied (any external HTTP caller, per the
      // module doc above) and are the whole point of this check kind, so they
      // cannot be escaped or refused wholesale. They are matched by a linear-time
      // engine instead (linear-regex.ts): no input can make it backtrack, so a
      // pattern like `(a+)+$` costs microseconds, not the seconds of event loop
      // the JS engine spends on it (the previous `vm` timeout only interrupted
      // the stall after it had happened). An invalid pattern, one too long or
      // too large once expanded, or one that needs backreferences or lookaround
      // is unverifiable (`null`), never a crash and never a pass.
      const compiled = compileLinearRegex(spec.pattern, spec.flags);
      if (!compiled) return null;
      return (a) => {
        try {
          return compiled.test(a.trim());
        } catch {
          return false;
        }
      };
    }
    case 'execution_tests':
      // Asynchronous, sandboxed check: never a synchronous predicate. A
      // strategy without execution support treats the task as unverified.
      return null;
    default:
      return null;
  }
}

/**
 * The execution check carried by a request's `answer_check`, validated, or
 * null when the spec is another kind or invalid.
 */
export function resolveExecutionCheck(
  spec: AnswerCheckSpec | undefined | null
): ExecutionTestsSpec | null {
  if (!spec || typeof spec !== 'object' || spec.kind !== 'execution_tests') return null;
  return parseExecutionTestsSpec(spec);
}
