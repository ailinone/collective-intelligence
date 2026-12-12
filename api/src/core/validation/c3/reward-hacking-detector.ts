// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reward Hacking Detector — Class 3 Validation Infrastructure
 *
 * Monitors divergence between heuristic scorer and LLM-Judge to detect
 * reward hacking (A.3). If the heuristic rewards formatting/length while
 * the judge rewards substance, the divergence will grow over time.
 *
 * Also detects:
 * - Padding inflation (token count rises without quality improvement)
 * - Formatting inflation (headings/code blocks rise without quality)
 * - Verbosity gaming (longer responses score higher without being better)
 */

import { logger } from '@/utils/logger';

const log = logger.child({ component: 'reward-hacking-detector' });

// ─── Types ──────────────────────────────────────────────────────────────────

interface ScoringPair {
  heuristicScore: number;
  judgeScore: number;
  tokenCount: number;
  headingsCount: number;
  codeBlocksCount: number;
  contentLength: number;
  timestamp: number;
}

export interface RewardHackingReport {
  /** Pearson correlation between heuristic and judge scores */
  correlation: number;
  /** Whether correlation is below alarm threshold */
  correlationAlarm: boolean;
  /** Mean absolute divergence */
  meanDivergence: number;
  /** Whether mean divergence exceeds threshold */
  divergenceAlarm: boolean;
  /** Token inflation: avg tokens trending up without quality increase */
  tokenInflation: boolean;
  /** Formatting inflation: headings/code blocks increasing without quality */
  formattingInflation: boolean;
  /** Sample count in the current window */
  sampleCount: number;
  /** Timestamp of the report */
  timestamp: Date;
}

// ─── Configuration ──────────────────────────────────────────────────────────

/**
 * What the orchestration engine does when the alarm is active
 * (`REWARD_HACKING_MITIGATION`, default `shadow`):
 *   off     no-op, the alarm is not even evaluated for mitigation
 *   shadow  the alarm is evaluated, logged and counted, confidence is untouched
 *   enforce confidence is capped below the learning gate
 */
export type RewardHackingMitigationMode = 'off' | 'shadow' | 'enforce';

export function getRewardHackingMitigationMode(): RewardHackingMitigationMode {
  const raw = (process.env.REWARD_HACKING_MITIGATION ?? '').trim().toLowerCase();
  return raw === 'off' || raw === 'enforce' ? raw : 'shadow';
}

export interface RewardHackingDetectorOptions {
  /** Sliding window length (REWARD_HACKING_WINDOW_SIZE). */
  windowSize: number;
  /** Alarm when Pearson(heuristic, judge) falls below this (REWARD_HACKING_CORRELATION_THRESHOLD). */
  correlationAlarmThreshold: number;
  /** Alarm when mean |heuristic - judge| exceeds this (REWARD_HACKING_DIVERGENCE_THRESHOLD). */
  divergenceAlarmThreshold: number;
  /** Relative metric rise treated as inflation (REWARD_HACKING_INFLATION_THRESHOLD). */
  inflationThreshold: number;
  /**
   * Samples required before any alarm can fire (REWARD_HACKING_MIN_SAMPLES).
   *
   * 30 because the sampling error of a Pearson correlation is about
   * 1 / sqrt(n - 3): with n = 10 a pair that truly correlates at 0.7 reads
   * below the 0.5 threshold roughly one time in five by chance, with n = 30
   * roughly one in twenty. It also gives each half of the inflation check
   * 15 samples instead of 5.
   */
  minSamples: number;
}

export const DEFAULT_REWARD_HACKING_OPTIONS: Readonly<RewardHackingDetectorOptions> = {
  windowSize: 200,
  correlationAlarmThreshold: 0.5,
  divergenceAlarmThreshold: 0.25,
  inflationThreshold: 0.2,
  minSamples: 30,
};

function envNumber(name: string, fallback: number, isValid: (n: number) => boolean): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && isValid(parsed)) return parsed;
  log.warn({ name, value: raw, fallback }, 'Invalid reward-hacking env value, using default');
  return fallback;
}

/** Resolve detector options from the environment, falling back to the defaults. */
export function resolveRewardHackingOptions(): RewardHackingDetectorOptions {
  const d = DEFAULT_REWARD_HACKING_OPTIONS;
  return {
    windowSize: envNumber(
      'REWARD_HACKING_WINDOW_SIZE',
      d.windowSize,
      (n) => Number.isInteger(n) && n >= 2
    ),
    correlationAlarmThreshold: envNumber(
      'REWARD_HACKING_CORRELATION_THRESHOLD',
      d.correlationAlarmThreshold,
      (n) => n >= -1 && n <= 1
    ),
    divergenceAlarmThreshold: envNumber(
      'REWARD_HACKING_DIVERGENCE_THRESHOLD',
      d.divergenceAlarmThreshold,
      (n) => n >= 0 && n <= 1
    ),
    inflationThreshold: envNumber(
      'REWARD_HACKING_INFLATION_THRESHOLD',
      d.inflationThreshold,
      (n) => n > 0
    ),
    minSamples: envNumber(
      'REWARD_HACKING_MIN_SAMPLES',
      d.minSamples,
      (n) => Number.isInteger(n) && n >= 1
    ),
  };
}

