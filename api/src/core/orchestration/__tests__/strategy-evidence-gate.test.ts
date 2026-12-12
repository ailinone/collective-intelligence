// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-11: the evidence gate chooses single when the collective does not pay,
 * and the replay measures how often a collective with a negative expected
 * gain still gets routed (synthetic cassettes).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_EVIDENCE_FDR,
  buildEvidenceIndex,
  estimateCollectiveGain,
  evidenceFromPairedDeltas,
  evidenceKey,
  gainPValue,
  type EvidenceIndexOptions,
  type GainVerdict,
  type StrategyEvidence,
} from '../strategy-evidence';
import { regularizedBeta, studentTUpperTail } from '../student-t';
import {
  evaluateEvidenceGate,
  evidenceGateMode,
  loadEvidenceEntries,
  resetEvidenceCache,
  type EvidenceGateDecision,
  type EvidenceGateMode,
  type EvidenceGateOptions,
} from '../strategy-evidence-gate';
import { evaluateAdmission, isParetoFrontierSkipped } from '../strategy-admission';
import { DEFAULT_REPLAY_CONFIG, runEvidenceReplay, type ReplayConfig, type ReplayReport, type RouterReport } from '../strategy-evidence-replay';

const dir = mkdtempSync(join(tmpdir(), 'r2-11-evidence-'));

afterEach(() => {
  delete process.env.STRATEGY_EVIDENCE_GATE;
  delete process.env.STRATEGY_EVIDENCE_FILE;
  delete process.env.STRATEGY_EVIDENCE_MIN_PAIRS;
  delete process.env.STRATEGY_PARETO_FRONTIER;
  resetEvidenceCache();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const entry = (over: Partial<StrategyEvidence> = {}): StrategyEvidence => ({
  strategy: 'consensus',
  taskClass: 'qa',
  pairs: 100,
  meanRewardDelta: 0.05,
  sdRewardDelta: 0.2,
  source: 'experiment-x',
  measuredAt: '2026-11-28',
  synthetic: false,
  ...over,
});

const one = (e: StrategyEvidence, opts: Partial<EvidenceIndexOptions> = {}): { verdict: GainVerdict; reason: string } =>
  estimateCollectiveGain(buildEvidenceIndex([e], { minPairs: opts.minPairs ?? 30, allowSynthetic: opts.allowSynthetic }), e.strategy, e.taskClass);

describe('gain estimator', () => {
  it('chooses the collective only when the paired gain is significantly above zero', () => {
    // t = 0.05 / (0.2 / 10) = 2.5, p ~ 0.007
    expect(one(entry()).verdict).toBe('collective');
    // same mean, wider spread: t = 1, not significant
    expect(one(entry({ sdRewardDelta: 0.5 })).verdict).toBe('single');
    expect(one(entry({ meanRewardDelta: -0.02 })).verdict).toBe('single');
  });

  it('no evidence, too few pairs or synthetic evidence choose single', () => {
    const empty = buildEvidenceIndex([], { minPairs: 30 });
    expect(estimateCollectiveGain(empty, 'consensus', 'qa')).toMatchObject({ verdict: 'single', pairs: 0 });
    expect(one(entry({ pairs: 29 })).verdict).toBe('single');
    expect(one(entry({ synthetic: true })).reason).toContain('synthetic');
    expect(one(entry({ synthetic: true }), { allowSynthetic: true }).verdict).toBe('collective');
  });

  it('controls the false discovery rate across the pairs it tests (Benjamini-Hochberg)', () => {
    // p ~ 0.04 alone is admitted; among 20 null pairs it is not.
    const borderline = entry({ meanRewardDelta: 0.036, sdRewardDelta: 0.2 });
    expect(gainPValue(borderline)).toBeGreaterThan(0.03);
    expect(gainPValue(borderline)).toBeLessThan(0.05);
    expect(one(borderline).verdict).toBe('collective');
    const nulls = Array.from({ length: 19 }, (_, i) => entry({ taskClass: `class-${i}`, meanRewardDelta: 0 }));
    const index = buildEvidenceIndex([borderline, ...nulls], { minPairs: 30 });
    expect(index.tested).toBe(20);
    expect(index.options.fdr).toBe(DEFAULT_EVIDENCE_FDR);
    expect(index.entries.has(evidenceKey('consensus', ' QA '))).toBe(true);
    expect(estimateCollectiveGain(index, 'consensus', 'qa').verdict).toBe('single');
    // a strong pair stays admitted among the same nulls
    const strong = buildEvidenceIndex([entry({ meanRewardDelta: 0.1 }), ...nulls], { minPairs: 30 });
    expect(estimateCollectiveGain(strong, 'consensus', 'qa').verdict).toBe('collective');
  });

  it('computes the t tail exactly', () => {
    expect(studentTUpperTail(1.699127, 29)).toBeCloseTo(0.05, 4);
    expect(studentTUpperTail(2.015048, 5)).toBeCloseTo(0.05, 4);
    expect(studentTUpperTail(0, 10)).toBeCloseTo(0.5, 10);
    expect(studentTUpperTail(-1.699127, 29)).toBeCloseTo(0.95, 4);
    // I_x(1, 1) = x
    expect(regularizedBeta(0.3, 1, 1)).toBeCloseTo(0.3, 10);
  });

  it('summarizes paired differences', () => {
    const e = evidenceFromPairedDeltas({ strategy: 'parallel', taskClass: ' Math ', deltas: [0.1, 0.3], source: 's', measuredAt: 'd' });
    expect(e).toMatchObject({ taskClass: 'math', pairs: 2, meanRewardDelta: 0.2, synthetic: false });
    expect(e.sdRewardDelta).toBeCloseTo(Math.sqrt(0.02), 10);
  });
});

describe('evidence gate', () => {
  const positive = [entry()];

  it('is off by default and never looks at evidence', () => {
    const mode: EvidenceGateMode = evidenceGateMode();
    expect(mode).toBe('off');
    const options: EvidenceGateOptions = { evidence: [] };
    const decision: EvidenceGateDecision = evaluateEvidenceGate('consensus', 'qa', options);
    expect(decision).toMatchObject({ applies: false, allowed: true });
  });

  it('enforce refuses a collective without positive evidence and leaves single alone', () => {
    process.env.STRATEGY_EVIDENCE_GATE = 'enforce';
    expect(evaluateEvidenceGate('consensus', 'qa', { evidence: [] })).toMatchObject({ applies: true, allowed: false });
    expect(evaluateEvidenceGate('consensus', 'qa', { evidence: [entry({ synthetic: true })] }).allowed).toBe(false);
    expect(evaluateEvidenceGate('consensus', 'qa', { evidence: positive })).toMatchObject({ applies: true, allowed: true });
    // the evidence is per task class
    expect(evaluateEvidenceGate('consensus', 'creative', { evidence: positive }).allowed).toBe(false);
    for (const name of ['single', 'contextual', 'reinforcement', 'adaptive']) {
      expect(evaluateEvidenceGate(name, 'qa', { evidence: [] }), name).toMatchObject({ applies: false, allowed: true });
    }
  });

  it('shadow decides but does not act', () => {
    process.env.STRATEGY_EVIDENCE_GATE = 'shadow';
    const decision = evaluateEvidenceGate('parallel', 'qa', { evidence: [] });
    expect(decision).toMatchObject({ applies: true, allowed: true });
    expect(decision.estimate?.verdict).toBe('single');
  });

  it('loads a valid file, drops synthetic rows, and rejects an invalid file whole', () => {
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify({ version: '1', entries: [entry(), entry({ strategy: 'parallel', synthetic: true })] }));
    process.env.STRATEGY_EVIDENCE_FILE = good;
    expect(loadEvidenceEntries().map((e) => e.strategy)).toEqual(['consensus']);

    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ version: '1', entries: [{ ...entry(), pairs: -1 }] }));
    process.env.STRATEGY_EVIDENCE_FILE = bad;
    resetEvidenceCache();
    expect(loadEvidenceEntries()).toEqual([]);
    process.env.STRATEGY_EVIDENCE_FILE = join(dir, 'missing.json');
    resetEvidenceCache();
    expect(loadEvidenceEntries()).toEqual([]);
  });

  it('is applied by evaluateAdmission, the choke point of every automatic path', () => {
    const good = join(dir, 'admission.json');
    writeFileSync(good, JSON.stringify({ version: '1', entries: [entry()] }));
    process.env.STRATEGY_EVIDENCE_FILE = good;
    // positive case first: with the gate off the table admits both
    expect(evaluateAdmission('consensus', { taskType: 'creative' }).allowed).toBe(true);
    expect(evaluateAdmission('parallel', { taskType: 'qa' }).allowed).toBe(true);
    process.env.STRATEGY_EVIDENCE_GATE = 'enforce';
    expect(evaluateAdmission('consensus', { taskType: 'qa' }).allowed).toBe(true);
    const refused = evaluateAdmission('consensus', { taskType: 'creative' });
    expect(refused.allowed).toBe(false);
    expect(refused.reason).toMatch(/^evidence gate:/);
    expect(evaluateAdmission('parallel', { taskType: 'qa' }).allowed).toBe(false);
    expect(evaluateAdmission('single', { taskType: 'qa' }).allowed).toBe(true);
    // the table still refuses first: debate is explicit whatever the evidence says
    expect(evaluateAdmission('debate', { taskType: 'qa' }).reason).not.toMatch(/^evidence gate:/);
  });

  it('the Pareto frontier is consulted unless ablated or switched off', () => {
    expect(isParetoFrontierSkipped(undefined)).toBe(false);
    expect(isParetoFrontierSkipped(true)).toBe(true);
    process.env.STRATEGY_PARETO_FRONTIER = 'off';
    expect(isParetoFrontierSkipped(false)).toBe(true);
  });
});

