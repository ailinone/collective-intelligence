// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * POST /v1/responses — collective strategies requested by `strategy` carry the
 * same SERVER-SET billing carrier as /v1/chat/completions (audit 2026-11-27).
 *
 * The prepaid wallet gate (hold) and the post-execution debit key on the
 * `ailin_tier` + `ailin_tier_rate` pair. `buildChatRequest` only set it from the
 * model ALIAS, so `{"model":"auto","strategy":"war-room"}` through /v1/responses
 * ran the multi-model fan-out with no hold and no debit. The gate shape and the
 * executed request are both produced by `buildChatRequest`, so deriving the
 * carrier there closes the hole for the buffered and the streaming path at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({
  prisma: {
    requestLog: {
      upsert: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  getOrchestrationEngine: () => ({ executeStream: vi.fn() }),
  isOrchestrationEngineInitialized: () => true,
}));
vi.mock('@/services/billing-usage-tracker', () => ({
  trackChatUsage: vi.fn().mockResolvedValue(undefined),
}));

import { ResponsesService } from '../responses-routes';

type BuildInput = Parameters<ResponsesService['buildChatRequest']>[0];

const build = (overrides: Record<string, unknown>) =>
  new ResponsesService().buildChatRequest(
    { input: 'hello', ...overrides } as unknown as BuildInput,
    false
  );

describe('/v1/responses billing carrier for strategy-selected collectives', () => {
  beforeEach(() => {
    delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  });
  afterEach(() => {
    delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  });

  it('prices model=auto + strategy=war-room (previously: no carrier, no hold, no debit)', () => {
    const chat = build({ model: 'auto', strategy: 'war-room' });

    expect(chat.ailin_tier).toBe('large');
    expect(chat.ailin_tier_rate).toEqual(
      expect.objectContaining({
        inputPer1MUsd: expect.any(Number),
        outputPer1MUsd: expect.any(Number),
      })
    );
    expect(chat.ailin_alias).toBe('war-room:large');
  });

  it.each(['debate', 'blind-debate', 'safety-quorum', 'hierarchical', 'consensus'])(
    'prices the %s collective',
    (strategy) => {
      const chat = build({ model: 'auto', strategy });
      expect(chat.ailin_tier).toBeTruthy();
      expect(chat.ailin_tier_rate).toBeDefined();
    }
  );

  it('keeps the carrier of a sold alias untouched', () => {
    const chat = build({ model: 'consensus:large' });
    expect(chat.ailin_tier).toBe('large');
    expect(chat.ailin_alias).toBe('consensus:large');
  });

  it('does not price a single-model request', () => {
    const chat = build({ model: 'auto' });
    expect(chat.ailin_tier).toBeUndefined();
    expect(chat.ailin_tier_rate).toBeUndefined();
  });

  it('does not price a solo (non-collective) strategy', () => {
    const chat = build({ model: 'auto', strategy: 'single' });
    expect(chat.ailin_tier).toBeUndefined();
  });

  it('honours the kill switch COLLECTIVE_STRATEGY_BILLING_ENABLED=false', () => {
    process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED = 'false';
    const chat = build({ model: 'auto', strategy: 'war-room' });
    expect(chat.ailin_tier).toBeUndefined();
  });
});
