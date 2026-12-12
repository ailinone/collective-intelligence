// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * cost-attribution-flags.test.ts — the F4 flag contracts.
 *
 * These flags move counters that something ENFORCES on
 * (`STREAM_COST_ATTRIBUTION` -> usage_quotas.costUsd -> hard 429 +
 * governance budget; `MEDIA_PLAN_METERING` -> usage event on a
 * historically-free route).
 *
 * A13/I2 (2026-10-22, CFM audit remediation): STREAM_COST_ATTRIBUTION now
 * defaults ON — streaming traffic accounted at $0 was an accounting defect
 * (A02c "two false zeros"), and the estimate path (estimateStreamCostUsd)
 * makes no external calls. MEDIA_PLAN_METERING remains default OFF.
 * The captured `config` object is frozen at module-import time, so each case
 * loads a fresh module instance (same pattern as database-pool-config.test.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadConfig() {
  const { config } = await import('@/config');
  return config;
}

describe('F4 cost-attribution flags', () => {
  it('STREAM_COST_ATTRIBUTION unset -> billing.streamCostAttribution true (A13/I2 default-on)', async () => {
    vi.stubEnv('STREAM_COST_ATTRIBUTION', '');
    const config = await loadConfig();
    expect(config.billing.streamCostAttribution).toBe(true);
  });

  it('STREAM_COST_ATTRIBUTION=false -> billing.streamCostAttribution false (explicit rollback)', async () => {
    vi.stubEnv('STREAM_COST_ATTRIBUTION', 'false');
    const config = await loadConfig();
    expect(config.billing.streamCostAttribution).toBe(false);
  });

  it('MEDIA_PLAN_METERING unset -> mediaPlanner.metering false', async () => {
    vi.stubEnv('MEDIA_PLAN_METERING', '');
    const config = await loadConfig();
    expect(config.mediaPlanner.metering).toBe(false);
  });

  it('MEDIA_PLAN_METERING=true -> mediaPlanner.metering true', async () => {
    vi.stubEnv('MEDIA_PLAN_METERING', 'true');
    const config = await loadConfig();
    expect(config.mediaPlanner.metering).toBe(true);
  });
});
