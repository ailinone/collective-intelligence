// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Provenance classification sweep (2026-10 pricing backfill, Task 3): the
 * catalog has ~70k active zero-priced rows whose `metadata.pricingSource` is
 * unset — indistinguishable from genuinely free at read time. Task 1
 * (catalog-effective-cost.ts) defined the taxonomy and the RUNTIME side of
 * it; this sweep makes the DB itself honest by classifying those rows:
 *
 *  - self-hosted provider  → metadata.pricingSource = 'genuinely-free'
 *    (PRICING_SOURCE_FREE, imported from catalog-effective-cost — one shared
 *    constant, no drift between the reader and the writer)
 *  - anything else zero-priced without evidence → 'unknown'
 *  - priced rows and rows already carrying a known tag are NEVER selected.
 *
 * These tests exercise classifyCatalogPricing() directly against a mocked
 * Prisma client (hermetic — same approach as pricing-integrity-auto-disable
 * .test.ts). The provider-operability hub is NOT mocked: construction is a
 * pure in-memory singleton, so tests use REAL classification keys —
 * 'huggingface' (not self-hosted → 'unknown') and 'ollama' (self-hosted →
 * 'genuinely-free') — proving the sweep is wired to the same classification
 * the runtime uses rather than a test-local copy of the set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import promClient from 'prom-client';

const queryRawMock = vi.fn();
const queryRawUnsafeMock = vi.fn();
const modelUpdateMock = vi.fn().mockResolvedValue(undefined);

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
    $queryRawUnsafe: (...args: unknown[]) => queryRawUnsafeMock(...args),
    model: { update: (...args: unknown[]) => modelUpdateMock(...args) },
  },
}));

// The job imports the discovery service at module level (auto-disable sweep);
// mock it like pricing-integrity-auto-disable.test.ts does. The classify
// sweep itself never touches it — the default trusted signal below only
// matters if a test drives runPricingIntegrityCheckNow past a non-zero
// auto-disable count.
const getAutoDisableDiscoverySignalMock = vi.fn(async () => ({
  trusted: true,
  basis: 'fleet' as const,
  completedAt: new Date(Date.now() - 20 * 60 * 1000),
  ageMs: 20 * 60 * 1000,
  unhealthyProviders: new Set<string>(),
}));
const getCentralModelDiscoveryServiceMock = vi.fn(async () => ({
  getAutoDisableDiscoverySignal: getAutoDisableDiscoverySignalMock,
}));
vi.mock('@/services/central-model-discovery-service', () => ({
  getCentralModelDiscoveryService: (...args: unknown[]) =>
    getCentralModelDiscoveryServiceMock(...args),
}));

async function loadModule() {
  return import('@/jobs/pricing-integrity-job');
}

const row = (overrides: Partial<{
  uid: string;
  id: string;
  provider_id: string;
  metadata: Record<string, unknown>;
}> = {}) => ({
  uid: 'uid-1',
  id: 'some-model',
  provider_id: 'huggingface',
  metadata: {},
  ...overrides,
});

beforeEach(() => {
  vi.resetModules();
  queryRawMock.mockReset();
  // Default fallback for the unknown-stock gauge query (runs on BOTH exits
  // of classifyCatalogPricing); per-test Once chains still take precedence.
  queryRawMock.mockResolvedValue([]);
  queryRawUnsafeMock.mockReset();
  modelUpdateMock.mockReset().mockResolvedValue(undefined);
  delete process.env.PRICING_INTEGRITY_CHECK_DISABLED;
});

