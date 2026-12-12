// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic report of the judge panel (R2-10): panels sampled per task from a
 * simulated pool, the families excluded for authorship, and Cohen's kappa
 * between the simulated judges per task type. The judges are simulated
 * (each labels an answer right with a fixed accuracy per task type), so the
 * kappa shows the report works, not how real judges agree.
 */

import { createRng } from '@/core/experiment/synthetic-sampling';
import { kappaByTaskType, sampleJudgePanel, type JudgeCandidate, type JudgeLabels } from './judge-panel';

const POOL: JudgeCandidate[] = [
  { modelId: 'judge-a1', family: 'family-a' },
  { modelId: 'judge-a2', family: 'family-a' },
  { modelId: 'judge-b1', family: 'family-b' },
  { modelId: 'judge-c1', family: 'family-c' },
  { modelId: 'judge-d1', family: 'family-d' },
  { modelId: 'judge-e1', family: 'family-e' },
];

const ACCURACY: Record<string, number> = { qa: 0.9, 'open-ended': 0.7 };

export function simulatePanelAgreement(seed = 20261128, tasks = 400): {
  synthetic: true;
  incompletePanels: number;
  authorFamilyJudged: number;
  kappa: ReturnType<typeof kappaByTaskType>;
} {
  const rng = createRng(seed);
  const labels: JudgeLabels[] = [];
  let incomplete = 0;
  let authorJudged = 0;
  for (let t = 0; t < tasks; t++) {
    const taskType = t % 2 === 0 ? 'qa' : 'open-ended';
    const authors = [POOL[Math.floor(rng() * POOL.length)].family];
    const panel = sampleJudgePanel(POOL, authors, rng);
    if (!panel.complete) incomplete += 1;
    if (panel.judges.some((j) => authors.includes(j.family))) authorJudged += 1;
    const right = rng() < 0.6;
    for (const judge of panel.judges) {
      const sees = rng() < ACCURACY[taskType] ? right : !right;
      labels.push({ taskType, itemId: `t${t}`, judge: judge.family, label: sees ? 'right' : 'wrong' });
    }
  }
  return { synthetic: true, incompletePanels: incomplete, authorFamilyJudged: authorJudged, kappa: kappaByTaskType(labels) };
}
