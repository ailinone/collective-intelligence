// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  answeredByModel,
  armIdentityFromProvider,
  computeArmPassRate,
  isArmIdentityContaminated,
  reportsNoProviderUsage,
  servedModelFromSubcalls,
} from '../arm-identity';

describe('answeredByModel', () => {
  it('returns the last entry of the chain', () => {
    expect(answeredByModel(['gpt-5.6-terra', 'codestral-2508'])).toBe('codestral-2508');
  });

  it('returns null for empty or missing chains', () => {
    expect(answeredByModel([])).toBeNull();
    expect(answeredByModel(null)).toBeNull();
    expect(answeredByModel(undefined)).toBeNull();
  });
});

describe('isArmIdentityContaminated', () => {
  it('flags a chain that degraded to a different model', () => {
    expect(isArmIdentityContaminated(['gpt-5.6-terra', 'codestral-2508'], 'gpt-5.6-terra')).toBe(
      true
    );
  });

  it('accepts a chain that answered with the arm model', () => {
    expect(isArmIdentityContaminated(['gpt-5.6-terra'], 'gpt-5.6-terra')).toBe(false);
  });

  it('never flags legacy rows without modelsUsed', () => {
    expect(isArmIdentityContaminated(null, 'gpt-5.6-terra')).toBe(false);
    expect(isArmIdentityContaminated([], 'gpt-5.6-terra')).toBe(false);
  });
});

describe('computeArmPassRate', () => {
  const arm = 'gpt-5.6-terra';

  it('excludes contaminated and voided cells from the rate', () => {
    const result = computeArmPassRate([
      { qualityScore: 1, modelsUsed: [arm], armModelId: arm }, // pass
      { qualityScore: 0, modelsUsed: [arm], armModelId: arm }, // fail
      // vivgrid-style silent degradation: codestral answered, checker still scored
      { qualityScore: 1, modelsUsed: [arm, 'codestral-2508'], armModelId: arm },
      { qualityScore: 0, modelsUsed: [arm, 'codestral-2508'], armModelId: arm },
      { qualityScore: null, modelsUsed: [arm], armModelId: arm }, // void (judge failed)
    ]);

    expect(result.included).toBe(2);
    expect(result.excludedContaminated).toBe(2);
    expect(result.excludedVoid).toBe(1);
    expect(result.passed).toBe(1);
    expect(result.rate).toBe(0.5);
  });

  it('returns null rate when every cell is excluded', () => {
    const result = computeArmPassRate([
      { qualityScore: 1, modelsUsed: [arm, 'codestral-2508'], armModelId: arm },
      { qualityScore: null, modelsUsed: [arm], armModelId: arm },
    ]);
    expect(result.included).toBe(0);
    expect(result.rate).toBeNull();
  });

  it('counts 0.5 as a pass (full-checklist threshold convention)', () => {
    const result = computeArmPassRate([{ qualityScore: 0.5, modelsUsed: [arm], armModelId: arm }]);
    expect(result.passed).toBe(1);
    expect(result.rate).toBe(1);
  });
});

describe('servedModelFromSubcalls (what the provider reported)', () => {
  it('takes the last successful primary subcall that carries a provider-reported model', () => {
    expect(
      servedModelFromSubcalls([
        { role: 'primary', success: false, provider_model: null },
        { role: 'primary', success: true, provider_model: 'claude-fable-5-20260601' },
        { role: 'self-critic', success: true, provider_model: 'something-else' },
      ])
    ).toBe('claude-fable-5-20260601');
  });

  it('is null when nothing was reported or nothing succeeded', () => {
    expect(servedModelFromSubcalls(undefined)).toBeNull();
    expect(servedModelFromSubcalls([])).toBeNull();
    expect(servedModelFromSubcalls([{ role: 'primary', success: true, provider_model: null }])).toBeNull();
    expect(servedModelFromSubcalls([{ role: 'primary', success: false, provider_model: 'x' }])).toBeNull();
  });
});

describe('armIdentityFromProvider', () => {
  it('confirms the arm model or a snapshot of it, refuses another model, and stays null when nothing was reported', () => {
    expect(armIdentityFromProvider('gpt-5.5-pro', 'gpt-5.5-pro-2026-04-23')).toEqual({ identity: 'snapshot', confirmed: true });
    expect(armIdentityFromProvider('claude-fable-5', 'claude-fable-5')).toEqual({ identity: 'exact', confirmed: true });
    expect(armIdentityFromProvider('claude-fable-5', 'Qwen/Qwen3-32B')).toEqual({ identity: 'mismatch', confirmed: false });
    expect(armIdentityFromProvider('claude-fable-5', null)).toEqual({ identity: 'unreported', confirmed: null });
  });
});

describe('reportsNoProviderUsage (success=true with total_tokens=0)', () => {
  it('treats zero, missing and non-numeric usage as not produced by a provider', () => {
    expect(reportsNoProviderUsage({ total_tokens: 0 }, false)).toBe(true);
    expect(reportsNoProviderUsage({}, false)).toBe(true);
    expect(reportsNoProviderUsage(undefined, false)).toBe(true);
    expect(reportsNoProviderUsage(null, false)).toBe(true);
    expect(reportsNoProviderUsage({ total_tokens: Number.NaN }, false)).toBe(true);
  });

  it('accepts any positive usage, and a tool answer that is only tool calls', () => {
    expect(reportsNoProviderUsage({ total_tokens: 1 }, false)).toBe(false);
    expect(reportsNoProviderUsage({ total_tokens: 0 }, true)).toBe(false);
  });
});

describe('the runner stamps the identity it can prove (wiring)', () => {
  const runner = readFileSync(join(__dirname, '..', 'experiment-runner.ts'), 'utf8');

  it('a single-model arm is strict and carries its reasoning effort', () => {
    expect(runner).toContain("requestBody.strict_model = true");
    expect(runner).toContain("process.env.EXPERIMENT_STRICT_MODEL !== 'false'");
    expect(runner).toContain('requestBody.reasoning_effort = mode.reasoningEffort');
  });

  it('a 2xx answer without provider usage becomes a failed row before it is scored', () => {
    const guard = runner.indexOf('reportsNoProviderUsage(json.usage');
    const scoring = runner.indexOf('const scored = await scoreResponse(');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(scoring);
  });

  it('persists the provider-reported model, the identity verdict and the effort', () => {
    expect(runner).toContain('structuredMeta.servedModelReported');
    expect(runner).toContain('structuredMeta.armIdentityConfirmed');
    expect(runner).toContain('structuredMeta.reasoningEffort');
    expect(runner).toContain('if (result.armIdentityConfirmed === false) structuredMeta.armIdentityContaminated = true');
  });
});
