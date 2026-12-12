// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Expected gain of a collective strategy over single, per task class (R2-11).
 *
 * The evidence is paired: for the same task, the reward of the collective
 * minus the reward of the single-model baseline, both measured by the learning
 * gate's admitted signals (quality-signal.ts: judge, verifier, execution or
 * human) and the composite reward (learning-reward.ts), so the cost and the
 * latency the collective spends are inside the difference.
 *
 * One test per (strategy, task class) is not enough: an evidence file with
 * two hundred pairs of which most do not pay produces, at 5% each, a handful
 * of false "collective pays" verdicts, and every request of those classes is
 * then routed to a collective that loses. The index therefore admits a
 * collective only through the Benjamini-Hochberg procedure over all the
 * pairs it tests (false discovery rate 5%): among the admitted
 * (strategy, class) pairs, the expected share whose true gain is not
 * positive is at most 5%. With no evidence, too few pairs or synthetic
 * evidence the verdict is single. "No proof" means single, never "try the
 * collective".
 *
 * Pure: no I/O, no environment reads.
 */

import { z } from 'zod/v3';
import { studentTUpperTail } from './student-t';

const evidenceEntrySchema = z
  .object({
    strategy: z.string().min(1),
    taskClass: z.string().min(1),
    pairs: z.number().int().min(0),
    /** Mean of (collective reward - single reward), rewards in [0, 1]. */
    meanRewardDelta: z.number().min(-1).max(1),
    /** Sample standard deviation of the same differences. */
    sdRewardDelta: z.number().min(0),
    /** Where the pairs came from (experiment id, replay, A/B). */
    source: z.string().min(1),
    measuredAt: z.string().min(1),
    /** Simulated evidence: never admits a collective outside a simulation. */
    synthetic: z.boolean().default(false),
  })
  .strict();

export const evidenceFileSchema = z
  .object({
    version: z.string().min(1),
    entries: z.array(evidenceEntrySchema),
  })
  .strict();

export type StrategyEvidence = z.infer<typeof evidenceEntrySchema>;

export type GainVerdict = 'collective' | 'single';

export interface GainEstimate {
  verdict: GainVerdict;
  /** Mean paired reward difference, or null without usable evidence. */
  expectedGain: number | null;
  /** One-sided p-value of "the gain is not positive". */
  pValue: number | null;
  pairs: number;
  reason: string;
}

export interface EvidenceIndexOptions {
  minPairs: number;
  /** False discovery rate of the admitted pairs (default 0.05). */
  fdr?: number;
  /** Synthetic evidence counts only inside a simulation. */
  allowSynthetic?: boolean;
}

export interface EvidenceIndex {
  readonly entries: ReadonlyMap<string, StrategyEvidence>;
  /** Keys the Benjamini-Hochberg procedure admitted. */
  readonly admitted: ReadonlySet<string>;
  /** Number of pairs tested (eligible entries). */
  readonly tested: number;
  readonly options: Required<EvidenceIndexOptions>;
}

export const DEFAULT_EVIDENCE_FDR = 0.05;

export function normalizeTaskClass(taskType: string | undefined): string {
  const trimmed = (taskType ?? '').trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : 'general';
}

export const evidenceKey = (strategy: string, taskClass: string): string => `${strategy}::${normalizeTaskClass(taskClass)}`;

/** One-sided p-value of H0 "mean gain <= 0" (paired t-test); 1 when the spread is zero and the mean is not positive. */
export function gainPValue(evidence: StrategyEvidence): number {
  if (evidence.pairs < 2) return 1;
  if (evidence.sdRewardDelta === 0) return evidence.meanRewardDelta > 0 ? 0 : 1;
  const t = evidence.meanRewardDelta / (evidence.sdRewardDelta / Math.sqrt(evidence.pairs));
  return studentTUpperTail(t, evidence.pairs - 1);
}

const eligible = (e: StrategyEvidence, o: Required<EvidenceIndexOptions>): boolean =>
  (!e.synthetic || o.allowSynthetic) && e.pairs >= Math.max(2, o.minPairs);

/** Keys admitted by Benjamini-Hochberg at rate `fdr` over the eligible entries. */
function benjaminiHochberg(entries: ReadonlyMap<string, StrategyEvidence>, o: Required<EvidenceIndexOptions>): { admitted: Set<string>; tested: number } {
  const tested = [...entries].filter(([, e]) => eligible(e, o)).map(([key, e]) => ({ key, p: gainPValue(e) }));
  tested.sort((a, b) => a.p - b.p);
  let cutoff = -1;
  tested.forEach((item, i) => {
    if (item.p <= ((i + 1) * o.fdr) / tested.length) cutoff = i;
  });
  return { admitted: new Set(tested.slice(0, cutoff + 1).map((item) => item.key)), tested: tested.length };
}

/** Index of entries by (strategy, task class); a later duplicate replaces an earlier one. */
export function buildEvidenceIndex(list: readonly StrategyEvidence[], options: EvidenceIndexOptions): EvidenceIndex {
  const o: Required<EvidenceIndexOptions> = {
    minPairs: options.minPairs,
    fdr: options.fdr ?? DEFAULT_EVIDENCE_FDR,
    allowSynthetic: options.allowSynthetic === true,
  };
  const entries = new Map(list.map((e) => [evidenceKey(e.strategy, e.taskClass), e]));
  const { admitted, tested } = benjaminiHochberg(entries, o);
  return { entries, admitted, tested, options: o };
}

export function estimateCollectiveGain(index: EvidenceIndex, strategy: string, taskClass: string | undefined): GainEstimate {
  const key = evidenceKey(strategy, taskClass ?? '');
  const evidence = index.entries.get(key);
  if (!evidence) {
    return { verdict: 'single', expectedGain: null, pValue: null, pairs: 0, reason: 'no paired evidence for this task class' };
  }
  if (evidence.synthetic && !index.options.allowSynthetic) {
    return { verdict: 'single', expectedGain: null, pValue: null, pairs: evidence.pairs, reason: 'synthetic evidence is not admitted' };
  }
  if (!eligible(evidence, index.options)) {
    return { verdict: 'single', expectedGain: evidence.meanRewardDelta, pValue: null, pairs: evidence.pairs, reason: `${evidence.pairs} pairs, ${index.options.minPairs} needed` };
  }
  const pValue = gainPValue(evidence);
  const pays = index.admitted.has(key);
  const detail = `mean gain ${evidence.meanRewardDelta.toFixed(4)}, p ${pValue.toFixed(4)} over ${evidence.pairs} pairs, FDR ${index.options.fdr} across ${index.tested} tested`;
  return {
    verdict: pays ? 'collective' : 'single',
    expectedGain: evidence.meanRewardDelta,
    pValue,
    pairs: evidence.pairs,
    reason: pays ? detail : `${detail}: the collective does not pay`,
  };
}

/** Summary of paired differences as an evidence entry. */
export function evidenceFromPairedDeltas(args: {
  strategy: string;
  taskClass: string;
  deltas: readonly number[];
  source: string;
  measuredAt: string;
  synthetic?: boolean;
}): StrategyEvidence {
  const n = args.deltas.length;
  const mean = n > 0 ? args.deltas.reduce((a, b) => a + b, 0) / n : 0;
  const variance = n > 1 ? args.deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  return {
    strategy: args.strategy,
    taskClass: normalizeTaskClass(args.taskClass),
    pairs: n,
    meanRewardDelta: Math.max(-1, Math.min(1, mean)),
    sdRewardDelta: Math.sqrt(variance),
    source: args.source,
    measuredAt: args.measuredAt,
    synthetic: args.synthetic === true,
  };
}