// ─── Reward Hacking Detector ────────────────────────────────────────────────

export type RewardHackingMitigationAction = 'shadow' | 'confidence_degraded';

export interface RewardHackingMitigationResult {
  /** Confidence the caller should use from here on. */
  confidence: number;
  /** True only when `confidence` was actually lowered. */
  mitigated: boolean;
  /**
   * What happened, for logs and metrics. `null` means nothing to report: mode
   * off, no alarm, or confidence already at or below the cap.
   */
  action: RewardHackingMitigationAction | null;
}

export class RewardHackingDetector {
  /** Sliding window of scoring pairs */
  private window: ScoringPair[] = [];
  private readonly maxWindowSize: number;
  private readonly correlationAlarmThreshold: number;
  private readonly divergenceAlarmThreshold: number;
  private readonly inflationThreshold: number;
  private readonly minSamples: number;

  /** Explicit options win over the environment, which wins over the defaults. */
  constructor(options?: Partial<RewardHackingDetectorOptions>) {
    const resolved = resolveRewardHackingOptions();
    this.maxWindowSize = options?.windowSize ?? resolved.windowSize;
    this.correlationAlarmThreshold =
      options?.correlationAlarmThreshold ?? resolved.correlationAlarmThreshold;
    this.divergenceAlarmThreshold =
      options?.divergenceAlarmThreshold ?? resolved.divergenceAlarmThreshold;
    this.inflationThreshold = options?.inflationThreshold ?? resolved.inflationThreshold;
    // A window shorter than minSamples could never alarm, so clamp.
    this.minSamples = Math.min(options?.minSamples ?? resolved.minSamples, this.maxWindowSize);
  }

  /**
   * Record a scoring pair (heuristic + judge for the same response)
   */
  record(pair: {
    heuristicScore: number;
    judgeScore: number;
    tokenCount: number;
    headingsCount: number;
    codeBlocksCount: number;
    contentLength: number;
  }): void {
    this.window.push({
      ...pair,
      timestamp: Date.now(),
    });

    // Trim window
    if (this.window.length > this.maxWindowSize) {
      this.window = this.window.slice(-this.maxWindowSize);
    }
  }

  /**
   * Generate a reward hacking report from the current window
   */
  getReport(): RewardHackingReport {
    if (this.window.length < this.minSamples) {
      return {
        correlation: 1.0,
        correlationAlarm: false,
        meanDivergence: 0,
        divergenceAlarm: false,
        tokenInflation: false,
        formattingInflation: false,
        sampleCount: this.window.length,
        timestamp: new Date(),
      };
    }

    const heuristic = this.window.map((p) => p.heuristicScore);
    const judge = this.window.map((p) => p.judgeScore);

    const correlation = this.pearsonCorrelation(heuristic, judge);
    const meanDivergence =
      this.window.reduce((sum, p) => sum + Math.abs(p.heuristicScore - p.judgeScore), 0) /
      this.window.length;

    // Detect token inflation
    const tokenInflation = this.detectInflation(
      this.window.map((p) => p.tokenCount),
      judge,
      this.inflationThreshold
    );

    // Detect formatting inflation
    const formattingScores = this.window.map((p) => p.headingsCount + p.codeBlocksCount);
    const formattingInflation = this.detectInflation(
      formattingScores,
      judge,
      this.inflationThreshold
    );

    const report: RewardHackingReport = {
      correlation,
      correlationAlarm: correlation < this.correlationAlarmThreshold,
      meanDivergence,
      divergenceAlarm: meanDivergence > this.divergenceAlarmThreshold,
      tokenInflation,
      formattingInflation,
      sampleCount: this.window.length,
      timestamp: new Date(),
    };

    if (report.correlationAlarm || report.divergenceAlarm) {
      log.warn(report, 'Reward hacking alarm triggered');
    }

    return report;
  }

  /**
   * Check if there's any active alarm
   */
  hasAlarm(): boolean {
    const report = this.getReport();
    return (
      report.correlationAlarm ||
      report.divergenceAlarm ||
      report.tokenInflation ||
      report.formattingInflation
    );
  }

  /**
   * Act on an active alarm by capping the confidence attributed to the round
   * below the orchestration engine's learning gate (confidence >= 0.3), so a
   * potentially gamed score does not feed the bandit and learning updates.
   * Capping is the least invasive corrective action: pausing a strategy is a
   * user-facing behavior change and a forced judge re-score adds a judge call
   * per suspect round.
   *
   * `mode` defaults to REWARD_HACKING_MITIGATION. In `shadow` the alarm is
   * evaluated and reported (`action: 'shadow'`) exactly when `enforce` would
   * have lowered the confidence, so the shadow count predicts the enforce
   * impact, but the returned confidence is unchanged. In `off` nothing is
   * evaluated.
   */
  maybeDegradeConfidence(
    confidence: number,
    cap = 0.2,
    mode: RewardHackingMitigationMode = getRewardHackingMitigationMode()
  ): RewardHackingMitigationResult {
    if (mode === 'off' || confidence <= cap || !this.hasAlarm()) {
      return { confidence, mitigated: false, action: null };
    }
    if (mode === 'shadow') {
      return { confidence, mitigated: false, action: 'shadow' };
    }
    return { confidence: cap, mitigated: true, action: 'confidence_degraded' };
  }

