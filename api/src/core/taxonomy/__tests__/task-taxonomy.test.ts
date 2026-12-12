// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-12: the widened task taxonomy and the migration of the bandit keys.
 *
 * The first 17 task types must keep exactly the niche keys they had (no learned state is
 * orphaned), the new types get keys of their own, and a new type's niche with no evidence of its
 * own starts from the 'general' niche its traffic was recorded under, shrunk, never copied.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: { $queryRaw: vi.fn().mockResolvedValue([]) } }));
vi.mock('@/observability/ci-metrics', () => ({
  learningBanditsAlpha: { set: vi.fn() },
  learningBanditsBeta: { set: vi.fn() },
  banditRollbacksTotal: { inc: vi.fn() },
}));

import { TASK_TYPES, TASK_TYPE_LINEAGE } from '@/types';
import { normalizeSelectionTaskType } from '@/core/selection/selection-scoring';
import {
  LINEAGE_PRIOR_MAX_PSEUDO_COUNT,
  StrategyBandit,
  banditKey,
  lineageNiche,
} from '@/core/learning/strategy-bandit';
import { INTENT_STRATEGY_ROUTES, routeIntentToStrategy, isAutoSelectableStrategy } from '@/core/orchestration/strategy-auto-policy';
import {
  LABELED_EXAMPLES_PER_TYPE_TARGET,
  loadLabeledExamples,
  rejectReason,
  taxonomyCoverage,
} from '../labeled-task-examples';

/** The task types before R2-12, frozen here: their keys must not move. */
const LEGACY_TYPES = [
  'code-generation', 'code-review', 'debugging', 'refactoring', 'documentation', 'testing',
  'analysis', 'qa', 'general', 'caching', 'reasoning', 'decision-making', 'architecture',
  'creative', 'factual-qa', 'adversarial', 'document-understanding',
] as const;

const NEW_TYPES = [
  'cybersecurity', 'agentic-tool-use', 'translation', 'math',
  'realtime-voice', 'media-image', 'media-audio', 'media-video',
] as const;

describe('task taxonomy (R2-12)', () => {
  it('keeps the 17 legacy types first, in order, and adds the eight new ones', () => {
    expect(TASK_TYPES.slice(0, LEGACY_TYPES.length)).toEqual([...LEGACY_TYPES]);
    expect(TASK_TYPES.slice(LEGACY_TYPES.length)).toEqual([...NEW_TYPES]);
    expect(Object.keys(TASK_TYPE_LINEAGE).sort()).toEqual([...NEW_TYPES].sort());
  });

  it('every legacy type keeps its bandit key, in kebab and snake case', () => {
    for (const t of LEGACY_TYPES) {
      expect(banditKey(t, 'moderate', 'single')).toBe(`${t}|moderate|single`);
      expect(banditKey(t.replace(/-/g, '_'), 'medium', 'debate')).toBe(`${t}|moderate|debate`);
    }
  });

  it('new types and the labels other components emit get their own key, not general', () => {
    for (const t of NEW_TYPES) expect(normalizeSelectionTaskType(t)).toBe(t);
    const aliases: Record<string, string> = {
      security: 'cybersecurity',
      agentic: 'agentic-tool-use',
      agent_run: 'agentic-tool-use',
      tool_use: 'agentic-tool-use',
      mathematics: 'math',
      'image-generation': 'media-image',
      video_generation: 'media-video',
      text_to_speech: 'media-audio',
      realtime: 'realtime-voice',
    };
    for (const [label, canonical] of Object.entries(aliases)) {
      expect(normalizeSelectionTaskType(label), label).toBe(canonical);
    }
    // Free-form labels still cannot mint keys.
    expect(normalizeSelectionTaskType('something-else')).toBe('general');
    expect(normalizeSelectionTaskType(undefined)).toBe('general');
  });

  it('only new types have a lineage niche, and it is the general niche of the same cell', () => {
    expect(lineageNiche('math|complex|consensus')).toBe('general|complex|consensus');
    for (const t of LEGACY_TYPES) expect(lineageNiche(`${t}|moderate|single`)).toBeNull();
  });

  it('every new type has a route that is auto-selectable', () => {
    for (const t of NEW_TYPES) {
      expect(INTENT_STRATEGY_ROUTES[t], t).toBeDefined();
      const s = routeIntentToStrategy(t, 'high');
      expect(s && isAutoSelectableStrategy(s), `${t} -> ${s}`).toBe(true);
    }
  });
});

