// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runWithProviderThrottle, resetProviderThrottle } from '../provider-throttle';

/**
 * Per-provider throttle (collective fan-out guard).
 *
 * Behavioral: N tasks aimed at the SAME provider must never exceed
 * maxPerKey in flight, while DIFFERENT providers run fully parallel, and
 * the disabled configuration must be a pure passthrough.
 */

function trackConcurrency(opts: { durationMs: number }) {
  let inFlight = 0;
  let peak = 0;
  const task = async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, opts.durationMs));
    inFlight--;
    return peak;
  };
  return {
    task,
    get peak() {
      return peak;
    },
  };
}

describe('runWithProviderThrottle', () => {
  beforeEach(() => {
    resetProviderThrottle();
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetProviderThrottle();
  });

  it('caps same-provider concurrency at maxPerKey while different providers stay parallel', async () => {
    vi.stubEnv('CI_PROVIDER_THROTTLE_MAX_PER_KEY', '2');
    const same = trackConcurrency({ durationMs: 40 });
    await Promise.all(
      Array.from({ length: 6 }, () => runWithProviderThrottle('same-provider', same.task))
    );
    expect(same.peak).toBe(2);

    const diff = trackConcurrency({ durationMs: 40 });
    await Promise.all(
      ['a', 'b', 'c', 'd'].map((p) => runWithProviderThrottle(p, diff.task))
    );
    expect(diff.peak).toBe(4);
  });

  it('passthrough when the cap is 0', async () => {
    vi.stubEnv('CI_PROVIDER_THROTTLE_MAX_PER_KEY', '0');
    const t = trackConcurrency({ durationMs: 30 });
    await Promise.all(
      Array.from({ length: 5 }, () => runWithProviderThrottle('p', t.task))
    );
    expect(t.peak).toBe(5);
  });

  it('default configuration is ON with the conservative cap of 4', async () => {
    const t = trackConcurrency({ durationMs: 40 });
    await Promise.all(
      Array.from({ length: 8 }, () => runWithProviderThrottle('provider-x', t.task))
    );
    expect(t.peak).toBe(4);
  });

  it('propagates the task result and rejection', async () => {
    vi.stubEnv('CI_PROVIDER_THROTTLE_MAX_PER_KEY', '1');
    await expect(runWithProviderThrottle('p', async () => 42)).resolves.toBe(42);
    await expect(
      runWithProviderThrottle('p', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});
