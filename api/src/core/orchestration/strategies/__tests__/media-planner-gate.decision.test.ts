// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * F2 (2026-10-19) — the gate's `decision` field: the route/direct/ambiguous
 * matrix, the deterministic ambiguity signal, and the flag-off choke point.
 * The pre-F2 `route` boolean semantics are asserted alongside so the two
 * contracts can never drift apart.
 */
import { describe, it, expect } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import {
  detectTriageAmbiguitySignal,
  evaluateMediaPlannerGate,
  resolveMediaPlanRouting,
} from '../media-planner-gate';

function makeModel(): Model {
  return {
    id: 'm1',
    providerId: 'p1',
    provider: 'p1',
    name: 'm1',
    displayName: 'm1',
    contextWindow: 128000,
    maxOutputTokens: 4096,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities: ['chat'],
    performance: { latencyMs: 1000, throughput: 100, quality: 0.9, reliability: 0.95 },
    status: 'active',
    balanceStatus: 'has-credits',
  };
}

function makeRequest(text: string): ChatRequest {
  return { model: 'auto', messages: [{ role: 'user', content: text }] };
}

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-test',
    models: [makeModel()],
    taskType: 'creative',
    contextSize: 1000,
    ...overrides,
  };
}

function triageWithStages(stages: unknown[]): Partial<OrchestrationContext> {
  return {
    triage: {
      executionPlan: { stages },
    } as OrchestrationContext['triage'],
  };
}

describe('evaluateMediaPlannerGate decision matrix', () => {
  it('plain text → direct (route false)', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Write me a short poem'), makeContext());
    expect(result.decision).toBe('direct');
    expect(result.route).toBe(false);
  });

  it('multiple media capabilities → route', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Create a video with a soundtrack for my product launch'),
      makeContext()
    );
    expect(result.decision).toBe('route');
    expect(result.route).toBe(true);
  });

  it('single capability + numeric constraint → route', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate a 30 seconds video of a sunrise'),
      makeContext()
    );
    expect(result.decision).toBe('route');
    expect(result.route).toBe(true);
  });

  it('single capability, no constraint → direct', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Generate an image of a cat'), makeContext());
    expect(result.decision).toBe('direct');
    expect(result.route).toBe(false);
  });

  it('single capability + triage stage naming a HIDDEN media capability → ambiguous', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate an image of a cat'),
      makeContext(
        triageWithStages([
          { requiredCapabilities: ['image_generation', 'music_generation'], generationPrompt: 'a cat' },
        ])
      )
    );
    expect(result.decision).toBe('ambiguous');
    expect(result.route).toBe(false);
    expect(result.reason).toContain('music_generation');
  });

  it('single capability + triage-extracted attributes the regex missed → ambiguous', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate an image of a cat'),
      makeContext(
        triageWithStages([
          {
            requiredCapabilities: ['image_generation'],
            generationPrompt: 'a cat',
            resolution: '4K',
            aspectRatio: '16:9',
          },
        ])
      )
    );
    expect(result.decision).toBe('ambiguous');
  });

  it('single capability + triage attributes WITHOUT hidden caps and WITHOUT generationPrompt → direct (no false ambiguity)', () => {
    // audioRequested on a stage is only an ambiguity signal when the scan
    // found no numeric constraint AND the stage carries a generationPrompt —
    // a stage that merely repeats the detected capability adds nothing.
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate an image of a cat'),
      makeContext(triageWithStages([{ requiredCapabilities: ['image_generation'] }]))
    );
    expect(result.decision).toBe('direct');
  });

  it('file_generation named ONLY by triage is an ambiguity signal (universal planner)', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate an image of a cat'),
      makeContext(triageWithStages([{ requiredCapabilities: ['file_generation'] }]))
    );
    expect(result.decision).toBe('ambiguous');
  });
});

describe('resolveMediaPlanRouting flag-off choke point', () => {
  it('flag off → decision direct, route false, empty detection — even for an obvious planner request', () => {
    const result = resolveMediaPlanRouting(
      makeRequest('Create a video with soundtrack, 30 seconds, 4K'),
      makeContext(),
      false
    );
    expect(result).toMatchObject({
      route: false,
      decision: 'direct',
      detectedCapabilities: [],
      detectedConstraints: {},
    });
  });

  it('flag on delegates to the heuristic gate', () => {
    const result = resolveMediaPlanRouting(
      makeRequest('Create a video with a soundtrack'),
      makeContext(),
      true
    );
    expect(result.decision).toBe('route');
  });
});

describe('detectTriageAmbiguitySignal', () => {
  it('undefined when triage has no plan', () => {
    expect(detectTriageAmbiguitySignal(new Set(['image_generation']), undefined, false)).toBeUndefined();
  });

  it('undefined when stages carry only already-detected caps', () => {
    expect(
      detectTriageAmbiguitySignal(new Set(['image_generation']), triageWithStages([{ requiredCapabilities: ['image_generation'] }]) as never, false)
    ).toBeUndefined();
  });
});
