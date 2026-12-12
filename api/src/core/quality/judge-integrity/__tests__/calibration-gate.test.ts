// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The calibration gate (R1-18), on a SYNTHETIC gold set: these tests prove that the gate computes
 * and decides what it claims. No judge is calibrated here; the synthetic set is labelled as such in
 * every report it produces.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluateCalibrationGate, GATE_THRESHOLDS, renderGateReport } from '../calibration-gate';
import { validateGoldSet, type GoldItem, type JudgeScore } from '../gold-set';
import { runGoldSetCli } from '../scripts/judge-gold-set';
import { syntheticGoldSet, syntheticJudgeScores } from './synthetic-gold-set';

const set = syntheticGoldSet();
const GOOD = { model: 'claude-synthetic-judge', provider: 'anthropic' };
const NOISY = { model: 'gemini-synthetic-judge', provider: 'google' };
const SAME_FAMILY = { model: 'gpt-synthetic-judge', provider: 'openai' };

const synthetic = (scores: JudgeScore[], items: GoldItem[] = set.items) =>
  evaluateCalibrationGate({ gold: { rows: items, errors: [] }, scores: { rows: scores, errors: [] }, mode: 'synthetic' });

describe('calibration gate on a SYNTHETIC gold set (arithmetic only)', () => {
  it('the synthetic set meets the structural requirements, and only as synthetic', () => {
    expect(set.items.length).toBe(360);
    expect(validateGoldSet(set.items, 'synthetic')).toEqual([]);
    const asHuman = validateGoldSet(set.items, 'human');
    expect(asHuman.some((e) => e.includes('a synthetic item cannot calibrate a judge'))).toBe(true);
    expect(asHuman.some((e) => e.includes('not marked human'))).toBe(true);
  });

  it('passes a judge that tracks the hidden quality, and says SYNTHETIC, not calibration', () => {
    const report = synthetic(syntheticJudgeScores(set, GOOD, { seed: 1, noise: 0.03 }));
    expect(report.status).toBe('pass');
    expect(report.calibratedJudges).toEqual(['anthropic/claude-synthetic-judge']);
    expect(report.alpha).toBeGreaterThan(GATE_THRESHOLDS.minAlpha);
    expect(report.synthetic).toBe(true);
    expect(report.isHumanCalibration).toBe(false);
    expect(renderGateReport(report)).toContain('SYNTHETIC SET: arithmetic check only, NOT a judge calibration');
  });

  it('fails a noisy judge per task type (Spearman and MAE)', () => {
    const report = synthetic(syntheticJudgeScores(set, NOISY, { seed: 2, noise: 0.35 }));
    expect(report.status).toBe('fail');
    const judge = report.judges[0];
    expect(judge.perType.every((t) => t.mae !== null && t.mae > GATE_THRESHOLDS.maxMae)).toBe(true);
    expect(report.calibratedJudges).toEqual([]);
  });

  it('fails a judge whose ranking is right but whose scale is off (MAE gate alone)', () => {
    const report = synthetic(syntheticJudgeScores(set, GOOD, { seed: 3, noise: 0.01, bias: 0.2 }));
    expect(report.status).toBe('fail');
    expect(report.judges[0].perType.every((t) => (t.spearman ?? 0) > 0.9)).toBe(true);
  });

  it('fails when the annotators disagree (alpha below 0.7) even with a perfect judge', () => {
    const noisy = syntheticGoldSet({ annotatorNoise: 0.4, seed: 9 });
    const report = synthetic(syntheticJudgeScores(noisy, GOOD, { seed: 4, noise: 0 }), noisy.items);
    expect(report.alpha).toBeLessThan(GATE_THRESHOLDS.minAlpha);
    expect(report.status).toBe('fail');
    expect(report.reasons.join('\n')).toContain('Krippendorff alpha');
  });

  it('counts every verdict of a judge on a response of its own family as a violation (mutation: drop the check)', () => {
    const scores = syntheticJudgeScores(set, SAME_FAMILY, { seed: 5, noise: 0.02 });
    const report = synthetic(scores);
    const ownFamily = set.items.filter((i) => i.response_author.kind === 'model').length;
    expect(report.judges[0].independenceViolations).toBe(ownFamily);
    expect(report.status).toBe('fail');
  });

  it('holds a judge only to the items it may grade', () => {
    const onlyIndependent = syntheticJudgeScores(set, SAME_FAMILY, { seed: 6, noise: 0.02, only: (i) => i.response_author.kind === 'human' });
    const report = synthetic(onlyIndependent);
    expect(report.judges[0].independenceViolations).toBe(0);
    expect(report.judges[0].missingItems).toBe(0);
    expect(report.status).toBe('pass');
  });

  it('fails a judge that left eligible items unscored', () => {
    const partial = syntheticJudgeScores(set, GOOD, { seed: 7, noise: 0.02 }).slice(10);
    const report = synthetic(partial);
    expect(report.judges[0].missingItems).toBe(10);
    expect(report.status).toBe('fail');
  });
});