describe('replay of 1,000 synthetic cassettes', () => {
  it('routes fewer than 5% of collective requests to a negative expected gain, against the table alone', () => {
    const config: ReplayConfig = DEFAULT_REPLAY_CONFIG;
    const report: ReplayReport = runEvidenceReplay(config);
    const gated: RouterReport = report.gated;
    expect(gated.routedToCollective).toBeLessThan(report.table.routedToCollective);
    expect(report.synthetic).toBe(true);
    expect(report.config.requests).toBe(1000);
    expect(report.table.routedToCollective).toBeGreaterThan(0);
    expect(report.gated.routedToCollective).toBeGreaterThan(0);
    expect(report.gated.negativeShare).toBeLessThan(0.05);
    // the table alone routes mostly to collectives that do not pay in this mixture
    expect(report.table.negativeShare).toBeGreaterThan(0.5);
    expect(report.gated.realizedGainPerRequest).toBeGreaterThan(report.table.realizedGainPerRequest);
  });

  it('holds across seeds (the bound is not one lucky draw)', () => {
    const shares = Array.from({ length: 20 }, (_, i) => runEvidenceReplay({ ...DEFAULT_REPLAY_CONFIG, seed: 1000 + i }).gated.negativeShare);
    expect(Math.max(...shares)).toBeLessThan(0.05);
  });
});
