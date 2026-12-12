// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deferral signals of the cascade (R2-06): how likely the cheap answer is to
 * be right, from what can be observed about it.
 *
 *   logprob            exp(mean token log-probability) of the answer, when the
 *                      provider returns log-probabilities
 *   self-consistency   agreement of two samples of the cheap model: 1 when
 *                      their final answers match, otherwise the token overlap
 *   small judge        a cheap judge's score in [0, 1]
 *
 * The combination is the mean of the signals present. It is a rule, not a
 * probability: the result is a `ConfidenceScore` of kind `heuristic`,
 * `uncalibrated`, until a calibration artifact (cascade-calibration.ts)
 * maps it to a decision with a guaranteed risk. A score of one provenance is
 * never compared with a threshold fitted on another (the artifact records
 * which signals it was fitted on).
 */

import type { ConfidenceScore } from '@/core/orchestration/confidence-schema';

export type DeferralSignalName = 'logprob' | 'selfConsistency' | 'judge';

export interface DeferralSignals {
  logprob?: number;
  selfConsistency?: number;
  judge?: number;
}

export interface DeferralScore {
  score: ConfidenceScore;
  /** Signals that produced it, in a fixed order (part of the calibration key). */
  signals: DeferralSignalName[];
}

const SIGNAL_ORDER: readonly DeferralSignalName[] = ['logprob', 'selfConsistency', 'judge'];

/** exp of the mean token log-probability; null without usable log-probabilities. */
export function logprobConfidence(tokenLogprobs: readonly number[] | null | undefined): number | null {
  const usable = (tokenLogprobs ?? []).filter((lp) => Number.isFinite(lp) && lp <= 0);
  if (usable.length === 0) return null;
  return Math.exp(usable.reduce((a, b) => a + b, 0) / usable.length);
}

function finalAnswer(text: string): string {
  const match = /^\s*final(?:\s+answer)?\s*[:-]\s*(.+)$/im.exec(text);
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
  return (match?.[1] ?? lines[lines.length - 1] ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function overlap(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const tb = new Set(b.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  if (ta.size === 0 && tb.size === 0) return 1;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared);
}

/** Agreement of two samples: 1 when the final answers match, else the token overlap of the answers. */
export function selfConsistencyConfidence(first: string, second: string): number {
  const a = finalAnswer(first);
  const b = finalAnswer(second);
  if (a.length > 0 && a === b) return 1;
  return overlap(first, second);
}

export function combineDeferralSignals(signals: DeferralSignals): DeferralScore | null {
  const present = SIGNAL_ORDER.filter((name) => {
    const v = signals[name];
    return v !== undefined && Number.isFinite(v);
  });
  if (present.length === 0) return null;
  const value = present.reduce((sum, name) => sum + Math.min(1, Math.max(0, signals[name] as number)), 0) / present.length;
  return {
    score: { value, kind: 'heuristic', calibrationStatus: 'uncalibrated', sourceHint: `deferral:${present.join('+')}` },
    signals: present,
  };
}
