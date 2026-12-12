// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it, afterEach, vi } from 'vitest';
import {
  captureCalibrationPair,
  configureCalibrationCaptureForTests,
  fitThresholdsFromPairs,
  isCalibrationCaptureEnabled,
  loadCalibrationPairs,
  resetCalibrationCaptureForTests,
  type TriageCalibrationPair,
} from '../triage-calibration-capture';
import { calibrateThresholds } from '../conformal';
import { triageLearningSystem } from '../../orchestration/triage-learning-system';

const pair = (overrides: Partial<TriageCalibrationPair> = {}): TriageCalibrationPair => ({
  confidence: 0.7,
  outcomeSuccess: true,
  outcomeQuality: 0.8,
  taskType: 'general',
  complexity: 'medium',
  triageStrategy: 'balanced',
  ...overrides,
});

const minimalOutcome = {
  triageStrategy: 'balanced' as const,
  triageModelId: 'm-1',
  triageModelName: 'model-1',
  taskType: 'general',
  complexity: 'medium' as const,
  contextSize: 100,
  promptCharacteristics: { messageCount: 1, hasTools: false },
  intent: 'code',
  confidence: 0.85,
  executionStrategy: 'single-model',
  executionSuccess: true,
  executionQuality: 0.9,
  executionCost: 0.001,
  executionLatency: 500,
};

function enableCapture(): void {
  process.env.TRIAGE_CALIBRATION_CAPTURE = 'true';
}

afterEach(() => {
  delete process.env.TRIAGE_CALIBRATION_CAPTURE;
  resetCalibrationCaptureForTests();
});

describe('isCalibrationCaptureEnabled', () => {
  it('is off by default (fail-closed opt-in flag)', () => {
    expect(isCalibrationCaptureEnabled({})).toBe(false);
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: '' })).toBe(false);
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: ' ' })).toBe(false);
  });

  it('only the exact value true enables, case-insensitively', () => {
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: 'true' })).toBe(true);
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: 'TRUE' })).toBe(true);
  });

  it('near-miss values do not enable', () => {
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: '1' })).toBe(false);
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: 'yes' })).toBe(false);
    expect(isCalibrationCaptureEnabled({ TRIAGE_CALIBRATION_CAPTURE: 'false' })).toBe(false);
  });
});

describe('captureCalibrationPair', () => {
  it('is a no-op when the flag is off: sink never called even past buffer size', async () => {
    const flushed: TriageCalibrationPair[][] = [];
    configureCalibrationCaptureForTests({
      bufferSize: 2,
      flush: async (samples) => {
        flushed.push([...samples]);
      },
    });
    captureCalibrationPair(pair({ confidence: 0.2 }));
    captureCalibrationPair(pair({ confidence: 0.3 }));
    captureCalibrationPair(pair({ confidence: 0.4 }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(flushed).toEqual([]);
  });

  it('buffers pairs and flushes at the configured size when enabled', async () => {
    enableCapture();
    const flushed: TriageCalibrationPair[][] = [];
    configureCalibrationCaptureForTests({
      bufferSize: 2,
      flush: async (samples) => {
        flushed.push([...samples]);
      },
    });
    captureCalibrationPair(pair({ confidence: 0.2 }));
    expect(flushed).toEqual([]);
    captureCalibrationPair(pair({ confidence: 0.9, outcomeSuccess: false }));
    await vi.waitFor(() => expect(flushed).toHaveLength(1));
    expect(flushed[0]).toHaveLength(2);
    expect(flushed[0].map((p) => p.confidence)).toEqual([0.2, 0.9]);
  });

  it('re-buffers on flush failure instead of losing samples, and retries later', async () => {
    enableCapture();
    let calls = 0;
    configureCalibrationCaptureForTests({
      bufferSize: 1,
      flush: async () => {
        calls += 1;
        if (calls === 1) throw new Error('db down');
      },
    });
    captureCalibrationPair(pair({ confidence: 0.4 }));
    await vi.waitFor(() => expect(calls).toBe(1));
    captureCalibrationPair(pair({ confidence: 0.6 }));
    await vi.waitFor(() => expect(calls).toBe(2));
  });
});

describe('fitThresholdsFromPairs', () => {
  it('composes exactly into calibrateThresholds over (confidence, outcomeSuccess)', () => {
    const pairs = [
      pair({ confidence: 0.05, outcomeSuccess: true }),
      pair({ confidence: 0.15, outcomeSuccess: true }),
      pair({ confidence: 0.25, outcomeSuccess: false }),
      pair({ confidence: 0.75, outcomeSuccess: true }),
      pair({ confidence: 0.95, outcomeSuccess: true }),
    ];
    expect(fitThresholdsFromPairs(pairs, 0.1, 5)).toEqual(
      calibrateThresholds(
        pairs.map((p) => p.confidence),
        pairs.map((p) => p.outcomeSuccess),
        0.1,
        5
      )
    );
  });

  it('empty capture set yields the conservative always-abstain calibration', () => {
    const result = fitThresholdsFromPairs([], 0.1, 5);
    expect(result.sampleSize).toBe(0);
    expect(result.thresholds.every((t) => t === Number.POSITIVE_INFINITY)).toBe(true);
  });
});

describe('loadCalibrationPairs', () => {
  it('maps stored rows back into pairs', async () => {
    const fakeClient = {
      triageCalibrationSample: {
        findMany: vi.fn().mockResolvedValue([
          {
            confidence: 0.55,
            outcomeSuccess: true,
            outcomeQuality: 0.7,
            taskType: 'code',
            complexity: 'high',
            triageStrategy: 'quality',
            capturedAt: new Date('2026-10-30T00:00:00Z'),
          },
        ]),
      },
    };
    const pairs = await loadCalibrationPairs(fakeClient as never);
    expect(fakeClient.triageCalibrationSample.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { capturedAt: 'asc' } })
    );
    expect(pairs).toEqual([
      {
        confidence: 0.55,
        outcomeSuccess: true,
        outcomeQuality: 0.7,
        taskType: 'code',
        complexity: 'high',
        triageStrategy: 'quality',
      },
    ]);
  });
});

describe('hook through TriageLearningSystem.recordOutcome', () => {
  it('captures the (confidence, outcome) pair when the flag is on', async () => {
    enableCapture();
    const flushed: TriageCalibrationPair[][] = [];
    configureCalibrationCaptureForTests({
      bufferSize: 1,
      flush: async (samples) => {
        flushed.push([...samples]);
      },
    });
    triageLearningSystem.recordOutcome(minimalOutcome);
    await vi.waitFor(() => expect(flushed).toHaveLength(1));
    expect(flushed[0][0]).toMatchObject({
      confidence: 0.85,
      outcomeSuccess: true,
      outcomeQuality: 0.9,
      taskType: 'general',
      complexity: 'medium',
      triageStrategy: 'balanced',
    });
  });

  it('captures nothing from recordOutcome when the flag is off', async () => {
    const flushed: TriageCalibrationPair[][] = [];
    configureCalibrationCaptureForTests({
      bufferSize: 1,
      flush: async (samples) => {
        flushed.push([...samples]);
      },
    });
    triageLearningSystem.recordOutcome(minimalOutcome);
    await new Promise((resolve) => setImmediate(resolve));
    expect(flushed).toEqual([]);
  });
});
