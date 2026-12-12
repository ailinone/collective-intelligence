// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SYNTHETIC gold set, for the tests of the gate's arithmetic only.
 *
 * Every item and every annotation is marked synthetic, the annotators are simulated (a hidden
 * "true" quality plus seeded noise) and the set is generated, never stored. It proves that the
 * statistics and the gate compute what they claim on data whose answer is known; it is not, and is
 * never presented as, a calibration of any judge against humans.
 */

import { seededRandom } from '@/core/experiment/bootstrap-stats';
import { GOLD_LANGUAGES, GOLD_TASK_TYPES, type GoldItem, type JudgeScore } from '../gold-set';

export interface SyntheticOptions {
  seed?: number;
  perCell?: number;
  annotators?: number;
  /** Standard deviation of each simulated annotator's noise. */
  annotatorNoise?: number;
}

export interface SyntheticSet {
  items: GoldItem[];
  /** The hidden quality each simulated annotator saw through noise. */
  truth: Map<string, number>;
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));

export function gaussian(random: () => number): () => number {
  return () => {
    const u = Math.max(random(), 1e-12);
    const v = random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

export function syntheticGoldSet(options: SyntheticOptions = {}): SyntheticSet {
  const random = seededRandom(options.seed ?? 424242);
  const normal = gaussian(random);
  const perCell = options.perCell ?? 30;
  const annotators = options.annotators ?? 3;
  const noise = options.annotatorNoise ?? 0.05;
  const items: GoldItem[] = [];
  const truth = new Map<string, number>();
  for (const type of GOLD_TASK_TYPES) {
    for (const language of GOLD_LANGUAGES) {
      for (let k = 0; k < perCell; k += 1) {
        const id = `synthetic-${type}-${language}-${k}`;
        const quality = random();
        truth.set(id, quality);
        items.push({
          schema_version: 1,
          item_id: id,
          task_type: type,
          language,
          synthetic: true,
          task: { messages: [{ role: 'user', content: `SYNTHETIC task ${id}` }] },
          response: `SYNTHETIC response ${id}`,
          response_author: k % 2 === 0 ? { kind: 'model', model: 'gpt-synthetic', provider: 'openai' } : { kind: 'human' },
          annotations: Array.from({ length: annotators }, (_, a) => ({
            annotator_id: `synthetic-annotator-${a + 1}`,
            annotator_kind: 'synthetic' as const,
            score: clamp(quality + noise * normal()),
          })),
        });
      }
    }
  }
  return { items, truth };
}

/** Scores of a simulated judge: the hidden quality plus noise (and an optional bias). */
export function syntheticJudgeScores(
  set: SyntheticSet,
  judge: { model: string; provider: string },
  options: { seed: number; noise: number; bias?: number; only?: (item: GoldItem) => boolean }
): JudgeScore[] {
  const normal = gaussian(seededRandom(options.seed));
  return set.items
    .filter((item) => options.only?.(item) ?? true)
    .map((item) => ({
      item_id: item.item_id,
      judge,
      score: clamp((set.truth.get(item.item_id) as number) + (options.bias ?? 0) + options.noise * normal()),
    }));
}
