// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * RewardHackingDetector: mitigation modes, per-key isolation, env thresholds
 * and the minimum-sample guard.
 *
 * `maybeDegradeConfidence()` caps a round's confidence below the learning gate
 * (confidence >= 0.3) when the heuristic/judge alarm is active. It is wired
 * into orchestration-engine.ts behind REWARD_HACKING_MITIGATION
 * (off | shadow | enforce, default shadow), with one detector per
 * `${strategy}:${taskType}` key.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_REWARD_HACKING_OPTIONS,
  GLOBAL_REWARD_HACKING_KEY,
  RewardHackingDetector,
  RewardHackingDetectorRegistry,
  getRewardHackingDetector,
  getRewardHackingMitigationMode,
  resolveRewardHackingOptions,
  rewardHackingKey,
} from '../reward-hacking-detector';

const ENV_KEYS = [
  'REWARD_HACKING_MITIGATION',
  'REWARD_HACKING_WINDOW_SIZE',
  'REWARD_HACKING_CORRELATION_THRESHOLD',
  'REWARD_HACKING_DIVERGENCE_THRESHOLD',
  'REWARD_HACKING_INFLATION_THRESHOLD',
  'REWARD_HACKING_MIN_SAMPLES',
] as const;

// Heuristic and judge move in opposite directions: strongly negative
// correlation and a mean divergence of about 0.67, the signature the detector
// exists to catch.
const HACKED_HEURISTIC = [0.95, 0.2, 0.9, 0.25, 0.92, 0.18, 0.88, 0.3, 0.96, 0.15, 0.91, 0.22];
const HACKED_JUDGE = [0.3, 0.9, 0.25, 0.85, 0.2, 0.95, 0.35, 0.8, 0.15, 0.92, 0.28, 0.88];

function recordPair(
  detector: RewardHackingDetector,
  heuristicScore: number,
  judgeScore: number,
  tokenCount = 100
): void {
  detector.record({
    heuristicScore,
    judgeScore,
    tokenCount,
    headingsCount: 0,
    codeBlocksCount: 0,
    contentLength: 500,
  });
}

function recordHacked(detector: RewardHackingDetector, n: number): void {
  for (let i = 0; i < n; i++) {
    recordPair(detector, HACKED_HEURISTIC[i % 12], HACKED_JUDGE[i % 12]);
  }
}

function recordHealthy(detector: RewardHackingDetector, n: number): void {
  for (let i = 0; i < n; i++) {
    const score = 0.6 + (i % 5) * 0.05;
    recordPair(detector, score, score);
  }
}

