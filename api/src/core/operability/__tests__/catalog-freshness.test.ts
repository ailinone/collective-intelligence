// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CF1/CF2 (decision brief reports/sota-decision-brief-catalog-freshness-2026-10-21.md):
 * scheduled health-probe failures never reached the health registry, so a
 * provider-side deprecation (google gemini-2.5-flash-lite 404, live prod
 * 2026-10-21) stayed routing-eligible forever. Locks the mode-gated pipeline:
 * off = untouched, shadow = decision metered with NO registry write,
 * enforce = registry write with the classified state; plus successor-hint
 * extraction from the provider's own deprecation message.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  extractDeprecationSignal,
  observeHealthCheckOutcome,
  getCatalogFreshnessMode,
} from '../catalog-freshness';
import {
  getProviderHealthRegistry,
  resetProviderHealthRegistryForTesting,
} from '../provider-health-registry';
import {
  METRIC_NAMES,
  getCounterValueForTesting,
  resetMetricCountersForTesting,
} from '../metrics';

const GOOGLE_DEPRECATION =
  '[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent: [404 Not Found] This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features and improvements.';

const AIML_NO_FUNDS =
  'aiml chat completion failed: HTTP 403 {"message":"You\'ve run out of funds. Please top up your balance"}';

describe('extractDeprecationSignal (CF2)', () => {
  it('detects deprecation wording and extracts the named successor', () => {
    const signal = extractDeprecationSignal(GOOGLE_DEPRECATION);
    expect(signal.deprecated).toBe(true);
    expect(signal.successorHint).toBe('gemini-3.5-flash-lite');
  });

  it('is inert on ordinary failures', () => {
    expect(extractDeprecationSignal('fetch failed: ECONNRESET')).toEqual({ deprecated: false });
    expect(extractDeprecationSignal('')).toEqual({ deprecated: false });
  });
});

describe('getCatalogFreshnessMode', () => {
  const saved = process.env.CATALOG_FRESHNESS_MODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.CATALOG_FRESHNESS_MODE;
    else process.env.CATALOG_FRESHNESS_MODE = saved;
  });

  it('defaults to off and only accepts shadow|enforce', () => {
    delete process.env.CATALOG_FRESHNESS_MODE;
    expect(getCatalogFreshnessMode()).toBe('off');
    process.env.CATALOG_FRESHNESS_MODE = 'SHADOW';
    expect(getCatalogFreshnessMode()).toBe('shadow');
    process.env.CATALOG_FRESHNESS_MODE = 'bogus';
    expect(getCatalogFreshnessMode()).toBe('off');
  });
});

describe('observeHealthCheckOutcome (CF1)', () => {
  const saved = process.env.CATALOG_FRESHNESS_MODE;

  beforeEach(() => {
    resetProviderHealthRegistryForTesting();
    resetMetricCountersForTesting();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CATALOG_FRESHNESS_MODE;
    else process.env.CATALOG_FRESHNESS_MODE = saved;
  });

  function shadowQuarantineCounter(providerId: string): number {
    return getCounterValueForTesting(METRIC_NAMES.CATALOG_QUARANTINE_TOTAL, {
      providerId,
      outcome: 'shadow_quarantine',
    });
  }

  it('mode off: untouched — no registry write, no metric, even on deprecation failure', () => {
    delete process.env.CATALOG_FRESHNESS_MODE;
    observeHealthCheckOutcome({ providerId: 'google', ok: false, error: GOOGLE_DEPRECATION });
    expect(shadowQuarantineCounter('google')).toBe(0);
    expect(getProviderHealthRegistry().lookup({ providerId: 'google' })).toBeUndefined();
  });

  it('mode shadow: deprecation decision metered, registry NOT written (routing unaffected)', () => {
    process.env.CATALOG_FRESHNESS_MODE = 'shadow';
    observeHealthCheckOutcome({ providerId: 'google', ok: false, error: GOOGLE_DEPRECATION });
    expect(shadowQuarantineCounter('google')).toBe(1);
    expect(getProviderHealthRegistry().lookup({ providerId: 'google' })).toBeUndefined();
    expect(
      getProviderHealthRegistry().lookup({ providerId: 'google', modelId: 'gemini-2.5-flash-lite' })
    ).toBeUndefined();
  });

  it('mode shadow on a non-deprecation failure: still a shadow decision, no registry write', () => {
    process.env.CATALOG_FRESHNESS_MODE = 'shadow';
    observeHealthCheckOutcome({ providerId: 'aiml', ok: false, error: AIML_NO_FUNDS });
    expect(shadowQuarantineCounter('aiml')).toBe(1);
    expect(getProviderHealthRegistry().lookup({ providerId: 'aiml' })).toBeUndefined();
  });

  it('mode enforce: deprecation failure recorded as MODEL-level exclusion state', () => {
    process.env.CATALOG_FRESHNESS_MODE = 'enforce';
    observeHealthCheckOutcome({
      providerId: 'google',
      modelId: 'gemini-2.5-flash-lite',
      ok: false,
      error: GOOGLE_DEPRECATION,
    });
    expect(
      getProviderHealthRegistry().lookup({ providerId: 'google', modelId: 'gemini-2.5-flash-lite' })
        ?.state
    ).toBe('model_not_found');
    // provider-level entry untouched — only the deprecated tuple is poisoned
    expect(getProviderHealthRegistry().lookup({ providerId: 'google' })).toBeUndefined();
  });

  it('mode enforce: insufficient-credit probe recorded at provider scope', () => {
    process.env.CATALOG_FRESHNESS_MODE = 'enforce';
    observeHealthCheckOutcome({ providerId: 'aiml', ok: false, error: AIML_NO_FUNDS });
    expect(getProviderHealthRegistry().lookup({ providerId: 'aiml' })?.state).toBe(
      'insufficient_credit'
    );
  });

  it('mode enforce: success recordings drive standard recovery (3 consecutive)', () => {
    process.env.CATALOG_FRESHNESS_MODE = 'enforce';
    for (let i = 0; i < 3; i++) {
      observeHealthCheckOutcome({ providerId: 'aiml', ok: true, latencyMs: 100 });
    }
    expect(getProviderHealthRegistry().lookup({ providerId: 'aiml' })?.state).toBe('healthy');
  });
});
