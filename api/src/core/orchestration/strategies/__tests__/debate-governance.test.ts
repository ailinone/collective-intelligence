// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-11: the debate stops on convergence and is judged by a family no
 * debater shares (both behind flags, off by default).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DebateJudgeIndependenceError, continueDebate, independentModerator } from '../debate-governance';
import {
  assessRoundConvergence,
  finalAnswerOf,
  independentModeratorIndex,
  tokenJaccard,
  type RoundConvergence,
} from '../debate-convergence';
import {
  DEFAULT_DEBATE_SIMULATION,
  runDebateConvergenceSimulation,
  type DebateArm,
  type DebateSimulationConfig,
  type DebateSimulationReport,
} from '../debate-convergence-simulation';
import { makeModel } from './consensus-strategy.fixtures';

const pos = (answers: string[], filler = 'reasoning') =>
  answers.map((a, i) => ({ participant: `d${i}`, position: `${filler} of d${i}\nFINAL: ${a}` }));

afterEach(() => {
  delete process.env.DEBATE_CONVERGENCE_STOP;
  delete process.env.DEBATE_INDEPENDENT_JUDGE;
});

describe('final answers and similarity', () => {
  it('reads the FINAL line, else the last line, normalized', () => {
    expect(finalAnswerOf('long text\n**Final answer:** Canberra.')).toBe('canberra');
    expect(finalAnswerOf('first\n\nThe answer is 42!\n')).toBe('the answer is 42');
    expect(finalAnswerOf('')).toBe('');
    expect(tokenJaccard('a b c', 'a b c')).toBe(1);
    expect(tokenJaccard('a b', 'c d')).toBe(0);
  });
});

describe('round convergence', () => {
  it('one unanimous round is not yet convergence; the same unanimity twice is', () => {
    expect(assessRoundConvergence(undefined, pos(['x', 'x', 'x'])).converged).toBe(false);
    expect(assessRoundConvergence(pos(['x', 'y', 'x']), pos(['x', 'x', 'x'])).converged).toBe(false);
    const verdict: RoundConvergence = assessRoundConvergence(pos(['x', 'x', 'x']), pos(['x', 'x', 'x']));
    expect(verdict).toMatchObject({ converged: true, reason: 'agreement', agreement: 1, movementSimilarity: 1 });
  });

  it('a split that no longer moves stops; a split in which someone moved does not', () => {
    expect(assessRoundConvergence(pos(['x', 'y', 'x']), pos(['x', 'y', 'x']))).toMatchObject({ converged: true, reason: 'no-movement' });
    expect(assessRoundConvergence(pos(['x', 'y', 'y']), pos(['x', 'y', 'x'])).converged).toBe(false);
    // same answers, rewritten arguments: still moving
    expect(assessRoundConvergence(pos(['x', 'y'], 'alpha beta gamma'), pos(['x', 'y'], 'delta epsilon zeta')).converged).toBe(false);
  });

  it('continueDebate runs every planned round unless the flag is on', () => {
    const rounds = [{ positions: pos(['x', 'x']) }, { positions: pos(['x', 'x']) }];
    expect(continueDebate(2, 3, rounds)).toBe(true);
    expect(continueDebate(4, 3, rounds)).toBe(false);
    process.env.DEBATE_CONVERGENCE_STOP = 'on';
    expect(continueDebate(2, 3, rounds)).toBe(false);
    expect(continueDebate(1, 3, rounds.slice(0, 1))).toBe(true);
    expect(continueDebate(1, 3, [])).toBe(true);
  });
});

describe('independent moderator', () => {
  it('keeps the chosen moderator when its family is unique, else picks one that is, else refuses', () => {
    expect(independentModeratorIndex(['a', 'b', 'c'], 1)).toBe(1);
    expect(independentModeratorIndex(['a', 'a', 'b'], 0)).toBe(2);
    expect(independentModeratorIndex(['a', 'a', 'b', 'b'], 0)).toBeNull();
  });

  it('is a no-op with the flag off and fails closed with it on', () => {
    const of = (provider: string, i: number) => ({ m: makeModel({ id: `m${i}`, provider, providerId: provider }) });
    const people = ['openai', 'openai', 'anthropic'].map(of);
    expect(independentModerator(people, people[0], (p) => p.m)).toBe(people[0]);
    process.env.DEBATE_INDEPENDENT_JUDGE = 'on';
    expect(independentModerator(people, people[0], (p) => p.m)).toBe(people[2]);
    const sameFamily = ['x', 'x', 'x'].map(of);
    expect(() => independentModerator(sameFamily, sameFamily[0], (p) => p.m)).toThrow(DebateJudgeIndependenceError);
  });
});

describe('synthetic measurement (simulated debaters, verifier knows the gold answer)', () => {
  it('the stop keeps the objective accuracy of the full debate and saves rounds', () => {
    const config: DebateSimulationConfig = { ...DEFAULT_DEBATE_SIMULATION };
    const report: DebateSimulationReport = runDebateConvergenceSimulation(config);
    const full: DebateArm = report.full;
    expect(full.roundsRun).toBe(config.tasks * config.plannedRounds);
    expect(report.synthetic).toBe(true);
    expect(report.config.tasks).toBe(DEFAULT_DEBATE_SIMULATION.tasks);
    expect(report.roundReduction).toBeGreaterThan(0.1);
    // non-inferiority, margin 1 pp, paired over the same trajectories
    expect(report.accuracyDelta.lo).toBeGreaterThan(-0.01);
  });
});