describe('classifyCatalogPricing — tag selection', () => {
  it("classifies a zero-priced row with NULL pricingSource from a non-self-hosted provider as 'unknown', preserving prior metadata", async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([
      row({ metadata: { family: 'llama', pricingSource: null } }),
    ]);

    const { classifyCatalogPricing } = await loadModule();
    const result = await classifyCatalogPricing();

    expect(result).toEqual({
      found: 1,
      classified: 1,
      classifiedUnknownByProvider: { huggingface: 1 },
    });
    expect(modelUpdateMock).toHaveBeenCalledTimes(1);
    const call = modelUpdateMock.mock.calls[0][0] as {
      where: { uid: string };
      data: { metadata: Record<string, unknown> };
    };
    expect(call.where).toEqual({ uid: 'uid-1' });
    expect(call.data.metadata).toMatchObject({
      family: 'llama', // prior metadata survives the spread
      pricingSource: 'unknown',
      priorPricingSource: null,
      pricingClassifiedAt: expect.any(String),
    });
  });

  it("classifies a zero-priced row from a self-hosted provider as 'genuinely-free' (PRICING_SOURCE_FREE), not counted as unknown", async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([row({ provider_id: 'ollama' })]);

    const { classifyCatalogPricing } = await loadModule();
    const result = await classifyCatalogPricing();

    expect(result).toEqual({
      found: 1,
      classified: 1,
      classifiedUnknownByProvider: {},
    });
    const call = modelUpdateMock.mock.calls[0][0] as {
      data: { metadata: Record<string, unknown> };
    };
    expect(call.data.metadata.pricingSource).toBe('genuinely-free');
    expect(call.data.metadata.priorPricingSource).toBe(null);
  });

  it('preserves a legacy non-null pricingSource via priorPricingSource when overwriting it', async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([
      row({ metadata: { pricingSource: 'legacy-fetcher-guess' } }),
    ]);

    const { classifyCatalogPricing } = await loadModule();
    await classifyCatalogPricing();

    const call = modelUpdateMock.mock.calls[0][0] as {
      data: { metadata: Record<string, unknown> };
    };
    expect(call.data.metadata.pricingSource).toBe('unknown');
    expect(call.data.metadata.priorPricingSource).toBe('legacy-fetcher-guess');
  });
});

describe('classifyCatalogPricing — candidate query contract', () => {
  it('only selects active rows that are BOTH-input-and-output zero-priced and excludes every already-known pricingSource tag', async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([row()]);

    const { classifyCatalogPricing } = await loadModule();
    await classifyCatalogPricing();

    expect(queryRawUnsafeMock).toHaveBeenCalledTimes(1);
    const [sql, ...params] = queryRawUnsafeMock.mock.calls[0] as unknown as [
      string,
      ...string[],
    ];
    // Priced rows are never selected: the sweep must assert BOTH price
    // columns are zero in the WHERE clause, not just one.
    expect(sql).toContain(`input_cost_per_1k = 0`);
    expect(sql).toContain(`output_cost_per_1k = 0`);
    expect(sql).toContain(`status = 'active'`);
    // Already-tagged rows (any known taxonomy value) are excluded — the
    // sweep is idempotent and never re-classifies a judged row.
    expect(sql).toContain(`IS NULL`);
    expect(sql).toMatch(/NOT IN\s*\(\$1,\s*\$2,\s*\$3\)/);
    expect(params).toEqual(['genuinely-free', 'unknown', 'stale-unverified']);

    // The COUNT query carries the same exclusion, not just the batch query.
    // ($queryRaw tagged templates arrive as a TemplateStringsArray + params,
    // so reassemble the SQL text from its chunks.)
    const countSql = (queryRawMock.mock.calls[0][0] as unknown as string[]).join('');
    expect(countSql).toContain(`NOT IN`);
    expect(countSql).toContain(`input_cost_per_1k = 0`);
    expect(countSql).toContain(`output_cost_per_1k = 0`);
  });

  it('makes no batch scan and no writes when nothing is unclassified', async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 0n }]);

    const { classifyCatalogPricing } = await loadModule();
    const result = await classifyCatalogPricing();

    expect(result).toEqual({
      found: 0,
      classified: 0,
      classifiedUnknownByProvider: {},
    });
    expect(queryRawUnsafeMock).not.toHaveBeenCalled();
    expect(modelUpdateMock).not.toHaveBeenCalled();
  });
});

