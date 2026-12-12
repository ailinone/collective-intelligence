// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Selection and learning calibration — versioned thresholds and weights.
 *
 * Every number that decides how a request is triaged, which model is picked
 * and how the strategy bandit learns lives here instead of inline in the code,
 * so that calibrating them against labelled traffic is a reviewed change to
 * one file (or to an override file), never a code change.
 *
 * Defaults are the values the code used before they moved here, except where
 * the old value was a defect (documented per field). An override file can be
 * supplied with SELECTION_CALIBRATION_FILE (JSON, partial, same shape as
 * `SelectionCalibration`). It is validated against the schema below; an
 * invalid or unreadable file is rejected as a whole and the versioned defaults
 * stay in force (the error is logged once), so a bad calibration push cannot
 * leave the selector half-configured.
 *
 * `version` identifies the calibration in force. It is logged at load and
 * should be bumped by whoever changes a value, so traces and experiment
 * reports can name the calibration they ran under.
 */

import { readFileSync } from 'node:fs';
import { z } from 'zod/v3';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'selection-calibration' });

export const DEFAULT_SELECTION_CALIBRATION_VERSION = 'builtin-2026-11-28.1';

const unit = z.number().min(0).max(1);
const positive = z.number().positive();
const nonNegative = z.number().min(0);

const triageCriteriaSchema = z
  .object({
    maxCost: positive,
    maxAverageCostPer1k: positive.optional(),
    qualityTarget: unit,
  })
  .strict();

