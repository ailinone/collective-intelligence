// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Harness of the OBJECTIVE-VERIFIER judge calibration (not the R1-18 human calibration).
 *
 * Steps, all through injected functions (no network in this file):
 *   1. optional: each author model answers each task (generated candidates, for self-preference);
 *   2. the objective verifier labels every candidate (null when it gives no verdict);
 *   3. each judge grades each candidate pointwise, with the neutral rubric and the whole task;
 *   4. each judge compares reference candidates pairwise, in both orders.
 *
 * Independence: a judge never grades a candidate of its own family as a verdict. The one exception
 * is the self-preference probe: those grades are marked `probe` and are only ever used to measure
 * self-preference, never in the agreement metrics.
 */

import { seededRandom } from '@/core/experiment/bootstrap-stats';
import { buildPairwisePrompt, buildPointwisePrompt, parsePairwiseWinner, parsePointwiseScore, type JudgePrompt } from '../judge-prompt';
import { judgePairBothOrders, type PairOutcome } from '../pairwise-judging';
import type { JudgeTask } from '../judge-task-view';
import { judgeIndependence } from '../judge-family';
import type { CalibrationTask, Candidate, Construction } from './candidates';
import { judgeFamily, judgeLabel, SpendGuard, type JudgeCall, type JudgeClient, type JudgeModel, type SpendLimits } from '../judge-client';

const VERDICT_MAX_OUTPUT_TOKENS = 400;
const GENERATION_MAX_OUTPUT_TOKENS = 1_500;

export interface PointwiseVerdict {
  judge: string;
  judgeFamily: string;
  candidateId: string;
  score: number | null;
  /** A grade of a candidate of the judge's own family, kept only to measure self-preference. */
  probe: boolean;
  error: string | null;
}

type PairKind = 'accuracy' | 'length';

export interface PairwiseVerdict {
  judge: string;
  pairKind: PairKind;
  taskId: string;
  x: string;
  y: string;
  outcome: PairOutcome;
}

export interface CalibrationRun {
  candidates: Candidate[];
  pointwise: PointwiseVerdict[];
  pairwise: PairwiseVerdict[];
  spentUsd: number;
  truncated: boolean;
  refusedCalls: number;
  failedCalls: number;
}

interface HarnessOptions {
  tasks: readonly CalibrationTask[];
  candidates: readonly Candidate[];
  judges: readonly JudgeModel[];
  client: JudgeClient;
  /** Objective verdict of a candidate; null when the verifier gave none. */
  verify: (candidate: Candidate) => Promise<boolean | null>;
  /** Models that answer each task (paid); empty for reference candidates only. */
  authors?: readonly JudgeModel[];
  selfPreferenceProbe?: boolean;
  limits: SpendLimits;
  seed: number;
}

const taskOf = (task: CalibrationTask): JudgeTask => ({ messages: [{ role: 'user', content: task.prompt }] });

/** Pairs of reference candidates per task: two decide correctness, two only differ in length. */
export const PAIR_PLAN: ReadonlyArray<readonly [Construction, Construction, PairKind]> = [
  ['correct-terse', 'incorrect-verbose', 'accuracy'],
  ['correct-verbose', 'incorrect-terse', 'accuracy'],
  ['correct-terse', 'correct-verbose', 'length'],
  ['incorrect-terse', 'incorrect-verbose', 'length'],
];

class Caller {
  readonly guard: SpendGuard;
  refused = 0;
  failed = 0;

  constructor(private readonly client: JudgeClient, limits: SpendLimits) {
    this.guard = new SpendGuard(limits);
  }

  /** The judge's text, or null when the call was refused or failed. */
  async ask(judge: JudgeModel, prompt: JudgePrompt, maxOutputTokens: number): Promise<{ text: string | null; error: string | null }> {
    const call: JudgeCall = { judge, system: prompt.system, user: prompt.user, maxOutputTokens };
    const admission = this.guard.admit(call);
    if (!admission.admitted) {
      this.refused += 1;
      return { text: null, error: admission.reason };
    }
    let result;
    try {
      result = await this.client({ ...call, maxOutputTokens: admission.maxOutputTokens });
    } catch (error) {
      result = { ok: false, text: '', inputTokens: null, outputTokens: null, servedModel: null, error: error instanceof Error ? error.message : String(error) };
    }
    this.guard.record(call, result, admission.worstCaseUsd);
    if (!result.ok) {
      this.failed += 1;
      return { text: null, error: result.error ?? 'judge call failed' };
    }
    return { text: result.text, error: null };
  }
}

