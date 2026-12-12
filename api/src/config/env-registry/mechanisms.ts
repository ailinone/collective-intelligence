// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { int, mode, text } from './define';

/**
 * Collective mechanisms that must prove a gain before they act (R2-11, R2-05): the governance table,
 * the evidence gate, debate convergence and judge independence, and selection in place of the
 * length heuristic. Everything that changes what a request receives is off by default.
 */
export const MECHANISM_SPECS = [
  mode('STRATEGY_GOVERNANCE_MODE', ['unified', 'legacy'], 'unified', {
    owner: 'orchestration',
    description:
      'One governance table classifies every strategy (core/orchestration/strategy-governance.ts); the tier caps the automatic level, so consensus, cost-cascade, contextual and reinforcement (experimental) pass the budget pre-flight on automatic paths and debate (fragile) runs only when named. Anything but legacy is unified.',
    rollback: 'legacy: the automatic levels from before the fusion (those four auto, debate auto and excluded only by STRATEGY_AUTO_EXCLUDE_FRAGILE).',
  }),
  mode('STRATEGY_EVIDENCE_GATE', ['off', 'shadow', 'enforce'], 'off', {
    owner: 'orchestration',
    description:
      'Evidence gate on automatic paths: a collective strategy runs for a task class only when the measured paired gain over single (STRATEGY_EVIDENCE_FILE) has a one-sided 95% lower bound above zero. shadow logs the decision without acting; enforce refuses the collective, so the request falls through to single. Synthetic evidence is never accepted.',
    rollback: 'off: no evidence is consulted (the table and the budget pre-flight decide alone).',
  }),
  text('STRATEGY_EVIDENCE_FILE', null, {
    owner: 'orchestration',
    description:
      'JSON file with the paired evidence per (strategy, task class): pairs, mean and standard deviation of the reward difference collective minus single, source and date. Validated as a whole; an invalid file is rejected and the gate sees no evidence.',
    rollback: 'Unset: no evidence, so in enforce no collective passes.',
  }),
  int('STRATEGY_EVIDENCE_MIN_PAIRS', 30, { min: 2 }, {
    owner: 'orchestration',
    description: 'Paired observations a (strategy, task class) needs before its gain estimate can admit the collective.',
    rollback: null,
  }),
  mode('STRATEGY_PARETO_FRONTIER', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description:
      'Whether the selection cascade consults the learned Pareto frontier (OI-09) for a strategy recommendation. Its candidates still pass admission and the evidence gate. Anything but off is on, as before.',
    rollback: 'off: the frontier is skipped and selection goes on to the bandit.',
  }),
  mode('DEBATE_CONVERGENCE_STOP', ['off', 'on'], 'off', {
    owner: 'orchestration',
    description:
      'The debate stops its rounds once the debaters agree on the final answer or stop moving (core/orchestration/strategies/debate-governance.ts).',
    rollback: 'off: every planned round runs.',
  }),
  mode('DEBATE_INDEPENDENT_JUDGE', ['off', 'on'], 'off', {
    owner: 'orchestration',
    description:
      'The debate moderator must come from a model family no debater shares; without one in the pool the debate refuses with `debate_judge_not_independent` and the engine falls back.',
    rollback: 'off: the moderator is chosen by pin or quality, as before.',
  }),
  mode('COLLECTIVE_SELECTION_MODE', ['length', 'verifier'], 'length', {
    owner: 'orchestration',
    description:
      'How parallel, hybrid and massive-parallel choose a candidate: length is the legacy content heuristic; verifier chooses the candidate an objective verifier passes (the caller answer check, the JSON schema) and otherwise the candidate of the strongest model, never by length.',
    rollback: 'length: the legacy heuristic.',
  }),
] as const;
