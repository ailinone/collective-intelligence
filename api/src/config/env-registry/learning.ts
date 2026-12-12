// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, mode, num, text } from './define';

/** Strategy learning: the composite reward, explicit feedback, off-policy promotion and the bandit rollback (R2-08, R2-09). */
export const LEARNING_SPECS = [
  mode('LEARNING_REWARD_MODE', ['composite', 'quality'], 'composite', {
    owner: 'orchestration',
    description:
      'What the strategy bandit learns from: the composite reward (measured quality minus a cost and a latency penalty, core/learning/learning-reward.ts) or the measured quality alone. Anything but quality is composite.',
    rollback: 'quality: the bandit learns from the measured quality alone, as before R2-08.',
  }),
  text('LEARNING_REWARD_CALIBRATION_FILE', null, {
    owner: 'orchestration',
    description:
      'JSON file overriding the reward coefficients (lambda, mu, cost and latency scales, per task type). Validated as a whole; an invalid file is rejected and the versioned defaults stay in force.',
    rollback: 'Unset to return to the versioned defaults.',
  }),
  mode('RESPONSE_FEEDBACK_LEARNING', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description:
      'Whether a rating sent to POST /v1/feedback updates the strategy bandit (through the learning gate, bounded per organization). The rating is stored either way. Anything but off is on.',
    rollback: 'off: ratings are stored and not learned from.',
  }),
  bool('STRATEGY_ROLLOUT_ENABLED', 'false', {
    owner: 'orchestration',
    description:
      'Off-policy promotion of strategies per niche (shadow -> canary 1/10/50% -> promoted): the selection path mixes active rollouts in, and the hourly rollout job decides stages from canary-vs-control rewards. Off: no rollout is loaded or decided.',
    rollback: 'false: selection ignores every rollout (the rows stay in strategy_rollouts).',
  }),
  mode('JUDGE_INTEGRITY_MODE', ['enforce', 'off'], 'enforce', {
    owner: 'orchestration',
    description:
      'Learning judge of the quality scorer (R1-18): enforce excludes every judge of the family of an author of the graded response (fails closed when the authors are unknown), uses the neutral rubric with no preference for any way of producing the answer, and shows the judge the whole task (system prompt, earlier turns, constraints, media described) as delimited untrusted data. Anything but off is enforce.',
    rollback: 'off: the previous judge prompt (user messages only, rubric rewarding integrated perspectives) and no author-family exclusion.',
  }),
  int('SHADOW_PROMOTION_LOOKBACK_HOURS', 336, { min: 1 }, {
    owner: 'orchestration',
    description:
      'How far back the shadow-promotion pass reads shadow comparisons not yet consumed. Each comparison is read once.',
    rollback: null,
  }),
  int('SHADOW_PROMOTION_MIN_SAMPLES', 30, { min: 1 }, {
    owner: 'orchestration',
    description:
      'Paired shadow comparisons (same measured scorer on both sides) a pair needs before its 95% interval is decided.',
    rollback: null,
  }),
  int('CC_MIN_CHALLENGER_SAMPLES', 30, { min: 1 }, {
    owner: 'orchestration',
    description:
      'Benchmark results a champion/challenger niche needs before a promotion is considered (it also needs the 95% lower bound of the improvement above zero). It was 3.',
    rollback: 'A lower value promotes on fewer samples (not recommended).',
  }),
  int('BANDIT_MIN_EXECUTIONS', 30, { min: 2 }, {
    owner: 'orchestration',
    description:
      'Admitted rewards a niche needs in its window, and in a snapshot, before the per-niche success-story rollback can compare them. It counted global executions before R2-09.',
    rollback: null,
  }),
  num('BANDIT_ROLLBACK_MIN_EFFECT', 0.05, { min: 0 }, {
    owner: 'orchestration',
    description:
      'A niche is rolled back to its best snapshot when the one-sided 95% upper bound of (current mean reward - snapshot mean) is below minus this value.',
    rollback: 'A larger value makes the rollback rarer.',
  }),
] as const;
