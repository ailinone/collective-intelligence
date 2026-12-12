// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression suite of the superiority claim (R2-17), harness only.
 *
 * A versioned item set (300+ items, stratified by family and modality, at least 40% with an
 * objective check) is run through the arms of the continuous benchmark: `router` (model auto),
 * `best-member` (the strongest single model of the pool, on its native API), and two or three
 * frontier models called directly (`frontier-*`, one of them with extended reasoning). Two gates
 * read the paired results:
 *
 *   per PR       auto against the last release on the same items: the lower bound of the 95%
 *                paired bootstrap interval of the delta is >= -2 pp, and the cost per solved
 *                item is not higher. An unmeasurable cost fails the gate.
 *   per release  in every family the product claims to be superior in, the interval of
 *                auto minus each frontier arm lies above zero.
 *
 * Pure: the runs themselves use runSuite with injected arms.
 */
import { pairedDeltaBootstrap } from './bootstrap-stats';
import type { ArmId, Observation } from './public-suite-harness';

export const REGRESSION_MIN_ITEMS = 300;
export const REGRESSION_MIN_OBJECTIVE_SHARE = 0.4;
export const REGRESSION_MIN_ITEMS_PER_FAMILY = 20;
export const PR_GATE_MIN_DELTA = -0.02;

export interface RegressionItem {
  id: string;
  family: string;
  modality: 'text' | 'code' | 'image' | 'audio' | 'video' | 'document' | 'tool-use';
  /** True when the item has a deterministic grader (answer check, tests, ground truth). */
  objective: boolean;
  prompt: string;
}

const MODALITIES: ReadonlySet<string> = new Set(['text', 'code', 'image', 'audio', 'video', 'document', 'tool-use']);

/** Every reason the item set cannot serve as the regression suite (empty when it can). */
export function validateRegressionSuite(items: readonly RegressionItem[]): string[] {
  const problems: string[] = [];
  if (items.length < REGRESSION_MIN_ITEMS) problems.push(`${items.length} items, at least ${REGRESSION_MIN_ITEMS} required`);
  const ids = new Set<string>();
  const perFamily = new Map<string, number>();
  let objective = 0;
  for (const item of items) {
    if (ids.has(item.id)) problems.push(`duplicate id ${item.id}`);
    ids.add(item.id);
    if (!MODALITIES.has(item.modality)) problems.push(`${item.id}: unknown modality ${item.modality}`);
    if (!item.family) problems.push(`${item.id}: no family`);
    if (!item.prompt?.trim()) problems.push(`${item.id}: empty prompt`);
    perFamily.set(item.family, (perFamily.get(item.family) ?? 0) + 1);
    if (item.objective) objective += 1;
  }
  if (items.length > 0 && objective / items.length < REGRESSION_MIN_OBJECTIVE_SHARE) {
    problems.push(`${objective} of ${items.length} items have an objective check, at least ${REGRESSION_MIN_OBJECTIVE_SHARE * 100}% required`);
  }
  for (const [family, n] of [...perFamily.entries()].sort()) {
    if (n < REGRESSION_MIN_ITEMS_PER_FAMILY) problems.push(`family ${family}: ${n} items, at least ${REGRESSION_MIN_ITEMS_PER_FAMILY} required`);
  }
  return problems;
}

function passByItem(observations: readonly Observation[], arm: ArmId): Map<string, Observation[]> {
  const out = new Map<string, Observation[]>();
  for (const o of observations) {
    if (o.arm !== arm) continue;
    const list = out.get(o.taskId) ?? [];
    list.push(o);
    out.set(o.taskId, list);
  }
  return out;
}

const rate = (rows: readonly Observation[]) => rows.filter((o) => o.pass).length / rows.length;

function pairedDelta(
  a: Map<string, Observation[]>,
  b: Map<string, Observation[]>,
  keep: (item: string) => boolean,
  seed: number,
  resamples: number
): { items: number; mean: number; lo: number; hi: number } | null {
  const deltas: number[] = [];
  for (const [item, rows] of a) {
    const other = b.get(item);
    if (!other || !keep(item)) continue;
    deltas.push(rate(rows) - rate(other));
  }
  const interval = pairedDeltaBootstrap(deltas, { resamples, seed });
  return interval ? { items: deltas.length, mean: interval.mean, lo: interval.lo, hi: interval.hi } : null;
}

