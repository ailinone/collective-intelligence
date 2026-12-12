// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Panel of independent judges (R1-18).
 *
 * The panel keeps, in the caller's ranking order, the judges that are independent of every author
 * (judge-family.ts) and whose families do not overlap: two judges of one lab are one vote, not two.
 * The panel score is the median, which a single outlying judge cannot move far.
 */

import { judgeIndependence, modelFamilies, JudgeIndependenceError, type IndependenceVerdict, type ModelRef } from './judge-family';

interface PanelSelection<J extends ModelRef> {
  panel: J[];
  excluded: Array<{ judge: J; reason: string }>;
}

interface PanelOptions {
  /** Maximum panel size; default 3. */
  size?: number;
  /** Refuse authors whose family is unknown (gold-set gate, calibration harness). */
  strictAuthors?: boolean;
}

export function selectIndependentPanel<J extends ModelRef>(
  ranked: readonly J[],
  authors: readonly ModelRef[],
  options: PanelOptions = {}
): PanelSelection<J> {
  const size = Math.max(1, options.size ?? 3);
  const panel: J[] = [];
  const excluded: Array<{ judge: J; reason: string }> = [];
  const taken = new Set<string>();
  for (const judge of ranked) {
    const verdict: IndependenceVerdict = judgeIndependence(judge, authors, { strictAuthors: options.strictAuthors });
    if (!verdict.independent) {
      excluded.push({ judge, reason: verdict.detail });
      continue;
    }
    const families = [...modelFamilies(judge)];
    const overlap = families.filter((family) => taken.has(family));
    if (overlap.length > 0) {
      excluded.push({ judge, reason: `the panel already has a judge of ${overlap.join(', ')}` });
      continue;
    }
    if (panel.length >= size) continue;
    for (const family of families) taken.add(family);
    panel.push(judge);
  }
  return { panel, excluded };
}

/** The independent judges of `ranked`, in order, without the family-diversity rule. */
export function filterIndependentJudges<J extends ModelRef>(ranked: readonly J[], authors: readonly ModelRef[]): J[] {
  return ranked.filter((judge) => judgeIndependence(judge, authors).independent);
}

/** Like `selectIndependentPanel`, but throws when fewer than `minimum` judges qualify. */
export function requireIndependentPanel<J extends ModelRef>(
  ranked: readonly J[],
  authors: readonly ModelRef[],
  minimum: number,
  options: PanelOptions = {}
): J[] {
  const { panel, excluded } = selectIndependentPanel(ranked, authors, options);
  if (panel.length < minimum) {
    const why = excluded.map((e) => `${e.judge.id}: ${e.reason}`).join('; ');
    throw new JudgeIndependenceError(`only ${panel.length} independent judge(s) of distinct families, ${minimum} required (${why || 'no candidate'})`);
  }
  return panel;
}

/** Median of the panel's scores; null when no judge answered. */
export function panelMedian(scores: readonly number[]): number | null {
  const usable = scores.filter((s) => Number.isFinite(s));
  if (usable.length === 0) return null;
  const sorted = [...usable].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
