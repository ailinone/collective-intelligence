// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Competence per (model, task type) from objective verifications, and the
 * vote weight it implies (R2-10).
 *
 * Only an objective verdict counts as evidence of competence: an answer
 * check, a schema, an execution result (core/verification). Each record says
 * whether a model's own answer passed. The competence is the posterior mean
 * of a Beta(1, 1) prior updated by those records, so a model with no record
 * sits at 0.5 and earns no more weight than a coin.
 *
 * The weight is the log-odds of competence (the optimal weight of
 * independent voters, Nitzan and Paroush 1982), floored at a small positive
 * value: a model below 0.5 does not get a negative weight (that would let a
 * consistently wrong voter steer the vote by contradiction).
 */

export interface VerificationRecord {
  modelId: string;
  taskType: string;
  passed: boolean;
}

export interface Competence {
  /** Posterior mean of the pass rate. */
  mean: number;
  /** Objective verifications behind it. */
  n: number;
}

export const MIN_VOTE_WEIGHT = 0.05;

const key = (modelId: string, taskType: string): string => `${modelId}::${taskType.trim().toLowerCase() || 'general'}`;

export function competenceTable(records: readonly VerificationRecord[]): ReadonlyMap<string, Competence> {
  const counts = new Map<string, { passed: number; n: number }>();
  for (const r of records) {
    const k = key(r.modelId, r.taskType);
    const c = counts.get(k) ?? { passed: 0, n: 0 };
    c.n += 1;
    if (r.passed) c.passed += 1;
    counts.set(k, c);
  }
  return new Map([...counts].map(([k, c]) => [k, { mean: (c.passed + 1) / (c.n + 2), n: c.n }]));
}

export function competenceOf(table: ReadonlyMap<string, Competence>, modelId: string, taskType: string): Competence {
  return table.get(key(modelId, taskType)) ?? { mean: 0.5, n: 0 };
}

export function voteWeight(competence: Competence): number {
  const p = Math.min(0.99, Math.max(0.01, competence.mean));
  return Math.max(MIN_VOTE_WEIGHT, Math.log(p / (1 - p)));
}