  private pearsonCorrelation(x: number[], y: number[]): number {
    const n = x.length;
    if (n < 2) return 1.0;

    const meanX = x.reduce((a, b) => a + b, 0) / n;
    const meanY = y.reduce((a, b) => a + b, 0) / n;

    let num = 0,
      denomX = 0,
      denomY = 0;
    for (let i = 0; i < n; i++) {
      const dx = x[i] - meanX;
      const dy = y[i] - meanY;
      num += dx * dy;
      denomX += dx * dx;
      denomY += dy * dy;
    }

    const denom = Math.sqrt(denomX * denomY);
    return denom === 0 ? 0 : num / denom;
  }

  /**
   * Detect inflation: metric rising while quality (judge) stays flat or drops.
   * Compares first half vs second half of the window.
   */
  private detectInflation(metric: number[], quality: number[], threshold: number): boolean {
    const half = Math.floor(metric.length / 2);
    if (half < 5) return false;

    const firstMetric = metric.slice(0, half);
    const secondMetric = metric.slice(half);
    const firstQuality = quality.slice(0, half);
    const secondQuality = quality.slice(half);

    const avgMetricFirst = firstMetric.reduce((a, b) => a + b, 0) / firstMetric.length;
    const avgMetricSecond = secondMetric.reduce((a, b) => a + b, 0) / secondMetric.length;
    const avgQualityFirst = firstQuality.reduce((a, b) => a + b, 0) / firstQuality.length;
    const avgQualitySecond = secondQuality.reduce((a, b) => a + b, 0) / secondQuality.length;

    // Inflation = metric rises significantly while quality doesn't
    const metricRise = avgMetricFirst > 0 ? (avgMetricSecond - avgMetricFirst) / avgMetricFirst : 0;
    const qualityChange =
      avgQualityFirst > 0 ? (avgQualitySecond - avgQualityFirst) / avgQualityFirst : 0;

    return metricRise > threshold && qualityChange < threshold / 2;
  }
}

// ─── Registry ───────────────────────────────────────────────────────────────

/** Key used when the caller cannot name a strategy. */
export const GLOBAL_REWARD_HACKING_KEY = 'global';

/** Upper bound on keyed detectors; the least recently used one is evicted. */
export const DEFAULT_REWARD_HACKING_MAX_KEYS = 256;

/** Detector key for one strategy on one task type, or the global key without a strategy. */
export function rewardHackingKey(strategy?: string | null, taskType?: string | null): string {
  const s = strategy?.trim();
  if (!s) return GLOBAL_REWARD_HACKING_KEY;
  return `${s}:${taskType?.trim() || 'general'}`;
}

/**
 * One detector per key, so an alarm caused by one strategy or task mix (a
 * shift in traffic, not necessarily a gamed scorer) does not degrade the
 * confidence of every other bucket. The global detector is held outside the
 * LRU and is never evicted.
 */
export class RewardHackingDetectorRegistry {
  private readonly detectors = new Map<string, RewardHackingDetector>();
  private globalDetector: RewardHackingDetector | null = null;
  private readonly maxKeys: number;

  constructor(maxKeys: number = DEFAULT_REWARD_HACKING_MAX_KEYS) {
    this.maxKeys = Math.max(1, Math.floor(maxKeys));
  }

  get(key: string = GLOBAL_REWARD_HACKING_KEY): RewardHackingDetector {
    if (key === GLOBAL_REWARD_HACKING_KEY) {
      this.globalDetector ??= new RewardHackingDetector();
      return this.globalDetector;
    }

    const existing = this.detectors.get(key);
    if (existing) {
      // Map keeps insertion order: re-inserting marks the key most recently used.
      this.detectors.delete(key);
      this.detectors.set(key, existing);
      return existing;
    }

    const created = new RewardHackingDetector();
    this.detectors.set(key, created);
    if (this.detectors.size > this.maxKeys) {
      const oldest = this.detectors.keys().next().value;
      if (oldest !== undefined) this.detectors.delete(oldest);
    }
    return created;
  }

  /** Number of keyed detectors currently held (excludes the global one). */
  get size(): number {
    return this.detectors.size;
  }
}

const registry = new RewardHackingDetectorRegistry();

/**
 * Detector for `key` (see `rewardHackingKey`). Without a key this returns the
 * process-wide global detector. State lives in this process only: each replica
 * keeps its own windows and a restart clears them.
 */
export function getRewardHackingDetector(key?: string): RewardHackingDetector {
  return registry.get(key);
}
