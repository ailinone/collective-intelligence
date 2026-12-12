// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-24 — versioned calibration: defaults equal the values the code used
 * before they moved (except the documented defect fixes), an override file
 * is validated as a whole, and the model-selection config picks it up.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SELECTION_CALIBRATION,
  getSelectionCalibration,
  resetSelectionCalibrationForTests,
  resolveSelectionCalibration,
  selectionCalibrationSchema,
} from '../selection-calibration';
import { createModelSelectionConfig } from '../model-selection-config';

afterEach(() => {
  delete process.env.SELECTION_CALIBRATION_FILE;
  resetSelectionCalibrationForTests();
});

describe('defaults', () => {
  it('validate against the schema', () => {
    expect(selectionCalibrationSchema.safeParse(DEFAULT_SELECTION_CALIBRATION).success).toBe(true);
  });

  it('keep the pre-existing triage and bandit numbers', () => {
    const c = DEFAULT_SELECTION_CALIBRATION;
    expect(c.triage.explicitTaskTypeConfidence).toBe(0.95);
    expect(c.triage.llmTimeoutMs).toBe(4000);
    expect(c.triage.learnedOverride).toEqual({
      minConfidence: 0.6,
      minSamples: 10,
      confidenceSaturationSamples: 100,
    });
    expect(c.triage.strategyCriteria.speed).toEqual({
      maxCost: 0.002,
      maxAverageCostPer1k: 0.001,
      qualityTarget: 0.65,
    });
    expect(c.triage.strategyCriteria.cost).toEqual({
      maxCost: 0.0005,
      maxAverageCostPer1k: 0.0005,
      qualityTarget: 0.6,
    });
    expect(c.triage.strategyCriteria.quality).toEqual({ maxCost: 0.003, qualityTarget: 0.85 });
    expect(c.triage.strategyCriteria.adaptiveSimple).toEqual({
      maxCost: 0.001,
      maxAverageCostPer1k: 0.0008,
      qualityTarget: 0.7,
    });
    expect(c.triage.strategyCriteria.adaptiveComplex).toEqual({
      maxCost: 0.002,
      maxAverageCostPer1k: 0.002,
      qualityTarget: 0.8,
    });
    expect(c.triage.strategyCriteria.balanced).toEqual({
      maxCost: 0.001,
      maxAverageCostPer1k: 0.001,
      qualityTarget: 0.75,
    });
    expect(c.bandit.successThreshold).toBe(0.75);
    expect(c.bandit.failureThreshold).toBe(0.5);
    expect(c.bandit.minObservationsForOverride).toBe(5);
    expect(c.bandit.theoreticalPriorStrength).toBe(3);
  });
});

describe('override file', () => {
  function withFile(content: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'calib-'));
    const file = join(dir, 'calibration.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  }

  it('merges a partial override and reports its own version', () => {
    const file = withFile({ version: 'exp-2026-12-01', bandit: { successThreshold: 0.8 } });
    process.env.SELECTION_CALIBRATION_FILE = file;
    const c = getSelectionCalibration();
    expect(c.version).toBe('exp-2026-12-01');
    expect(c.bandit.successThreshold).toBe(0.8);
    expect(c.bandit.failureThreshold).toBe(0.5);
    rmSync(file);
  });

  it('rejects an invalid override as a whole and keeps the defaults', () => {
    const r = resolveSelectionCalibration({
      version: 'bad',
      bandit: { successThreshold: 0.4 }, // below failureThreshold
      selector: { costReferenceUsd: 0.5 },
    });
    expect(r.source).toBe('builtin');
    expect(r.error).toContain('failureThreshold');
    expect(r.calibration).toBe(DEFAULT_SELECTION_CALIBRATION);
  });

  it('rejects unknown keys, a missing version and unreadable JSON', () => {
    expect(resolveSelectionCalibration({ version: 'x', bandit: { typo: 1 } }).error).toBeDefined();
    expect(resolveSelectionCalibration({ bandit: { successThreshold: 0.8 } }).error).toContain(
      'version'
    );
    process.env.SELECTION_CALIBRATION_FILE = withFile('{not json');
    expect(getSelectionCalibration()).toBe(DEFAULT_SELECTION_CALIBRATION);
  });

  it('feeds selector weight overrides into the model-selection config', () => {
    process.env.SELECTION_CALIBRATION_FILE = withFile({
      version: 'weights-1',
      selector: { configOverrides: { scoringWeights: { taskFit: 0.33 } } },
    });
    const cfg = createModelSelectionConfig();
    expect(cfg.scoringWeights.taskFit).toBe(0.33);
    // Untouched siblings keep their defaults (deep merge).
    expect(cfg.scoringWeights.realTime.successRate).toBe(0.25);
    expect(cfg.qualityDefaults.minimumThreshold).toBe(0.3);
  });

  it('environment variables still win over the file, and explicit overrides over both', () => {
    process.env.SELECTION_CALIBRATION_FILE = withFile({
      version: 'weights-2',
      selector: { configOverrides: { scoringWeights: { taskFit: 0.33 } } },
    });
    process.env.SCORING_WEIGHT_TASK_FIT = '0.44';
    try {
      expect(createModelSelectionConfig().scoringWeights.taskFit).toBe(0.44);
      expect(
        createModelSelectionConfig({ scoringWeights: { taskFit: 0.55 } as never }).scoringWeights
          .taskFit
      ).toBe(0.55);
    } finally {
      delete process.env.SCORING_WEIGHT_TASK_FIT;
    }
  });
});
