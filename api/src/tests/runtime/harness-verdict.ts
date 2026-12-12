// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { VERDICT_MARK } from '../../runtime/sandbox-harness';

/**
 * The run's nonce, read from the harness script a fake sandbox was handed.
 * Fakes use it to answer the way the real harness would, with a verdict line
 * the adapter will accept; a fake that does not echo it gets `error`.
 */
export function nonceOf(script: unknown): string {
  const text = String(script);
  const match = /NONCE\s*=\s*["']([0-9a-f]+)["']/.exec(text);
  if (!match) throw new Error('No nonce found in the harness script the fake sandbox received');
  return match[1];
}

/** What the harness prints on its own stdout for `verdict`, for the run `script` describes. */
export function verdictFor(script: unknown, verdict: Record<string, unknown>): string {
  return `\n${VERDICT_MARK}${nonceOf(script)} ${JSON.stringify(verdict)}\n`;
}

export const PASS_VERDICT = { status: 'completed', results: [{ ok: true }] };
export const FAIL_VERDICT = { status: 'completed', results: [{ ok: false, received: 4 }] };
