// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wire provenance helpers (2026-11): as-served roster keyed by (role, model)
 * and the honest aggregation signal for synthesizer-failed recoveries.
 */

import { describe, expect, it } from 'vitest';
import {
  computeModelsServedFromExecutions,
  modelsServedNames,
  projectAnswerRecovery,
  resolveAggregationMethod,
} from '../wire-provenance';

const exec = (role: string, modelId: string, success: boolean, modelName = modelId) =>
  ({ role, modelId, modelName, success }) as unknown as Parameters<
    typeof computeModelsServedFromExecutions
  >[0][number];

describe('computeModelsServedFromExecutions', () => {
  it('keeps every participant under the same role (consensus voters, debaters)', () => {
    const served = computeModelsServedFromExecutions([
      exec('voter', 'provider-a/model-x', true),
      exec('voter', 'provider-b/model-y', true),
      exec('voter', 'provider-c/model-z', true),
      exec('coordinator', 'provider-d/synth', true),
    ]);
    expect(served.map((s) => s.modelId)).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z',
      'provider-d/synth',
    ]);
    expect(served.filter((s) => s.role === 'voter')).toHaveLength(3);
  });

  it('drops failed attempts and keeps the successful retry for the same role', () => {
    const served = computeModelsServedFromExecutions([
      exec('primary', 'provider-a/dead', false),
      exec('primary', 'provider-b/alive', true),
    ]);
    expect(served).toEqual([
      { role: 'primary', modelId: 'provider-b/alive', modelName: 'provider-b/alive' },
    ]);
  });

  it('dedupes the same model succeeding twice under the same role (multi-round)', () => {
    const served = computeModelsServedFromExecutions([
      exec('debater', 'provider-a/model-x', true),
      exec('debater', 'provider-b/model-y', true),
      exec('debater', 'provider-a/model-x', true),
    ]);
    expect(served.map((s) => s.modelId)).toEqual(['provider-b/model-y', 'provider-a/model-x']);
  });

  it('records the last attempt when nothing succeeded, and [] for no executions', () => {
    expect(
      computeModelsServedFromExecutions([
        exec('voter', 'a', false),
        exec('voter', 'b', false),
      ])
    ).toEqual([{ role: 'voter', modelId: 'b', modelName: 'b' }]);
    expect(computeModelsServedFromExecutions([])).toEqual([]);
  });
});

describe('modelsServedNames', () => {
  it('projects names (falling back to ids), drops empties, undefined when nothing usable', () => {
    expect(
      modelsServedNames([
        { role: 'voter', modelId: 'id-1', modelName: 'Name One' },
        { role: 'voter', modelId: 'id-2', modelName: '' },
        { role: 'voter' },
        'plain-string',
      ])
    ).toEqual(['Name One', 'id-2', 'plain-string']);
    expect(modelsServedNames([{ role: 'voter' }])).toBeUndefined();
    expect(modelsServedNames(undefined)).toBeUndefined();
    expect(modelsServedNames('not-an-array')).toBeUndefined();
  });
});

describe('resolveAggregationMethod / projectAnswerRecovery', () => {
  it('lets an explicit strategy value win', () => {
    expect(
      resolveAggregationMethod({ aggregationMethod: 'synthesis', empty_response_recovered: true })
    ).toBe('synthesis');
  });

  it('reports recovered_participant when the engine served a participant answer', () => {
    const meta = {
      empty_response_recovered: true,
      empty_response_recovery_source: 'models_used',
      empty_response_recovery_model: 'provider-b/model-y',
    };
    expect(resolveAggregationMethod(meta)).toBe('recovered_participant');
    expect(projectAnswerRecovery(meta)).toEqual({
      answer_recovered: true,
      answer_recovery_source: 'models_used',
    });
    // Model identity never leaks through this projection.
    expect(Object.keys(projectAnswerRecovery(meta))).not.toContain('answer_recovery_model');
  });

  it('stays silent on normal runs', () => {
    expect(resolveAggregationMethod({})).toBeUndefined();
    expect(resolveAggregationMethod(undefined)).toBeUndefined();
    expect(projectAnswerRecovery({ degraded: true })).toEqual({});
    expect(projectAnswerRecovery(null)).toEqual({});
  });
});
