// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-02 calibration data capture (CFM v3, PoC 3).
 *
 * Captures raw (triage confidence, observed execution outcome) pairs so the
 * conformal abstention thresholds in decision/conformal.ts can eventually be
 * fitted on REAL data. The aggregated tables the triage learning system
 * maintains (learning_data, strategy_weights) drop the per-decision
 * confidence — exactly the score dimension the conformal gate conditions on —
 * so the raw pairs need their own store (triage_calibration_samples).
 *
 * DEFAULT OFF: enabled only by TRIAGE_CALIBRATION_CAPTURE='true'. When off,
 * capture is a no-op (a single env read) and nothing is written. This module
 * only COLLECTS data; the admission-gate wiring in the orchestration engine
 * remains deliberately deferred until thresholds are fitted on this data.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { calibrateThresholds, type ConformalThresholds } from './conformal';

export interface TriageCalibrationPair {
  /** Triage confidence score in [0, 1] — the conformal gate's score. */
  readonly confidence: number;
  /** Observed good outcome — the positive class the gate wants to admit. */
  readonly outcomeSuccess: boolean;
  /** Kept alongside the boolean label so label redefinitions need no backfill. */
  readonly outcomeQuality: number;
  readonly taskType: string;
  readonly complexity: string;
  readonly triageStrategy: string;
}

type FlushFn = (samples: readonly TriageCalibrationPair[]) => Promise<void>;

export function isCalibrationCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TRIAGE_CALIBRATION_CAPTURE || '').trim().toLowerCase() === 'true';
}

const DEFAULT_BUFFER_SIZE = 50;

const prismaFlush: FlushFn = async (samples) => {
  await prisma.triageCalibrationSample.createMany({
    data: samples.map((p) => ({
      confidence: p.confidence,
      outcomeSuccess: p.outcomeSuccess,
      outcomeQuality: p.outcomeQuality,
      taskType: p.taskType,
      complexity: p.complexity,
      triageStrategy: p.triageStrategy,
    })),
  });
};

function defaultBufferSize(): number {
  return Number(process.env.TRIAGE_CALIBRATION_CAPTURE_BUFFER_SIZE) || DEFAULT_BUFFER_SIZE;
}

interface CaptureState {
  bufferSize: number;
  buffer: TriageCalibrationPair[];
  flush: FlushFn;
}

const state: CaptureState = {
  bufferSize: defaultBufferSize(),
  buffer: [],
  flush: prismaFlush,
};

const log = logger.child({ component: 'triage-calibration-capture' });

/**
 * Buffer one (confidence, outcome) pair. No-op unless the capture flag is on;
 * flushes to the store when the buffer reaches its size cap. Flush failures
 * re-buffer (bounded) — capture must never break the request path.
 */
export function captureCalibrationPair(pair: TriageCalibrationPair): void {
  if (!isCalibrationCaptureEnabled()) return;
  state.buffer.push(pair);
  if (state.buffer.length >= state.bufferSize) {
    void flushCalibrationSamples();
  }
}

async function flushCalibrationSamples(): Promise<void> {
  if (state.buffer.length === 0) return;
  const samples = state.buffer;
  state.buffer = [];
  try {
    await state.flush(samples);
    log.debug({ count: samples.length }, 'Flushed triage calibration samples');
  } catch (error) {
    log.error({ error }, 'Failed to flush triage calibration samples');
    if (state.buffer.length < state.bufferSize * 2) {
      state.buffer.unshift(...samples);
    }
  }
}

/**
 * Compose captured pairs into the conformal library: scores are the raw
 * confidences, labels the observed outcomes. Pure.
 */
export function fitThresholdsFromPairs(
  pairs: readonly TriageCalibrationPair[],
  alpha: number,
  bucketCount = 5
): ConformalThresholds {
  return calibrateThresholds(
    pairs.map((p) => p.confidence),
    pairs.map((p) => p.outcomeSuccess),
    alpha,
    bucketCount
  );
}

/**
 * Load all captured pairs (oldest first) for offline threshold fitting.
 * Client is injectable for tests.
 */
export async function loadCalibrationPairs(
  client: Pick<typeof prisma, 'triageCalibrationSample'> = prisma
): Promise<TriageCalibrationPair[]> {
  const rows = await client.triageCalibrationSample.findMany({
    orderBy: { capturedAt: 'asc' },
  });
  return rows.map((row) => ({
    confidence: row.confidence,
    outcomeSuccess: row.outcomeSuccess,
    outcomeQuality: row.outcomeQuality,
    taskType: row.taskType,
    complexity: row.complexity,
    triageStrategy: row.triageStrategy,
  }));
}

// Test seams (same pattern as the PoC 1 sandbox probe): inject a sink and
// buffer size so gating/flush paths are exercised without a database.
// Always resetCalibrationCaptureForTests() afterwards.
export function configureCalibrationCaptureForTests(config: {
  bufferSize?: number;
  flush?: FlushFn;
}): void {
  if (config.bufferSize !== undefined) state.bufferSize = config.bufferSize;
  if (config.flush !== undefined) state.flush = config.flush;
}

export function resetCalibrationCaptureForTests(): void {
  state.bufferSize = defaultBufferSize();
  state.buffer = [];
  state.flush = prismaFlush;
}
