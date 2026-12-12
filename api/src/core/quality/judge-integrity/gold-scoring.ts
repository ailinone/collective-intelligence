// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Scores the human gold set with the judges (paid), producing the judge-score file the gate reads.
 *
 * Each judge grades each item with the neutral rubric and the whole task. A judge never grades an
 * item whose response was written by a model of its family, or by a model whose family is unknown
 * (strict independence): such pairs are skipped and counted, and the gate then reports the item as
 * unscored by that judge rather than accepting a dependent verdict.
 */

import type { GoldItem, JudgeScore } from './gold-set';
import { judgeIndependence } from './judge-family';
import { SpendGuard, type JudgeClient, type JudgeModel, type SpendLimits } from './judge-client';
import { buildPointwisePrompt, parsePointwiseScore } from './judge-prompt';

const GOLD_VERDICT_MAX_OUTPUT_TOKENS = 400;

interface GoldScoringRun {
  scores: JudgeScore[];
  skippedDependent: number;
  failed: number;
  refused: number;
  spentUsd: number;
  truncated: boolean;
}

export async function scoreGoldSet(options: {
  items: readonly GoldItem[];
  judges: readonly JudgeModel[];
  client: JudgeClient;
  limits: SpendLimits;
  runId: string;
}): Promise<GoldScoringRun> {
  const guard = new SpendGuard(options.limits);
  const run: GoldScoringRun = { scores: [], skippedDependent: 0, failed: 0, refused: 0, spentUsd: 0, truncated: false };
  for (const judge of options.judges) {
    for (const item of options.items) {
      if (guard.stopped) break;
      const authors = item.response_author.kind === 'model' ? [{ id: item.response_author.model, provider: item.response_author.provider }] : null;
      if (authors && !judgeIndependence({ id: judge.model, provider: judge.provider }, authors, { strictAuthors: true }).independent) {
        run.skippedDependent += 1;
        continue;
      }
      const prompt = buildPointwisePrompt(item.task, item.response);
      const call = { judge, system: prompt.system, user: prompt.user, maxOutputTokens: GOLD_VERDICT_MAX_OUTPUT_TOKENS };
      const admission = guard.admit(call);
      if (!admission.admitted) {
        run.refused += 1;
        continue;
      }
      const result = await options.client({ ...call, maxOutputTokens: admission.maxOutputTokens }).catch((error: unknown) => ({
        ok: false,
        text: '',
        inputTokens: null,
        outputTokens: null,
        servedModel: null,
        error: String(error),
      }));
      guard.record(call, result, admission.worstCaseUsd);
      const score = result.ok ? parsePointwiseScore(result.text) : null;
      if (score === null) {
        run.failed += 1;
        continue;
      }
      run.scores.push({ item_id: item.item_id, judge: { model: judge.model, provider: judge.provider }, score, run_id: options.runId });
    }
  }
  run.spentUsd = guard.spentUsd;
  run.truncated = guard.stopped;
  return run;
}