export const selectionCalibrationSchema = z
  .object({
    version: z.string().min(1).max(128),
    selector: z
      .object({
        /**
         * Reference cost (USD per call) for the bounded cost-efficiency term
         * `ref / (ref + avgCost)`, which lies in (0, 1]. The old term was
         * `1 / avgCost`, unbounded, which saturated every scored model at 1.0.
         */
        costReferenceUsd: positive,
        /**
         * Scores up to `scoreKnee` are returned unchanged; above it they are
         * compressed smoothly towards 1 instead of being clamped, so two strong
         * candidates keep their order. The old hard clamp at 1 tied them.
         */
        scoreKnee: z.number().min(0.5).max(0.99),
        /**
         * calculateCostFit = 1 - (1 - costFitFloor) * (estimated / maxCost):
         * monotonic, the cheapest eligible model never scores lower. The old
         * function scored 50–90% budget use above cheaper models.
         */
        costFitFloor: unit,
        /** Partial overrides merged over config/model-selection-config defaults. */
        configOverrides: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    triage: z
      .object({
        explicitTaskTypeConfidence: unit,
        llmTimeoutMs: z.number().int().min(100).max(60_000),
        learnedOverride: z
          .object({
            minConfidence: unit,
            minSamples: z.number().int().min(1),
            /** confidence = min(1, sampleCount / confidenceSaturationSamples). */
            confidenceSaturationSamples: z.number().int().min(1),
          })
          .strict(),
        /**
         * Price ceiling ($/1k tokens, (input+output)/2) for the fallback triage
         * model. The fallback used to take the first active row, whatever it
         * cost. 0.002 is the highest ceiling any triage strategy already used.
         */
        fallbackMaxAverageCostPer1k: positive,
        strategyCriteria: z
          .object({
            speed: triageCriteriaSchema,
            cost: triageCriteriaSchema,
            quality: triageCriteriaSchema,
            adaptiveSimple: triageCriteriaSchema,
            adaptiveComplex: triageCriteriaSchema,
            balanced: triageCriteriaSchema,
          })
          .strict(),
      })
      .strict(),
    bandit: z
      .object({
        successThreshold: unit,
        failureThreshold: unit,
        minObservationsForOverride: z.number().int().min(1),
        /** Pseudo-observations a theoretical prior contributes. */
        theoreticalPriorStrength: nonNegative,
        /**
         * Cap on the pseudo-observations a strategy_weights row may contribute
         * as a prior. The old seed used the raw lifetime sample_count, so a
         * prior of thousands of pseudo-counts drowned every online update.
         */
        dbPriorMaxStrength: nonNegative,
        /** How often a replica re-reads the shared counters (ms). */
        refreshIntervalMs: z.number().int().min(1_000).max(600_000),
      })
      .strict()
      .refine((b) => b.failureThreshold < b.successThreshold, {
        message: 'bandit.failureThreshold must be below bandit.successThreshold',
      }),
    learningAdmission: z
      .object({
        /** Per organization, per niche and window: updates beyond this are dropped. */
        maxUpdatesPerOrgPerNiche: z.number().int().min(1),
        windowMs: z.number().int().min(60_000),
        /** Weight of an update from an organization with no explicit trust entry. */
        defaultOrgWeight: unit,
        /** Weight of an update that carries no organization at all. */
        anonymousWeight: unit,
        outlier: z
          .object({
            /** Organization updates seen in a niche before its mean is compared. */
            minOrgSamples: z.number().int().min(1),
            /** Global observations in the niche before the comparison is meaningful. */
            minGlobalSamples: z.number().int().min(1),
            /** |org mean − niche mean| above this marks the organization an outlier. */
            maxDeviation: unit,
            /** Weight applied to updates of an outlier organization. */
            outlierWeight: unit,
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export type SelectionCalibration = z.infer<typeof selectionCalibrationSchema>;

export const DEFAULT_SELECTION_CALIBRATION: SelectionCalibration = Object.freeze({
  version: DEFAULT_SELECTION_CALIBRATION_VERSION,
  selector: {
    costReferenceUsd: 0.01,
    scoreKnee: 0.9,
    costFitFloor: 0.5,
  },
  triage: {
    explicitTaskTypeConfidence: 0.95,
    llmTimeoutMs: 4000,
    learnedOverride: { minConfidence: 0.6, minSamples: 10, confidenceSaturationSamples: 100 },
    fallbackMaxAverageCostPer1k: 0.002,
    strategyCriteria: {
      speed: { maxCost: 0.002, maxAverageCostPer1k: 0.001, qualityTarget: 0.65 },
      cost: { maxCost: 0.0005, maxAverageCostPer1k: 0.0005, qualityTarget: 0.6 },
      quality: { maxCost: 0.003, qualityTarget: 0.85 },
      adaptiveSimple: { maxCost: 0.001, maxAverageCostPer1k: 0.0008, qualityTarget: 0.7 },
      adaptiveComplex: { maxCost: 0.002, maxAverageCostPer1k: 0.002, qualityTarget: 0.8 },
      balanced: { maxCost: 0.001, maxAverageCostPer1k: 0.001, qualityTarget: 0.75 },
    },
  },
  bandit: {
    successThreshold: 0.75,
    failureThreshold: 0.5,
    minObservationsForOverride: 5,
    theoreticalPriorStrength: 3,
    dbPriorMaxStrength: 10,
    refreshIntervalMs: 15_000,
  },
  learningAdmission: {
    maxUpdatesPerOrgPerNiche: 50,
    windowMs: 60 * 60 * 1000,
    defaultOrgWeight: 1,
    anonymousWeight: 1,
    outlier: { minOrgSamples: 20, minGlobalSamples: 50, maxDeviation: 0.35, outlierWeight: 0.25 },
  },
}) as SelectionCalibration;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Deep merge of plain objects; `undefined` in `patch` keeps the base value. */
export function deepMergePlain<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return (patch === undefined ? base : patch) as T;
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k) || v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMergePlain(out[k], v) : v;
  }
  return out as T;
}

export interface CalibrationLoadResult {
  calibration: SelectionCalibration;
  source: 'builtin' | 'file';
  error?: string;
}

/** Parse a partial override over the defaults. Pure; never throws. */
export function resolveSelectionCalibration(raw: unknown): CalibrationLoadResult {
  if (raw === undefined || raw === null) {
    return { calibration: DEFAULT_SELECTION_CALIBRATION, source: 'builtin' };
  }
  if (!isPlainObject(raw)) {
    return {
      calibration: DEFAULT_SELECTION_CALIBRATION,
      source: 'builtin',
      error: 'calibration override must be a JSON object',
    };
  }
  if (typeof raw.version !== 'string' || raw.version.length === 0) {
    return {
      calibration: DEFAULT_SELECTION_CALIBRATION,
      source: 'builtin',
      error: 'calibration override must name its own version',
    };
  }
  const merged = deepMergePlain(DEFAULT_SELECTION_CALIBRATION, raw);
  const parsed = selectionCalibrationSchema.safeParse(merged);
  if (!parsed.success) {
    return {
      calibration: DEFAULT_SELECTION_CALIBRATION,
      source: 'builtin',
      error: parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; '),
    };
  }
  return { calibration: parsed.data, source: 'file' };
}

let cached: CalibrationLoadResult | null = null;

function loadFromEnvironment(): CalibrationLoadResult {
  const file = process.env.SELECTION_CALIBRATION_FILE?.trim();
  if (!file) return { calibration: DEFAULT_SELECTION_CALIBRATION, source: 'builtin' };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return {
      calibration: DEFAULT_SELECTION_CALIBRATION,
      source: 'builtin',
      error: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return resolveSelectionCalibration(raw);
}

/** The calibration in force (loaded once per process). */
export function getSelectionCalibration(): SelectionCalibration {
  if (!cached) {
    cached = loadFromEnvironment();
    if (cached.error) {
      log.error(
        { error: cached.error, version: cached.calibration.version },
        'Selection calibration override rejected; using the versioned defaults'
      );
    } else {
      log.info(
        { version: cached.calibration.version, source: cached.source },
        'Selection calibration loaded'
      );
    }
  }
  return cached.calibration;
}

/** Test hook: drop the cached calibration so the next read reloads it. */
export function resetSelectionCalibrationForTests(): void {
  cached = null;
}
