// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-01 (decision honesty) — characterization tests for typed confidence.
 *
 * The Laya audit (2026-10) showed self-reported LLM confidence (ECE 0.0678)
 * and calibrated max(p) (ECE 0.0274) are quantities with very different
 * calibration error. These tests pin:
 *
 * 1. AGGREGATION: `aggregateTriageDecisions` keeps its EXISTING numeric
 *    behavior unchanged (mean + consensus boost, undefined-as-0 semantics)
 *    while now stamping a typed `confidenceScore` that names the aggregation
 *    (`mean_self_reported`) — so the uncalibrated-proxy nature is explicit.
 * 2. PRODUCERS: every triage path that sets `confidence` also sets a
 *    `confidenceScore` of the matching kind (self-reported vs heuristic).
 * 3. CONSUMERS: the numeric `confidence` field stays a plain number for all
 *    existing consumers (compat requirement — the field is NOT removed).
 */

import { describe, expect, it } from 'vitest';
import type { ChatRequest, OrchestrationContext, TriageDecision } from '@/types';
import type { ConfidenceScore } from '../confidence-schema';
import { TriagingService } from '../triage-service';

type AggregateTriageDecisions = (
  decisions: Array<{ model: { id: string; name: string }; decision: TriageDecision }>
) => TriageDecision;
type RunHeuristics = (request: ChatRequest, context: OrchestrationContext) => TriageDecision;

function makeService(): TriagingService {
  return new TriagingService({} as never, { temperature: 0.1, maxTokens: 2048 });
}

function aggregate(
  decisions: Array<{ model: { id: string; name: string }; decision: TriageDecision }>
): TriageDecision {
  const service = makeService();
  return (service as unknown as { aggregateTriageDecisions: AggregateTriageDecisions }).aggregateTriageDecisions(
    decisions
  );
}

function memberDecision(overrides: Partial<TriageDecision>): TriageDecision {
  return {
    intent: 'analysis',
    complexity: 'medium',
    confidence: 0.7,
    reason: 'member reason',
    ...overrides,
  };
}

const MODELS = [
  { model: { id: 'm1', name: 'Model One' }, decision: memberDecision({}) },
  { model: { id: 'm2', name: 'Model Two' }, decision: memberDecision({ confidence: 0.9 }) },
  { model: { id: 'm3', name: 'Model Three' }, decision: memberDecision({ confidence: 0.5 }) },
];

describe('aggregateTriageDecisions — LY-TR-01 typed confidence', () => {
  it('keeps the exact numeric aggregation behavior (characterization)', () => {
    const result = aggregate(MODELS);
    // (0.7 + 0.9 + 0.5) / 3 = 0.7, then the +0.1 consensus boost → 0.8.
    expect(result.confidence).toBe(0.8);
    // Majority vote / averaged fields behave exactly as before.
    expect(result.intent).toBe('analysis');
    expect(result.complexity).toBe('medium');
    expect(result.route).toBe('planned_execution');
    expect(result.reason).toContain('Consensus from 3 models');
  });

  it('preserves the undefined-confidence-counts-as-0 mean (characterization)', () => {
    const result = aggregate([
      { model: { id: 'm1', name: 'Model One' }, decision: memberDecision({ confidence: 0.9 }) },
      { model: { id: 'm2', name: 'Model Two' }, decision: memberDecision({ confidence: undefined }) },
    ]);
    // Mean divides by member count, not by defined-count: 0.9/2 = 0.45 → 0.55.
    expect(result.confidence).toBeCloseTo(0.55, 10);
  });

  it('stamps a typed confidenceScore naming the mean_self_reported aggregation', () => {
    const result = aggregate(MODELS);
    const score = result.confidenceScore as ConfidenceScore;
    expect(score).toBeDefined();
    expect(score.aggregation).toBe('mean_self_reported');
    expect(score.kind).toBe('self_reported_llm');
    expect(score.calibrationStatus).toBe('uncalibrated');
    // The typed value mirrors the numeric field — the two can never diverge.
    expect(score.value).toBe(result.confidence);
    expect(score.sourceHint).toBe('collective-triage:n=3');
  });

  it('stamps the typed score even when member kinds are mixed (mixed kinds stay numeric-compatible)', () => {
    // A heuristic member + self-reported members: today's aggregator averages
    // the numbers regardless of kind. The typed score makes that mixing
    // VISIBLE (mean_self_reported is the dominant kind by member count) —
    // it does not change the arithmetic.
    const result = aggregate([
      {
        model: { id: 'm1', name: 'Model One' },
        decision: memberDecision({
          confidence: 0.6,
          confidenceScore: {
            value: 0.6,
            kind: 'heuristic',
            calibrationStatus: 'uncalibrated',
            sourceHint: 'heuristic-triage',
          },
        }),
      },
      { model: { id: 'm2', name: 'Model Two' }, decision: memberDecision({ confidence: 0.8 }) },
    ]);
    // (0.6 + 0.8) / 2 + 0.1 = 0.8 — arithmetic unchanged by the typed fields.
    expect(result.confidence).toBeCloseTo(0.8, 10);
    expect(result.confidenceScore?.value).toBeCloseTo(0.8, 10);
    expect(result.confidenceScore?.aggregation).toBe('mean_self_reported');
  });

  it('caps the boosted consensus confidence at 0.99 (characterization)', () => {
    const result = aggregate([
      { model: { id: 'm1', name: 'Model One' }, decision: memberDecision({ confidence: 0.99 }) },
      { model: { id: 'm2', name: 'Model Two' }, decision: memberDecision({ confidence: 0.98 }) },
    ]);
    expect(result.confidence).toBe(0.99);
    expect(result.confidenceScore?.value).toBe(0.99);
  });
});

describe('triage confidence producers — LY-TR-01 kind correctness', () => {
  it('runHeuristics labels its rule-based confidence as heuristic', () => {
    const service = makeService();
    const decision = (
      service as unknown as { runHeuristics: RunHeuristics }
    ).runHeuristics({ messages: [{ role: 'user', content: 'hello there' }] }, {
      organizationId: 'org-test',
      requestId: 'req-test',
      models: [],
      taskType: 'general',
      contextSize: 0,
    });
    expect(decision.source).toBe('heuristic');
    expect(decision.confidence).toBe(0.3); // generic heuristic routing, unchanged
    expect(decision.confidenceScore).toEqual({
      value: 0.3,
      kind: 'heuristic',
      calibrationStatus: 'uncalibrated',
      sourceHint: 'heuristic-triage',
    });
  });

  it('numeric confidence remains a plain number (existing consumers keep working)', () => {
    const result = aggregate(MODELS);
    expect(typeof result.confidence).toBe('number');
    // Threshold-gate style consumer, e.g. orchestration-engine's
    // MIN_TRIAGE_CONFIDENCE gate: unchanged semantics.
    expect((result.confidence ?? 0) >= 0.4).toBe(true);
  });
});