describe('RewardHackingDetector', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  describe('maybeDegradeConfidence modes', () => {
    let detector: RewardHackingDetector;

    beforeEach(() => {
      detector = new RewardHackingDetector();
    });

    it('enforce, no alarm: confidence is left unchanged and nothing is reported', () => {
      recordHealthy(detector, 40);
      expect(detector.hasAlarm()).toBe(false);

      const result = detector.maybeDegradeConfidence(0.9, 0.2, 'enforce');
      expect(result).toEqual({ confidence: 0.9, mitigated: false, action: null });
    });

    it('enforce, alarm: caps confidence below the learning gate', () => {
      recordHacked(detector, 36);
      expect(detector.hasAlarm()).toBe(true);

      const result = detector.maybeDegradeConfidence(0.9, 0.2, 'enforce');
      expect(result.mitigated).toBe(true);
      expect(result.action).toBe('confidence_degraded');
      expect(result.confidence).toBe(0.2);
      expect(result.confidence).toBeLessThan(0.3);
    });

    it('shadow, alarm: reports the action but does not change the confidence', () => {
      recordHacked(detector, 36);

      const result = detector.maybeDegradeConfidence(0.9, 0.2, 'shadow');
      expect(result).toEqual({ confidence: 0.9, mitigated: false, action: 'shadow' });
    });

    it('shadow, no alarm: nothing is reported', () => {
      recordHealthy(detector, 40);

      const result = detector.maybeDegradeConfidence(0.9, 0.2, 'shadow');
      expect(result).toEqual({ confidence: 0.9, mitigated: false, action: null });
    });

    it('off: no-op even with an active alarm, and the alarm is not evaluated', () => {
      recordHacked(detector, 36);
      const hasAlarm = vi.spyOn(detector, 'hasAlarm');

      const result = detector.maybeDegradeConfidence(0.9, 0.2, 'off');
      expect(result).toEqual({ confidence: 0.9, mitigated: false, action: null });
      expect(hasAlarm).not.toHaveBeenCalled();
    });

    it('confidence already at or below the cap: no-op in shadow and enforce', () => {
      recordHacked(detector, 36);
      expect(detector.hasAlarm()).toBe(true);

      for (const mode of ['shadow', 'enforce'] as const) {
        const result = detector.maybeDegradeConfidence(0.1, 0.2, mode);
        expect(result).toEqual({ confidence: 0.1, mitigated: false, action: null });
      }
    });

    it('uses REWARD_HACKING_MITIGATION when no mode is passed', () => {
      recordHacked(detector, 36);

      // Unset: shadow.
      expect(detector.maybeDegradeConfidence(0.9)).toMatchObject({
        confidence: 0.9,
        action: 'shadow',
      });

      process.env.REWARD_HACKING_MITIGATION = 'enforce';
      expect(detector.maybeDegradeConfidence(0.9)).toMatchObject({
        confidence: 0.2,
        action: 'confidence_degraded',
      });

      process.env.REWARD_HACKING_MITIGATION = 'off';
      expect(detector.maybeDegradeConfidence(0.9)).toMatchObject({
        confidence: 0.9,
        action: null,
      });
    });
  });

  describe('getRewardHackingMitigationMode', () => {
    it('defaults to shadow, parses case-insensitively, and treats junk as shadow', () => {
      expect(getRewardHackingMitigationMode()).toBe('shadow');

      process.env.REWARD_HACKING_MITIGATION = ' ENFORCE ';
      expect(getRewardHackingMitigationMode()).toBe('enforce');

      process.env.REWARD_HACKING_MITIGATION = 'off';
      expect(getRewardHackingMitigationMode()).toBe('off');

      process.env.REWARD_HACKING_MITIGATION = 'true';
      expect(getRewardHackingMitigationMode()).toBe('shadow');
    });
  });

  describe('minimum samples', () => {
    it('does not alarm below the default of 30 samples and alarms at 30', () => {
      expect(DEFAULT_REWARD_HACKING_OPTIONS.minSamples).toBe(30);
      const detector = new RewardHackingDetector();

      recordHacked(detector, 29);
      expect(detector.getReport().sampleCount).toBe(29);
      expect(detector.hasAlarm()).toBe(false);
      expect(detector.maybeDegradeConfidence(0.9, 0.2, 'enforce').mitigated).toBe(false);

      recordHacked(detector, 1);
      expect(detector.hasAlarm()).toBe(true);
    });

    it('can be lowered through REWARD_HACKING_MIN_SAMPLES', () => {
      process.env.REWARD_HACKING_MIN_SAMPLES = '10';
      const detector = new RewardHackingDetector();

      recordHacked(detector, 12);
      expect(detector.hasAlarm()).toBe(true);
    });

    it('is clamped to the window size so the detector can still alarm', () => {
      const detector = new RewardHackingDetector({ windowSize: 20, minSamples: 500 });

      recordHacked(detector, 20);
      expect(detector.hasAlarm()).toBe(true);
    });
  });

  describe('env overrides', () => {
    it('defaults match the documented values', () => {
      expect(resolveRewardHackingOptions()).toEqual({
        windowSize: 200,
        correlationAlarmThreshold: 0.5,
        divergenceAlarmThreshold: 0.25,
        inflationThreshold: 0.2,
        minSamples: 30,
      });
    });

    it('REWARD_HACKING_WINDOW_SIZE bounds the sliding window', () => {
      process.env.REWARD_HACKING_WINDOW_SIZE = '40';
      const small = new RewardHackingDetector();
      recordHealthy(small, 100);
      expect(small.getReport().sampleCount).toBe(40);

      delete process.env.REWARD_HACKING_WINDOW_SIZE;
      const standard = new RewardHackingDetector();
      recordHealthy(standard, 100);
      expect(standard.getReport().sampleCount).toBe(100);
    });

    it('REWARD_HACKING_CORRELATION_THRESHOLD moves the correlation alarm', () => {
      const byDefault = new RewardHackingDetector();
      recordHacked(byDefault, 36);
      expect(byDefault.getReport().correlationAlarm).toBe(true);

      // Correlation is -0.99, so a threshold of -1 can never be crossed.
      process.env.REWARD_HACKING_CORRELATION_THRESHOLD = '-1';
      const relaxed = new RewardHackingDetector();
      recordHacked(relaxed, 36);
      expect(relaxed.getReport().correlationAlarm).toBe(false);
    });

    it('REWARD_HACKING_DIVERGENCE_THRESHOLD moves the divergence alarm', () => {
      // Heuristic runs a constant 0.3 above the judge: correlation stays 1,
      // only the divergence (0.3) can alarm.
      const fill = (d: RewardHackingDetector): void => {
        for (let i = 0; i < 40; i++) {
          const judge = 0.3 + (i % 10) * 0.04;
          recordPair(d, judge + 0.3, judge);
        }
      };

      const byDefault = new RewardHackingDetector();
      fill(byDefault);
      expect(byDefault.getReport().divergenceAlarm).toBe(true);

      process.env.REWARD_HACKING_DIVERGENCE_THRESHOLD = '0.4';
      const relaxed = new RewardHackingDetector();
      fill(relaxed);
      expect(relaxed.getReport().divergenceAlarm).toBe(false);
      expect(relaxed.hasAlarm()).toBe(false);
    });

    it('REWARD_HACKING_INFLATION_THRESHOLD moves the inflation alarm', () => {
      // Tokens double between the two halves of the window while the judge
      // score stays flat.
      const fill = (d: RewardHackingDetector): void => {
        for (let i = 0; i < 40; i++) recordPair(d, 0.7, 0.7, i < 20 ? 100 : 200);
      };

      const byDefault = new RewardHackingDetector();
      fill(byDefault);
      expect(byDefault.getReport().tokenInflation).toBe(true);

      process.env.REWARD_HACKING_INFLATION_THRESHOLD = '1.5';
      const relaxed = new RewardHackingDetector();
      fill(relaxed);
      expect(relaxed.getReport().tokenInflation).toBe(false);
    });

    it('ignores invalid values and explicit constructor options win over env', () => {
      process.env.REWARD_HACKING_WINDOW_SIZE = 'abc';
      process.env.REWARD_HACKING_CORRELATION_THRESHOLD = '7';
      process.env.REWARD_HACKING_DIVERGENCE_THRESHOLD = '-1';
      process.env.REWARD_HACKING_INFLATION_THRESHOLD = '0';
      process.env.REWARD_HACKING_MIN_SAMPLES = '2.5';
      expect(resolveRewardHackingOptions()).toEqual(DEFAULT_REWARD_HACKING_OPTIONS);

      process.env.REWARD_HACKING_CORRELATION_THRESHOLD = '-1';
      const detector = new RewardHackingDetector({ correlationAlarmThreshold: 0.5 });
      recordHacked(detector, 36);
      expect(detector.getReport().correlationAlarm).toBe(true);
    });
  });

  describe('registry', () => {
    it('isolates keys: an alarm in one bucket does not degrade another', () => {
      const registry = new RewardHackingDetectorRegistry();
      const hackedKey = rewardHackingKey('collective', 'code-generation');
      const healthyKey = rewardHackingKey('single', 'code-generation');

      recordHacked(registry.get(hackedKey), 36);
      recordHealthy(registry.get(healthyKey), 36);

      expect(registry.get(hackedKey).maybeDegradeConfidence(0.9, 0.2, 'enforce')).toMatchObject({
        mitigated: true,
        confidence: 0.2,
      });
      expect(registry.get(healthyKey).maybeDegradeConfidence(0.9, 0.2, 'enforce')).toEqual({
        confidence: 0.9,
        mitigated: false,
        action: null,
      });
      // A bucket that never recorded anything cannot alarm either, nor can the global one.
      expect(registry.get('collective:general').hasAlarm()).toBe(false);
      expect(registry.get().hasAlarm()).toBe(false);
    });

    it('returns the same detector for the same key and a distinct one per key', () => {
      const registry = new RewardHackingDetectorRegistry();
      expect(registry.get('a:b')).toBe(registry.get('a:b'));
      expect(registry.get('a:b')).not.toBe(registry.get('a:c'));
      expect(registry.get()).toBe(registry.get(GLOBAL_REWARD_HACKING_KEY));
      expect(registry.get()).not.toBe(registry.get('a:b'));
    });

    it('evicts the least recently used key beyond the size limit', () => {
      const registry = new RewardHackingDetectorRegistry(3);
      const a = registry.get('a:x');
      const b = registry.get('b:x');
      registry.get('c:x');

      registry.get('a:x'); // a is now most recently used, b the oldest
      registry.get('d:x');

      expect(registry.size).toBe(3);
      expect(registry.get('a:x')).toBe(a);
      expect(registry.get('b:x')).not.toBe(b);
    });

    it('never evicts the global detector and does not count it against the limit', () => {
      const registry = new RewardHackingDetectorRegistry(2);
      const global = registry.get();
      for (let i = 0; i < 10; i++) registry.get(`s${i}:x`);

      expect(registry.size).toBe(2);
      expect(registry.get()).toBe(global);
    });

    it('builds keys from strategy and task type, falling back to the global key', () => {
      expect(rewardHackingKey('collective', 'code-generation')).toBe('collective:code-generation');
      expect(rewardHackingKey('collective', undefined)).toBe('collective:general');
      expect(rewardHackingKey('collective', '  ')).toBe('collective:general');
      expect(rewardHackingKey(undefined, 'code-generation')).toBe(GLOBAL_REWARD_HACKING_KEY);
      expect(rewardHackingKey('  ', 'code-generation')).toBe(GLOBAL_REWARD_HACKING_KEY);
    });

    it('getRewardHackingDetector keeps the keyless singleton behavior', () => {
      const global = getRewardHackingDetector();
      expect(getRewardHackingDetector()).toBe(global);
      expect(getRewardHackingDetector('singleton-test:general')).not.toBe(global);
      expect(getRewardHackingDetector('singleton-test:general')).toBe(
        getRewardHackingDetector('singleton-test:general')
      );
    });
  });
});