describe('bandit key migration (R2-12)', () => {
  const feed = (b: StrategyBandit, taskType: string, quality: number, n: number) => {
    for (let i = 0; i < n; i++) {
      b.update({ taskType, complexity: 'moderate', strategy: 'consensus', qualityScore: quality });
    }
  };

  it('a new type with no evidence starts from the general history, shrunk to the cap', () => {
    const b = new StrategyBandit({ timers: false });
    feed(b, 'general', 1, 40);
    feed(b, 'general', 0, 10);
    const generalMean = b.getPosteriorMean('general', 'moderate', 'consensus');
    const mathMean = b.getPosteriorMean('math', 'moderate', 'consensus');
    // Same direction as the history, pulled towards 0.5 by the shrinkage.
    expect(generalMean).toBeGreaterThan(0.75);
    expect(mathMean).toBeGreaterThan(0.6);
    expect(mathMean).toBeLessThan(generalMean);
    // Exactly LINEAGE_PRIOR_MAX_PSEUDO_COUNT pseudo-counts with the general success fraction.
    const observed = b.getObservationCount('general', 'moderate', 'consensus');
    expect(observed).toBeGreaterThan(LINEAGE_PRIOR_MAX_PSEUDO_COUNT);
    const successFraction = (generalMean * (observed + 2) - 1) / observed;
    const cap = LINEAGE_PRIOR_MAX_PSEUDO_COUNT;
    expect(mathMean).toBeCloseTo((1 + cap * successFraction) / (2 + cap), 2);
    // Nothing was moved: the new niche has no observation of its own, general keeps all of its.
    expect(b.getObservationCount('math', 'moderate', 'consensus')).toBe(0);
    expect(b.getObservationCount('general', 'moderate', 'consensus')).toBeGreaterThan(0);
  });

  it("the new type's own evidence overrides the inherited prior", () => {
    const b = new StrategyBandit({ timers: false });
    feed(b, 'general', 1, 50);
    feed(b, 'math', 0, 40);
    expect(b.getPosteriorMean('math', 'moderate', 'consensus')).toBeLessThan(0.35);
    expect(b.getPosteriorMean('general', 'moderate', 'consensus')).toBeGreaterThan(0.9);
  });

  it('a legacy type never inherits anything', () => {
    const b = new StrategyBandit({ timers: false });
    feed(b, 'general', 1, 50);
    expect(b.getPosteriorMean('reasoning', 'moderate', 'consensus')).toBeCloseTo(0.5, 10);
  });
});

describe('labelled examples per type (R2-12)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'taxonomy-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const ok = (id: string, taskType: string) => ({
    id,
    task_type: taskType,
    text: 'Translate this sentence into French.',
    label_source: 'human',
    annotator: 'ann-07',
    labeled_at: '2026-11-28',
  });

  it('rejects anything that is not a human label of a canonical type', () => {
    const seen = new Set(['dup']);
    expect(rejectReason(ok('a', 'translation'), seen)).toBeNull();
    expect(rejectReason({ ...ok('b', 'translation'), label_source: 'model' }, seen)).toMatch(/human/);
    expect(rejectReason(ok('c', 'translate'), seen)).toMatch(/canonical/);
    expect(rejectReason(ok('dup', 'math'), seen)).toMatch(/duplicate/);
    expect(rejectReason({ ...ok('d', 'math'), annotator: 'person@example.org' }, seen)).toMatch(/opaque/);
    expect(rejectReason({ ...ok('e', 'math'), labeled_at: 'yesterday' }, seen)).toMatch(/date/);
  });

  it('loads JSONL, reports rejected lines and the distance to the target per new type', () => {
    const lines = [
      JSON.stringify(ok('t1', 'translation')),
      JSON.stringify(ok('t2', 'translation')),
      JSON.stringify(ok('m1', 'math')),
      JSON.stringify({ ...ok('m2', 'math'), label_source: 'model' }),
      'not json',
    ];
    writeFileSync(path.join(dir, 'batch-1.jsonl'), `${lines.join('\n')}\n`);
    const { examples, errors } = loadLabeledExamples(dir);
    expect(examples.map((e) => e.id)).toEqual(['t1', 't2', 'm1']);
    expect(errors).toEqual([
      'batch-1.jsonl:4: label_source must be "human"',
      'batch-1.jsonl:5: not JSON',
    ]);
    const coverage = taxonomyCoverage(examples);
    expect(coverage.slice(0, NEW_TYPES.length).map((r) => r.taskType)).toEqual([...NEW_TYPES]);
    const translation = coverage.find((r) => r.taskType === 'translation')!;
    expect(translation).toMatchObject({ added: true, labeled: 2, missing: LABELED_EXAMPLES_PER_TYPE_TARGET - 2 });
  });

  it('a missing directory loads nothing: every new type is short of the target', () => {
    const { examples } = loadLabeledExamples(path.join(dir, 'absent'));
    expect(taxonomyCoverage(examples).filter((r) => r.added && r.missing === 200)).toHaveLength(NEW_TYPES.length);
  });
});
