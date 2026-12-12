// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Select instead of synthesize, and never by length (R2-05).
 *
 * `parallel`, `hybrid` and `massive-parallel` used to keep the longest, most
 * formatted answer (a content heuristic: length, code fences, lists), and
 * `massive-parallel` and `competitive` then asked one model to merge every
 * candidate. The literature this audit read (arXiv 2603.20324, Self-MoA)
 * finds selection ahead of synthesis and length a poor proxy for
 * correctness. With COLLECTIVE_SELECTION_MODE=verifier (off by default):
 *
 *   1. an objective verifier decides when one applies: the caller's answer
 *      check (`context.answerVerifier`, on the scope it declares) and the
 *      JSON schema of `response_format`; among the candidates that pass, the
 *      strongest model's is kept;
 *   2. a judge (when the caller supplies one) decides only with a margin;
 *   3. otherwise the candidate of the strongest model is returned: the
 *      guaranteed fallback when nothing discriminates.
 *
 * No judge is wired into production: there is no calibrated judge yet
 * (R1-18), so production selection is verifier, then strongest model. The
 * judge path exists for the selection harness (candidate-selection-harness.ts)
 * and for a calibrated judge later.
 */

import { readMode } from '@/config/env-registry';
import { verifyStructuredOutput } from '@/core/verification/structured-output-verifier';
import type { ChatRequest, OrchestrationContext } from '@/types';
import { answerForScope } from '../verification/best-of-n-verifier';
import type { CandidateVerifier } from './candidate-selector';

export { selectByVerifier } from './candidate-selector';

export type CollectiveSelectionMode = 'length' | 'verifier';

export function collectiveSelectionMode(env: NodeJS.ProcessEnv = process.env): CollectiveSelectionMode {
  return readMode('COLLECTIVE_SELECTION_MODE', env) === 'verifier' ? 'verifier' : 'length';
}

/** The objective verifiers a request carries: the caller's answer check and the response_format schema. */
export function requestVerifiers(request: Pick<ChatRequest, 'response_format'>, context: Pick<OrchestrationContext, 'answerVerifier' | 'answerVerifierScope'>): CandidateVerifier[] {
  const verifiers: CandidateVerifier[] = [];
  const check = context.answerVerifier;
  if (check) {
    verifiers.push((text) => {
      const answer = answerForScope(text, context.answerVerifierScope);
      return answer === null ? false : check(answer) === true;
    });
  }
  if (request.response_format) {
    verifiers.push((text) => {
      const verdict = verifyStructuredOutput(request.response_format, text);
      return verdict.applicable && verdict.status !== 'unverifiable' ? verdict.status === 'passed' : null;
    });
  }
  return verifiers;
}
