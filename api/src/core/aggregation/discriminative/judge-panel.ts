// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A panel of three judges from distinct model families, none of them the
 * family of an author, sampled per request; and the agreement between
 * judges (Cohen's kappa) reported per task type (R2-10).
 *
 * The audit found judges of the same family as the voters (CI3 §2.3, CI4
 * §3.2e). The panel refuses an author's family outright and takes at most one
 * judge per family. Sampling (seeded, so a decision is reproducible) spreads
 * the judging load and keeps one judge from becoming a fixed point an author
 * can learn to please. When fewer than `size` families qualify, the panel is
 * returned incomplete and says so; callers decide whether that is enough.
 */

import type { Rng } from '@/core/experiment/synthetic-sampling';

export interface JudgeCandidate {
  modelId: string;
  family: string;
}

export interface JudgePanel {
  judges: JudgeCandidate[];
  complete: boolean;
  /** Families refused because an author belongs to them. */
  excludedFamilies: string[];
}

export function sampleJudgePanel(
  candidates: readonly JudgeCandidate[],
  authorFamilies: readonly string[],
  rng: Rng,
  size = 3
): JudgePanel {
  const excluded = new Set(authorFamilies.map((f) => f.toLowerCase()));
  const byFamily = new Map<string, JudgeCandidate[]>();
  for (const c of candidates) {
    const family = c.family.toLowerCase();
    if (excluded.has(family)) continue;
    byFamily.set(family, [...(byFamily.get(family) ?? []), c]);
  }
  const families = [...byFamily.keys()].sort();
  for (let i = families.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [families[i], families[j]] = [families[j], families[i]];
  }
  const judges = families.slice(0, size).map((family) => {
    const members = byFamily.get(family) as JudgeCandidate[];
    return members[Math.floor(rng() * members.length)];
  });
  return { judges, complete: judges.length === size, excludedFamilies: [...excluded].sort() };
}

/** Cohen's kappa between two judges' labels on the same items (null when undefined). */
export function cohenKappa(a: readonly string[], b: readonly string[]): number | null {
  if (a.length !== b.length || a.length === 0) return null;
  const n = a.length;
  const labels = [...new Set([...a, ...b])];
  const observed = a.filter((x, i) => x === b[i]).length / n;
  const expected = labels.reduce((sum, l) => sum + (a.filter((x) => x === l).length / n) * (b.filter((x) => x === l).length / n), 0);
  return expected === 1 ? null : (observed - expected) / (1 - expected);
}

export interface JudgeLabels {
  taskType: string;
  itemId: string;
  judge: string;
  label: string;
}

/** Mean pairwise Cohen's kappa of the judges, per task type, over the items both judged. */
export function kappaByTaskType(labels: readonly JudgeLabels[]): Record<string, { kappa: number | null; pairs: number }> {
  const out: Record<string, { kappa: number | null; pairs: number }> = {};
  for (const taskType of [...new Set(labels.map((l) => l.taskType))].sort()) {
    const rows = labels.filter((l) => l.taskType === taskType);
    const judges = [...new Set(rows.map((r) => r.judge))].sort();
    const kappas: number[] = [];
    for (let i = 0; i < judges.length; i++) {
      for (let j = i + 1; j < judges.length; j++) {
        const left = new Map(rows.filter((r) => r.judge === judges[i]).map((r) => [r.itemId, r.label]));
        const shared = rows.filter((r) => r.judge === judges[j] && left.has(r.itemId));
        const k = cohenKappa(shared.map((r) => left.get(r.itemId) as string), shared.map((r) => r.label));
        if (k !== null) kappas.push(k);
      }
    }
    out[taskType] = { kappa: kappas.length > 0 ? kappas.reduce((a, b) => a + b, 0) / kappas.length : null, pairs: kappas.length };
  }
  return out;
}