/** USD per solved item; null when any answered row has no cost or nothing was solved. */
export function costPerSolved(rows: readonly Observation[]): number | null {
  if (rows.some((o) => o.ok && o.costUsd === null)) return null;
  const solved = rows.filter((o) => o.pass).length;
  if (solved === 0) return null;
  return rows.reduce((acc, o) => acc + (o.costUsd ?? 0), 0) / solved;
}

export interface GateResult {
  passed: boolean;
  reasons: string[];
}

export function prGate(input: {
  current: readonly Observation[];
  lastRelease: readonly Observation[];
  arm?: ArmId;
  seed?: number;
  resamples?: number;
}): GateResult & { delta: ReturnType<typeof pairedDelta>; costPerSolved: { current: number | null; lastRelease: number | null } } {
  const arm = input.arm ?? 'router';
  const seed = input.seed ?? 20261128;
  const resamples = input.resamples ?? 5000;
  const cur = input.current.filter((o) => o.arm === arm);
  const base = input.lastRelease.filter((o) => o.arm === arm);
  const delta = pairedDelta(passByItem(cur, arm), passByItem(base, arm), () => true, seed, resamples);
  const cost = { current: costPerSolved(cur), lastRelease: costPerSolved(base) };
  const reasons: string[] = [];
  if (!delta) reasons.push('no item was run by both the PR and the last release');
  else if (delta.lo < PR_GATE_MIN_DELTA) {
    reasons.push(`lower bound of the delta ${(100 * delta.lo).toFixed(1)} pp is below ${PR_GATE_MIN_DELTA * 100} pp`);
  }
  if (cost.current === null || cost.lastRelease === null) reasons.push('cost per solved item is not measurable');
  else if (cost.current > cost.lastRelease) {
    reasons.push(`cost per solved item rose from $${cost.lastRelease.toFixed(4)} to $${cost.current.toFixed(4)}`);
  }
  return { passed: reasons.length === 0, reasons, delta, costPerSolved: cost };
}

export interface FamilyComparison {
  family: string;
  frontierArm: ArmId;
  delta: ReturnType<typeof pairedDelta>;
  superior: boolean;
}

export function releaseGate(input: {
  observations: readonly Observation[];
  items: readonly RegressionItem[];
  /** Families the product claims to be superior in; the gate checks exactly these. */
  claimedFamilies: readonly string[];
  arm?: ArmId;
  seed?: number;
  resamples?: number;
}): GateResult & { comparisons: FamilyComparison[] } {
  const arm = input.arm ?? 'router';
  const seed = input.seed ?? 20261128;
  const resamples = input.resamples ?? 5000;
  const familyOf = new Map(input.items.map((i) => [i.id, i.family]));
  const frontierArms = [...new Set(input.observations.map((o) => o.arm).filter((a) => a.startsWith('frontier-')))].sort();
  const reasons: string[] = [];
  if (input.claimedFamilies.length === 0) reasons.push('no family is claimed: nothing may be announced as superior');
  if (frontierArms.length < 2) reasons.push(`${frontierArms.length} frontier arm(s) ran, at least 2 are required`);
  const auto = passByItem(input.observations, arm);
  const comparisons: FamilyComparison[] = [];
  for (const family of input.claimedFamilies) {
    for (const frontier of frontierArms) {
      const delta = pairedDelta(auto, passByItem(input.observations, frontier), (item) => familyOf.get(item) === family, seed, resamples);
      const superior = delta !== null && delta.lo > 0;
      comparisons.push({ family, frontierArm: frontier, delta, superior });
      if (!superior) {
        reasons.push(
          delta
            ? `${family}: ${arm} vs ${frontier} interval [${(100 * delta.lo).toFixed(1)}, ${(100 * delta.hi).toFixed(1)}] pp does not exclude zero from above`
            : `${family}: no paired item between ${arm} and ${frontier}`
        );
      }
    }
  }
  return { passed: reasons.length === 0, reasons, comparisons };
}
