// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Composite reward of strategy learning (R2-08).
 *
 *   reward = quality - lambda * cost_term - mu * latency_term,  clamped to [0, 1]
 *   cost_term    = min(1, cost_usd / cost_scale_usd)
 *   latency_term = min(1, latency_ms / latency_scale_ms)
 *
 * per niche: `byTaskType` overrides the default coefficients for one task
 * type. `quality` is the MEASURED quality the learning gate admitted
 * (quality-signal.ts): judge, verifier, execution result or human feedback.
 * The reward is what the strategy bandit learns from; the archive, triage and
 * the auto-learning insight keep the quality, because they already weigh cost
 * and latency themselves.
 *
 * The coefficients are a product decision, not a measurement. The defaults
 * below are conservative (cost and latency can take at most 0.15 and 0.05 off
 * a perfect answer) and are versioned; a calibration file
 * (LEARNING_REWARD_CALIBRATION_FILE, JSON, same shape, partial) replaces them
 * after review. LEARNING_REWARD_MODE=quality turns the penalties off.
 */

import { readFileSync } from 'node:fs';
import { z } from 'zod/v3';
import { logger } from '@/utils/logger';
import { normalizeSelectionTaskType } from '@/core/selection/selection-scoring';

const log = logger.child({ component: 'learning-reward' });

export const DEFAULT_REWARD_CALIBRATION_VERSION = 'reward-builtin-2026-11-28.1';

const coefficients = z
  .object({
    lambda: z.number().min(0).max(1),
    mu: z.number().min(0).max(1),
    costScaleUsd: z.number().positive(),
    latencyScaleMs: z.number().positive(),
  })
  .strict();

const calibrationSchema = z
  .object({
    version: z.string().min(1),
    default: coefficients,
    byTaskType: z.record(z.string(), coefficients.partial()).default({}),
  })
  .strict();

export type RewardCoefficients = z.infer<typeof coefficients>;
export type RewardCalibration = z.infer<typeof calibrationSchema>;

export const DEFAULT_REWARD_CALIBRATION: RewardCalibration = {
  version: DEFAULT_REWARD_CALIBRATION_VERSION,
  default: { lambda: 0.15, mu: 0.05, costScaleUsd: 0.05, latencyScaleMs: 30_000 },
  byTaskType: {},
};

let cached: RewardCalibration | undefined;

/** The calibration in force (file override, validated as a whole, or the defaults). */
export function getRewardCalibration(env: NodeJS.ProcessEnv = process.env): RewardCalibration {
  if (cached) return cached;
  const file = env.LEARNING_REWARD_CALIBRATION_FILE;
  cached = DEFAULT_REWARD_CALIBRATION;
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      cached = calibrationSchema.parse({
        ...DEFAULT_REWARD_CALIBRATION,
        ...raw,
        default: { ...DEFAULT_REWARD_CALIBRATION.default, ...(raw.default as object | undefined) },
      });
    } catch (err) {
      log.error({ file, error: String(err) }, 'Reward calibration rejected; the versioned defaults stay in force');
    }
  }
  return cached;
}

/** Tests only. */
export function resetRewardCalibrationCache(): void {
  cached = undefined;
}

export type RewardMode = 'composite' | 'quality';

export function rewardMode(env: NodeJS.ProcessEnv = process.env): RewardMode {
  return env.LEARNING_REWARD_MODE === 'quality' ? 'quality' : 'composite';
}

export interface CompositeReward {
  value: number;
  quality: number;
  costPenalty: number;
  latencyPenalty: number;
  coefficients: RewardCoefficients;
  mode: RewardMode;
  calibrationVersion: string;
}

function coefficientsFor(taskType: string | undefined, calibration: RewardCalibration): RewardCoefficients {
  const niche = taskType ? calibration.byTaskType[normalizeSelectionTaskType(taskType)] : undefined;
  return { ...calibration.default, ...(niche ?? {}) };
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** The composite reward of one measured outcome. */
export function compositeReward(args: {
  quality: number;
  costUsd: number | undefined;
  latencyMs: number | undefined;
  taskType?: string;
  env?: NodeJS.ProcessEnv;
}): CompositeReward {
  const calibration = getRewardCalibration(args.env);
  const mode = rewardMode(args.env);
  const c = coefficientsFor(args.taskType, calibration);
  const quality = clamp01(args.quality);
  const cost = Number.isFinite(args.costUsd) && (args.costUsd ?? 0) > 0 ? (args.costUsd as number) : 0;
  const latency = Number.isFinite(args.latencyMs) && (args.latencyMs ?? 0) > 0 ? (args.latencyMs as number) : 0;
  const costPenalty = mode === 'quality' ? 0 : c.lambda * Math.min(1, cost / c.costScaleUsd);
  const latencyPenalty = mode === 'quality' ? 0 : c.mu * Math.min(1, latency / c.latencyScaleMs);
  return {
    value: clamp01(quality - costPenalty - latencyPenalty),
    quality,
    costPenalty,
    latencyPenalty,
    coefficients: c,
    mode,
    calibrationVersion: calibration.version,
  };
}