describe('calibration gate fails closed', () => {
  it('is blocked without a gold set (the state today), with a clear message', () => {
    const report = evaluateCalibrationGate({ gold: null, scores: null, goldPath: '/x/gold-set.jsonl' });
    expect(report.status).toBe('blocked');
    expect(report.reasons[0]).toContain('no human gold set at /x/gold-set.jsonl');
    expect(report.reasons[0]).toContain('blocked');
    expect(renderGateReport(report)).toContain('Judge-graded benchmarks stay blocked');
  });

  it('is blocked with a valid gold set and no judge scores', () => {
    const report = evaluateCalibrationGate({ gold: { rows: set.items, errors: [] }, scores: null, mode: 'synthetic' });
    expect(report.status).toBe('blocked');
  });

  it('is invalid when the gold set is small, lacks a language, or has one annotator', () => {
    const few = set.items.filter((i) => i.language === 'en').slice(0, 100);
    const report = evaluateCalibrationGate({ gold: { rows: few, errors: [] }, scores: { rows: [], errors: [] }, mode: 'synthetic' });
    expect(report.status).toBe('invalid');
    expect(report.reasons.join('\n')).toContain('at least 300 required');
    expect(report.reasons.join('\n')).toContain('pt-BR: 0 items');
    const single = set.items.map((i) => ({ ...i, annotations: i.annotations.slice(0, 1) }));
    const one = evaluateCalibrationGate({ gold: { rows: single, errors: [] }, scores: { rows: [], errors: [] }, mode: 'synthetic' });
    expect(one.status).toBe('invalid');
    expect(one.reasons[0]).toContain('at least 2 required');
  });

  it('a synthetic set run through the human gate is invalid: it can never pass as a calibration', () => {
    const report = evaluateCalibrationGate({
      gold: { rows: set.items, errors: [] },
      scores: { rows: syntheticJudgeScores(set, GOOD, { seed: 1, noise: 0.03 }), errors: [] },
    });
    expect(report.status).toBe('invalid');
    expect(report.isHumanCalibration).toBe(false);
  });
});

describe('judge-gold-set gate command', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'judge-gate-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('exits 3 (blocked) and writes status=blocked when there is no gold set', () => {
    const out: string[] = [];
    const githubOutput = path.join(dir, 'gh-output');
    writeFileSync(githubOutput, '');
    const code = runGoldSetCli(['gate', '--gold', path.join(dir, 'absent.jsonl'), '--judge-scores', path.join(dir, 'none.jsonl'), '--github-output', githubOutput], (l) => out.push(l));
    expect(code).toBe(3);
    expect(out.join('\n')).toContain('BLOCKED');
    expect(readFileSync(githubOutput, 'utf8')).toContain('status=blocked');
  });

  it('exits 2 (invalid) on a gold file whose rows do not parse', () => {
    const gold = path.join(dir, 'bad.jsonl');
    writeFileSync(gold, '{"item_id": 1}\nnot json\n');
    const out: string[] = [];
    expect(runGoldSetCli(['gate', '--gold', gold], (l) => out.push(l))).toBe(2);
    expect(out.join('\n')).toContain('line 2: not JSON');
  });

  it('the repository has no gold set yet, so the default gate is blocked', () => {
    expect(runGoldSetCli(['gate'], () => undefined)).toBe(3);
  });
});
