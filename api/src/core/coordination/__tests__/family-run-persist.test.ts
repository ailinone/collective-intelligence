// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests — persistFamilyRun id handling (CI-CHAT-0018 residue).
 *
 * Regression guard: the old default `family-<nanoid>` is not a UUID, so the
 * insert into the @db.Uuid `collective_runs.id` column always failed with
 * 22P02 and was swallowed by the catch — wave-3 family runs never persisted.
 * These tests pin the contract: no caller id → create WITHOUT `id` (DB default
 * gen_random_uuid()); caller id must be a UUID or the persist is skipped.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaState = vi.hoisted(() => {
  const create = vi.fn();
  const createMany = vi.fn();
  const tx = { collectiveRun: { create }, collectiveSignal: { createMany } };
  const $transaction = vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx));
  return { create, createMany, $transaction };
});

vi.mock('@/database/client', () => ({
  prisma: { $transaction: prismaState.$transaction },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    child: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
  },
}));

import { persistFamilyRun, type PersistFamilyRunInput } from '../collective-run-repository';

const UUID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';

function makeInput(overrides: Partial<PersistFamilyRunInput> = {}): PersistFamilyRunInput {
  return {
    organizationId: '11111111-2222-3333-4444-555555555555',
    strategy: 'war-room',
    rounds: 2,
    stopReason: 'completed',
    totalCostUsd: 0.01,
    totalLatencyMs: 4200,
    totalTokens: 1500,
    participatingModels: [],
    signals: [],
    ...overrides,
  };
}

beforeEach(() => {
  prismaState.create.mockReset();
  prismaState.createMany.mockReset();
  prismaState.$transaction.mockClear();
  prismaState.create.mockResolvedValue({ id: UUID });
});

describe('persistFamilyRun — id handling', () => {
  it('omits id when the caller supplies none (DB gen_random_uuid() default)', async () => {
    const result = await persistFamilyRun(makeInput());

    expect(result).toEqual({ runId: UUID });
    const data = prismaState.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('id');
  });

  it('uses a caller-supplied UUID runId verbatim', async () => {
    const result = await persistFamilyRun(makeInput({ runId: UUID }));

    expect(result).toEqual({ runId: UUID });
    expect(prismaState.create.mock.calls[0][0].data.id).toBe(UUID);
  });

  it('skips persist (returns null) when the caller-supplied runId is not a UUID', async () => {
    const result = await persistFamilyRun(makeInput({ runId: 'family-abc123def456' }));

    expect(result).toBeNull();
    expect(prismaState.create).not.toHaveBeenCalled();
    expect(prismaState.$transaction).not.toHaveBeenCalled();
  });
});
