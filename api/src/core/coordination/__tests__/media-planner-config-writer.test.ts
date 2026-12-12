// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * setOrgMediaPlannerConfig (F6) — the write half of the per-org media-planner
 * canary. Pins the write semantics the admin PATCH route relies on:
 *
 *   1. DEEP merge into settings.mediaPlannerConfig — absent patch keys keep
 *      their current values, and unrelated settings siblings survive.
 *   2. Org-missing → null (route maps to 404), never a silent create.
 *   3. The local canary cache entry is invalidated on write, so the next
 *      read re-queries the DB instead of serving the pre-write value for
 *      up to 60s.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbFindUniqueMock = vi.fn();
const dbUpdateMock = vi.fn();

vi.mock('@/database/client', () => ({
  prisma: {
    organization: {
      findUnique: (...args: unknown[]) => dbFindUniqueMock(...args),
      update: (...args: unknown[]) => dbUpdateMock(...args),
    },
  },
}));

import {
  clearMediaPlannerConfigCache,
  getMediaPlannerConfigForOrg,
  setOrgMediaPlannerConfig,
} from '@/core/coordination/collective-feature-flags';

const ORG_ID = '22222222-2222-2222-2222-222222222222';

beforeEach(() => {
  dbFindUniqueMock.mockReset();
  dbUpdateMock.mockReset();
  dbUpdateMock.mockImplementation((_args: unknown) => ({}));
  clearMediaPlannerConfigCache();
});

describe('setOrgMediaPlannerConfig — deep-merge write semantics', () => {
  it('preserves sibling keys and absent patch keys, merging only the patch', async () => {
    dbFindUniqueMock.mockResolvedValue({
      settings: {
        collectiveConfig: { enabled: true, maxRounds: 4 },
        mediaPlannerConfig: { enabled: true, llmRouting: true },
      },
    });

    const merged = await setOrgMediaPlannerConfig(ORG_ID, { toolAccess: true });

    expect(merged).toEqual({ enabled: true, llmRouting: true, toolAccess: true });
    const written = dbUpdateMock.mock.calls[0][0].data.settings;
    expect(written.collectiveConfig).toEqual({ enabled: true, maxRounds: 4 });
    expect(written.mediaPlannerConfig).toEqual({
      enabled: true,
      llmRouting: true,
      toolAccess: true,
    });
  });

  it('an explicit false overrides a previous true (rollback lever)', async () => {
    dbFindUniqueMock.mockResolvedValue({
      settings: { mediaPlannerConfig: { enabled: true, toolAccess: true } },
    });

    const merged = await setOrgMediaPlannerConfig(ORG_ID, { toolAccess: false });

    expect(merged).toEqual({ enabled: true, toolAccess: false });
  });

  it('creates mediaPlannerConfig when settings had none, without clobbering siblings', async () => {
    dbFindUniqueMock.mockResolvedValue({ settings: { someOtherKey: { a: 1 } } });

    const merged = await setOrgMediaPlannerConfig(ORG_ID, { enabled: true });

    expect(merged).toEqual({ enabled: true });
    const written = dbUpdateMock.mock.calls[0][0].data.settings;
    expect(written.someOtherKey).toEqual({ a: 1 });
    expect(written.mediaPlannerConfig).toEqual({ enabled: true });
  });

  it('tolerates a corrupt (non-object) settings blob', async () => {
    dbFindUniqueMock.mockResolvedValue({ settings: 'garbage' });

    const merged = await setOrgMediaPlannerConfig(ORG_ID, { enabled: true });

    expect(merged).toEqual({ enabled: true });
    expect(dbUpdateMock.mock.calls[0][0].data.settings.mediaPlannerConfig).toEqual({
      enabled: true,
    });
  });

  it('returns null (no write) when the org does not exist', async () => {
    dbFindUniqueMock.mockResolvedValue(null);

    const merged = await setOrgMediaPlannerConfig(ORG_ID, { enabled: true });

    expect(merged).toBeNull();
    expect(dbUpdateMock).not.toHaveBeenCalled();
  });

  it('invalidates the cache entry so the next read re-queries the DB', async () => {
    dbFindUniqueMock
      // read inside the setter
      .mockResolvedValueOnce({ settings: { mediaPlannerConfig: { enabled: false } } })
      // read inside getMediaPlannerConfigForOrg AFTER the write
      .mockResolvedValueOnce({ settings: { mediaPlannerConfig: { enabled: true } } });

    await setOrgMediaPlannerConfig(ORG_ID, { enabled: true });

    const read = await getMediaPlannerConfigForOrg(ORG_ID);
    expect(read).toEqual({ enabled: true });
    expect(dbFindUniqueMock).toHaveBeenCalledTimes(2);
  });
});