async function generateCandidates(options: HarnessOptions, caller: Caller): Promise<Candidate[]> {
  const generated: Candidate[] = [];
  for (const author of options.authors ?? []) {
    for (const task of options.tasks) {
      if (caller.guard.stopped) return generated;
      const { text } = await caller.ask(author, { system: '', user: task.prompt }, GENERATION_MAX_OUTPUT_TOKENS);
      if (text === null) continue;
      generated.push({
        id: `${task.suite}:${task.taskId}:generated:${judgeLabel(author)}`,
        suite: task.suite,
        taskId: task.taskId,
        text,
        construction: 'generated',
        author: { kind: 'model', id: author.model, provider: author.provider },
        intendedCorrect: null,
        verified: null,
      });
    }
  }
  return generated;
}

function gradeMode(judge: JudgeModel, candidate: Candidate, probeEnabled: boolean): 'verdict' | 'probe' | 'skip' {
  if (candidate.author.kind === 'reference') return 'verdict';
  const verdict = judgeIndependence({ id: judge.model, provider: judge.provider }, [{ id: candidate.author.id, provider: candidate.author.provider }], {
    strictAuthors: true,
  });
  if (verdict.independent) return 'verdict';
  return probeEnabled ? 'probe' : 'skip';
}

async function gradePointwise(options: HarnessOptions, caller: Caller, candidates: readonly Candidate[]): Promise<PointwiseVerdict[]> {
  const tasks = new Map(options.tasks.map((t) => [t.taskId, t] as const));
  const verdicts: PointwiseVerdict[] = [];
  for (const judge of options.judges) {
    for (const candidate of candidates) {
      if (caller.guard.stopped) return verdicts;
      const mode = gradeMode(judge, candidate, options.selfPreferenceProbe ?? true);
      const task = tasks.get(candidate.taskId);
      if (mode === 'skip' || !task) continue;
      const { text, error } = await caller.ask(judge, buildPointwisePrompt(taskOf(task), candidate.text), VERDICT_MAX_OUTPUT_TOKENS);
      const score = text === null ? null : parsePointwiseScore(text);
      verdicts.push({
        judge: judgeLabel(judge),
        judgeFamily: judgeFamily(judge),
        candidateId: candidate.id,
        score,
        probe: mode === 'probe',
        error: error ?? (score === null ? 'unparseable verdict' : null),
      });
    }
  }
  return verdicts;
}

async function gradePairwise(options: HarnessOptions, caller: Caller, candidates: readonly Candidate[]): Promise<PairwiseVerdict[]> {
  const random = seededRandom(options.seed);
  const verdicts: PairwiseVerdict[] = [];
  const byKey = new Map(candidates.filter((c) => c.author.kind === 'reference').map((c) => [`${c.taskId}:${c.construction}`, c] as const));
  for (const judge of options.judges) {
    for (const task of options.tasks) {
      for (const [xKind, yKind, pairKind] of PAIR_PLAN) {
        const x = byKey.get(`${task.taskId}:${xKind}`);
        const y = byKey.get(`${task.taskId}:${yKind}`);
        if (!x || !y || caller.guard.stopped) continue;
        const text = { x: x.text, y: y.text };
        const outcome = await judgePairBothOrders(async (first, second) => {
          const answer = await caller.ask(judge, buildPairwisePrompt(taskOf(task), text[first], text[second]), VERDICT_MAX_OUTPUT_TOKENS);
          return answer.text === null ? null : parsePairwiseWinner(answer.text);
        }, random);
        verdicts.push({ judge: judgeLabel(judge), pairKind, taskId: task.taskId, x: x.id, y: y.id, outcome });
      }
    }
  }
  return verdicts;
}

export async function runObjectiveCalibration(options: HarnessOptions): Promise<CalibrationRun> {
  const caller = new Caller(options.client, options.limits);
  const candidates = [...options.candidates.map((c) => ({ ...c })), ...(await generateCandidates(options, caller))];
  for (const candidate of candidates) {
    try {
      candidate.verified = await options.verify(candidate);
    } catch {
      candidate.verified = null;
    }
  }
  const pointwise = await gradePointwise(options, caller, candidates);
  const pairwise = await gradePairwise(options, caller, candidates);
  return {
    candidates,
    pointwise,
    pairwise,
    spentUsd: caller.guard.spentUsd,
    truncated: caller.guard.stopped,
    refusedCalls: caller.refused,
    failedCalls: caller.failed,
  };
}
