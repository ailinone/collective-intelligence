// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Own-Model Adapter: health-check consecutive-failure hysteresis
 *
 * model-stack/INTEGRATION_CONTRACT.md ("Readiness contract") requires:
 *   "Mark own-model as unavailable if health check fails 3 consecutive
 *    times" and "Resume routing when health check succeeds again".
 *
 * Before this fix, `checkHealth()` overwrote `this.healthy` on every single
 * check with no consecutive-failure counter, so one transient network blip
 * was enough to mark the provider unavailable, stricter than the contract,
 * not more lenient.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OwnModelAdapter } from '../own-model-adapter';

function okResponse(): Response {
  return new Response(null, { status: 200 });
}

function failResponse(): Response {
  return new Response(null, { status: 503 });
}

describe('OwnModelAdapter consecutive health-check failures', () => {
  let adapter: OwnModelAdapter;

  beforeEach(() => {
    adapter = new OwnModelAdapter({ enabled: true, endpoint: 'http://own-model.test' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is still unhealthy after 1 failed check when no success has been seen yet', async () => {
    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    const result = await adapter.checkHealth();
    expect(result).toBe(false); // starts unhealthy by default (no success yet)
  });

  it('stays healthy after 2 consecutive failures once a prior success established healthy state', async () => {
    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();
    expect(await adapter.checkHealth()).toBe(true);

    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();
    const afterTwoFailures = await adapter.checkHealth();

    expect(afterTwoFailures).toBe(true); // 2 consecutive failures: still healthy
  });

  it('marks unhealthy only after 3 consecutive failures', async () => {
    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();

    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    await adapter.checkHealth(); // 1
    await adapter.checkHealth(); // 2
    expect(await adapter.checkHealth()).toBe(false); // 3rd consecutive failure: now unhealthy
  });

  it('resets the consecutive-failure counter on a success in between', async () => {
    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();

    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    await adapter.checkHealth(); // failure 1
    await adapter.checkHealth(); // failure 2

    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth(); // success resets the counter

    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    await adapter.checkHealth(); // failure 1 (post-reset)
    const stillHealthy = await adapter.checkHealth(); // failure 2 (post-reset)

    expect(stillHealthy).toBe(true);
  });

  it('treats a thrown network error the same as an HTTP failure for the counter', async () => {
    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();

    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await adapter.checkHealth(); // 1
    await adapter.checkHealth(); // 2
    const result = await adapter.checkHealth(); // 3

    expect(result).toBe(false);
  });

  it('recovers to healthy after a single success once marked unhealthy', async () => {
    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();

    globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
    await adapter.checkHealth();
    await adapter.checkHealth();
    expect(await adapter.checkHealth()).toBe(false); // now unhealthy (3 consecutive failures)

    globalThis.fetch = vi.fn(async () => okResponse()) as unknown as typeof fetch;
    const recovered = await adapter.checkHealth();

    expect(recovered).toBe(true); // contract: "resume routing when health check succeeds again"
  });

  it('respects OWN_MODEL_HEALTH_FAILURE_THRESHOLD override', async () => {
    const prev = process.env.OWN_MODEL_HEALTH_FAILURE_THRESHOLD;
    process.env.OWN_MODEL_HEALTH_FAILURE_THRESHOLD = '1';
    try {
      const strictAdapter = new OwnModelAdapter({
        enabled: true,
        endpoint: 'http://own-model.test',
      });
      globalThis.fetch = vi.fn(async () => failResponse()) as unknown as typeof fetch;
      const result = await strictAdapter.checkHealth();
      expect(result).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.OWN_MODEL_HEALTH_FAILURE_THRESHOLD;
      else process.env.OWN_MODEL_HEALTH_FAILURE_THRESHOLD = prev;
    }
  });
});