describe('classifyCatalogPricing — batch resilience and metrics', () => {
  it('one failed row does not abort the batch; only successful rows are counted (quarantine-sweep pattern)', async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 2n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([
      row({ uid: 'uid-a', provider_id: 'huggingface' }),
      row({ uid: 'uid-b', id: 'other-model', provider_id: 'orqai' }),
    ]);
    modelUpdateMock.mockRejectedValueOnce(new Error('row locked')).mockResolvedValueOnce(undefined);

    const { classifyCatalogPricing } = await loadModule();
    const result = await classifyCatalogPricing();

    expect(modelUpdateMock).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      found: 2,
      classified: 1,
      // The failed huggingface row is NOT counted; the successful orqai
      // row is, by provider.
      classifiedUnknownByProvider: { orqai: 1 },
    });
  });

  it("increments ci_pricing_unknown_classified_total per provider for 'unknown' classifications only", async () => {
    queryRawMock.mockResolvedValueOnce([{ count: 3n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([
      row({ uid: 'uid-a', provider_id: 'huggingface' }),
      row({ uid: 'uid-b', id: 'hf-2', provider_id: 'huggingface' }),
      row({ uid: 'uid-c', id: 'local-model', provider_id: 'ollama' }),
    ]);

    const metric = promClient.register.getSingleMetric(
      'ci_pricing_unknown_classified_total'
    );
    expect(metric).toBeDefined();
    const before = await (metric as promClient.Counter<string>).get();
    const beforeHf =
      before.values.find((v) => v.labels.provider === 'huggingface')?.value ?? 0;

    const { classifyCatalogPricing } = await loadModule();
    await classifyCatalogPricing();

    const after = await (metric as promClient.Counter<string>).get();
    const afterHf = after.values.find((v) => v.labels.provider === 'huggingface')?.value ?? 0;
    expect(afterHf - beforeHf).toBe(2);
    // Self-hosted rows are classified 'genuinely-free', not 'unknown' — no
    // increment for them.
    expect(after.values.find((v) => v.labels.provider === 'ollama')).toBeUndefined();
  });
});

describe('classifyCatalogPricing — ci_pricing_unknown_stock gauge (both exits)', () => {
  it('CRITICAL: early return (found === 0) still refreshes the gauge — stock drained to zero clears stale series', async () => {
    const { classifyCatalogPricing } = await loadModule();
    const metric = promClient.register.getSingleMetric(
      'ci_pricing_unknown_stock'
    );
    expect(metric).toBeDefined();
    const gauge = metric as promClient.Gauge<string>;
    // Simulate a previous run that observed stock.
    gauge.reset();
    gauge.set({ provider: 'huggingface' }, 7);

    // Empty catalog: the count query returns 0 → early return path.
    queryRawMock.mockResolvedValueOnce([{ count: 0n }]);

    await classifyCatalogPricing();

    const after = await gauge.get();
    expect(after.values).toHaveLength(0);
  });

  it('sets the gauge per provider (after reset) from the actual unknown stock', async () => {
    queryRawMock
      .mockResolvedValueOnce([{ count: 1n }]) // candidate count
      // stock query at the end of the sweep:
      .mockResolvedValueOnce([
        { provider_id: 'huggingface', n: 5n },
        { provider_id: 'openai', n: 2n },
      ]);
    queryRawUnsafeMock.mockResolvedValueOnce([row({ provider_id: 'huggingface' })]);

    const { classifyCatalogPricing } = await loadModule();
    await classifyCatalogPricing();

    const gauge = promClient.register.getSingleMetric(
      'ci_pricing_unknown_stock'
    ) as promClient.Gauge<string>;
    const values = (await gauge.get()).values;
    const byProvider = Object.fromEntries(
      values.map((v) => [v.labels.provider, v.value])
    );
    expect(byProvider).toEqual({ huggingface: 5, openai: 2 });
  });
});

describe('classifyCatalogPricing — wiring into runPricingIntegrityCheckNow', () => {
  it('composes the sweep result into stats.classifiedPricing alongside the existing sweeps', async () => {
    // Quarantine count → 0; auto-disable count → 0 (early return, no signal
    // needed); cross-tier rows → none; classify count → 1.
    queryRawMock
      .mockResolvedValueOnce([{ count: 0n }])
      .mockResolvedValueOnce([{ count: 0n }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ count: 1n }]);
    queryRawUnsafeMock.mockResolvedValueOnce([row()]);

    const { runPricingIntegrityCheckNow } = await loadModule();
    const stats = await runPricingIntegrityCheckNow();

    expect(stats.classifiedPricing).toEqual({
      found: 1,
      classified: 1,
      classifiedUnknownByProvider: { huggingface: 1 },
    });
    // The pre-existing stats contract is untouched.
    expect(stats).toMatchObject({
      staleCandidatesFound: 0,
      staleRowsFlagged: 0,
      crossTierViolations: 0,
      modelsAutoDisabled: 0,
    });
  });

  it('reports zeroed classifiedPricing when the whole tick is disabled (PRICING_INTEGRITY_CHECK_DISABLED)', async () => {
    process.env.PRICING_INTEGRITY_CHECK_DISABLED = 'true';

    const { runPricingIntegrityCheckNow } = await loadModule();
    const stats = await runPricingIntegrityCheckNow();

    expect(stats.classifiedPricing).toEqual({
      found: 0,
      classified: 0,
      classifiedUnknownByProvider: {},
    });
    expect(queryRawMock).not.toHaveBeenCalled();
    expect(modelUpdateMock).not.toHaveBeenCalled();
  });
});
