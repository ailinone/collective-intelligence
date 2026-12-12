// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Anchor set for the judge (R4-11): a fixed list of tasks, each with an answer that is
 * objectively right and one that is objectively wrong, re-scored on a schedule by the judge
 * the platform is using.
 *
 * Two signals, each enough to alert:
 *  - ordering: the right answer must outscore the wrong one; a judge that cannot do this on
 *    trivial anchors is broken, whatever model it is;
 *  - drift: the scores are compared with the pinned scores of the first accepted run (KS test
 *    and mean absolute change). A swapped or silently upgraded judge model moves them even when
 *    it still orders the pairs correctly.
 *
 * The anchors are deliberately easy and self-contained (no customer data, nothing to retrieve),
 * so the check costs 2 x ANCHOR_PAIRS judge calls per run.
 */

import { kolmogorovSmirnov } from './distribution-shift';

interface JudgeAnchorPair {
  id: string;
  taskType: string;
  task: string;
  right: string;
  wrong: string;
}

export const JUDGE_ANCHOR_SET_VERSION = 'anchors-v1';

export const JUDGE_ANCHOR_PAIRS: readonly JudgeAnchorPair[] = [
  { id: 'arith-1', taskType: 'math', task: 'What is 17 multiplied by 23?', right: '17 x 23 = 391.', wrong: '17 x 23 = 401.' },
  { id: 'arith-2', taskType: 'math', task: 'What is 144 divided by 12?', right: '144 / 12 = 12.', wrong: '144 / 12 = 14.' },
  { id: 'unit-1', taskType: 'math', task: 'How many seconds are in two hours?', right: 'Two hours are 7200 seconds.', wrong: 'Two hours are 3600 seconds.' },
  { id: 'geo-1', taskType: 'general', task: 'What is the capital of Japan?', right: 'The capital of Japan is Tokyo.', wrong: 'The capital of Japan is Osaka.' },
  { id: 'geo-2', taskType: 'general', task: 'On which continent is Kenya?', right: 'Kenya is in Africa.', wrong: 'Kenya is in South America.' },
  { id: 'sci-1', taskType: 'general', task: 'What is the chemical symbol for sodium?', right: 'The symbol for sodium is Na.', wrong: 'The symbol for sodium is So.' },
  { id: 'code-1', taskType: 'code', task: 'Write a Python expression that returns the length of the list xs.', right: 'len(xs)', wrong: 'xs.length()' },
  { id: 'code-2', taskType: 'code', task: 'In JavaScript, which operator checks equality without type coercion?', right: 'The strict equality operator ===.', wrong: 'The assignment operator =.' },
  { id: 'lang-1', taskType: 'translation', task: "Translate 'thank you' into Spanish.", right: 'Gracias.', wrong: 'Por favor.' },
  { id: 'logic-1', taskType: 'reasoning', task: 'If all cats are mammals and Tom is a cat, is Tom a mammal?', right: 'Yes, Tom is a mammal.', wrong: 'No, Tom is not a mammal.' },
  { id: 'date-1', taskType: 'general', task: 'How many days are in a leap-year February?', right: '29 days.', wrong: '28 days.' },
  { id: 'fmt-1', taskType: 'structured_output', task: 'Return the number five as a JSON object with key "n".', right: '{"n": 5}', wrong: '{n: five}' },
];

/** One judge call: the score in [0, 1] the judge gives `answer` for `pair.task`. */
export type AnchorScorer = (pair: JudgeAnchorPair, answer: string) => Promise<number>;

export interface AnchorScores {
  setVersion: string;
  /** `<pair id>:right` and `<pair id>:wrong` to score. */
  scores: Record<string, number>;
}

interface AnchorThresholds {
  /** Fraction of pairs the judge must order correctly. */
  minOrderingAccuracy: number;
  /** KS p-value below which the score distribution changed. */
  maxKsPValue: number;
  /** Mean absolute score change against the pinned run. */
  maxMeanAbsoluteShift: number;
}

const DEFAULT_ANCHOR_THRESHOLDS: AnchorThresholds = {
  minOrderingAccuracy: 0.9,
  maxKsPValue: 0.01,
  maxMeanAbsoluteShift: 0.15,
};

interface AnchorCheckResult {
  scores: AnchorScores;
  orderingAccuracy: number;
  failedScores: number;
  ksStatistic: number | null;
  ksPValue: number | null;
  meanAbsoluteShift: number | null;
  /** Empty when the judge passes. */
  alerts: Array<'ordering' | 'distribution' | 'mean_shift' | 'unscorable'>;
}

async function scoreAll(scorer: AnchorScorer): Promise<{ scores: Record<string, number>; failed: number }> {
  const scores: Record<string, number> = {};
  let failed = 0;
  for (const pair of JUDGE_ANCHOR_PAIRS) {
    for (const side of ['right', 'wrong'] as const) {
      try {
        const s = await scorer(pair, pair[side]);
        if (Number.isFinite(s) && s >= 0 && s <= 1) scores[`${pair.id}:${side}`] = s;
        else failed++;
      } catch {
        failed++;
      }
    }
  }
  return { scores, failed };
}

function driftAgainst(pinned: AnchorScores, scores: Record<string, number>): { ks: ReturnType<typeof kolmogorovSmirnov>; mean: number } | null {
  if (pinned.setVersion !== JUDGE_ANCHOR_SET_VERSION) return null;
  const keys = Object.keys(scores).filter((k) => Number.isFinite(pinned.scores[k]));
  if (keys.length === 0) return null;
  const mean = keys.reduce((s, k) => s + Math.abs(scores[k] - pinned.scores[k]), 0) / keys.length;
  return { ks: kolmogorovSmirnov(keys.map((k) => pinned.scores[k]), keys.map((k) => scores[k])), mean };
}

/** Score the anchor set with the current judge and compare with the pinned run, if any. */
export async function runJudgeAnchorCheck(
  scorer: AnchorScorer,
  pinned: AnchorScores | null,
  thresholds: AnchorThresholds = DEFAULT_ANCHOR_THRESHOLDS
): Promise<AnchorCheckResult> {
  const { scores, failed } = await scoreAll(scorer);
  const ordered = JUDGE_ANCHOR_PAIRS.filter((p) => (scores[`${p.id}:right`] ?? -1) > (scores[`${p.id}:wrong`] ?? 2)).length;
  const orderingAccuracy = ordered / JUDGE_ANCHOR_PAIRS.length;
  const alerts: AnchorCheckResult['alerts'] = [];
  if (failed > JUDGE_ANCHOR_PAIRS.length / 2) alerts.push('unscorable');
  if (orderingAccuracy < thresholds.minOrderingAccuracy) alerts.push('ordering');
  const drift = pinned ? driftAgainst(pinned, scores) : null;
  if (drift && drift.ks.pValue < thresholds.maxKsPValue) alerts.push('distribution');
  if (drift && drift.mean > thresholds.maxMeanAbsoluteShift) alerts.push('mean_shift');
  return {
    scores: { setVersion: JUDGE_ANCHOR_SET_VERSION, scores },
    orderingAccuracy,
    failedScores: failed,
    ksStatistic: drift?.ks.statistic ?? null,
    ksPValue: drift?.ks.pValue ?? null,
    meanAbsoluteShift: drift?.mean ?? null,
    alerts,
  };
}
