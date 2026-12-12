// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The `source` of a wallet grant, from the wallet facade down to the SQL that
 * writes the wallet_grants row.
 *
 * 'campaign' (the default) is the promotional grant of billing's campaign
 * engine; 'subscription' is billing's monthly included credit. Both share the
 * same money mechanics (idempotent per grant id, spent soonest-expiry first,
 * reclaimed at expiry) -- only the recorded source and the ledger description
 * differ.
 *
 * Hermetic: the Prisma client is replaced by a recorder; no DB.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({
  statements: [] as Array<{ sql: string; values: unknown[] }>,
}));

vi.mock('@/database/client', async () => {
  const { Prisma } = await import('@/generated/prisma/index.js');
  const record = (query: { sql: string; values: unknown[] }) => {
    recorded.statements.push({ sql: query.sql, values: query.values });
    return query.sql;
  };
  const tx = {
    $executeRaw: async (query: { sql: string; values: unknown[] }) => {
      record(query);
      return 1;
    },
    // No prior ledger key, no prior grant row; the balance upsert returns 5.
    $queryRaw: async (query: { sql: string; values: unknown[] }) => {
      const sql = record(query);
      return sql.includes('INSERT INTO organization_balance') ? [{ balance_usd: 5 }] : [];
    },
  };
  return {
    Prisma,
    prisma: { $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) },
  };
});

import { PrepaidWallet, InMemoryBalanceStore, type CreditMemo } from '@/services/prepaid-wallet';
import { PrismaBalanceStore } from '@/services/prepaid-wallet-prisma-store';

const inThirtyDays = () => Date.now() + 30 * 86_400_000;

function insertedGrant() {
  const statement = recorded.statements.find((s) => s.sql.includes('INSERT INTO wallet_grants'));
  expect(statement).toBeDefined();
  return statement!;
}

function insertedLedgerRow() {
  const statement = recorded.statements.find((s) =>
    s.sql.includes('INSERT INTO credit_transaction')
  );
  expect(statement).toBeDefined();
  return statement!;
}

beforeEach(() => {
  recorded.statements.length = 0;
});

describe('prepaid-wallet · grant source', () => {
  function spyingWallet() {
    const memos: CreditMemo[] = [];
    const store = new InMemoryBalanceStore();
    const original = store.applyGrant.bind(store);
    vi.spyOn(store, 'applyGrant').mockImplementation((org, id, amount, expires, memo) => {
      memos.push(memo);
      return original(org, id, amount, expires, memo);
    });
    return { wallet: new PrepaidWallet(store), memos };
  }

  it('defaults to a campaign grant with the unchanged ledger description', async () => {
    const { wallet, memos } = spyingWallet();
    await wallet.grant('org', 'campaign:r1', 5, inThirtyDays());

    expect(memos[0]).toMatchObject({
      kind: 'grant',
      idempotencyKey: 'grant:campaign:r1',
      description: 'promotional credit grant (campaign)',
      grantSource: 'campaign',
    });
  });

  it('carries a subscription source with its own description', async () => {
    const { wallet, memos } = spyingWallet();
    await wallet.grant('org', 'subscription:sub_1:1', 5, inThirtyDays(), 'subscription');

    expect(memos[0]).toMatchObject({
      kind: 'grant',
      idempotencyKey: 'grant:subscription:sub_1:1',
      description: 'subscription included credit grant',
      grantSource: 'subscription',
    });
  });
});

describe('PrismaBalanceStore.applyGrant · wallet_grants.source', () => {
  it("writes 'campaign' for a default grant", async () => {
    const wallet = new PrepaidWallet(new PrismaBalanceStore());
    const result = await wallet.grant('org-1', 'campaign:r1', 5, inThirtyDays());

    expect(result).toEqual({ balanceUsd: 5, applied: true });
    expect(insertedGrant().values).toContain('campaign');
    expect(insertedGrant().values).not.toContain('subscription');
  });

  it("writes 'subscription' for an included-credit grant", async () => {
    const wallet = new PrepaidWallet(new PrismaBalanceStore());
    await wallet.grant('org-1', 'subscription:sub_1:1', 5, inThirtyDays(), 'subscription');

    expect(insertedGrant().values).toContain('subscription');
    expect(insertedGrant().values).not.toContain('campaign');
    expect(insertedLedgerRow().values).toContain('subscription included credit grant');
    expect(insertedLedgerRow().values).toContain('grant:subscription:sub_1:1');
  });

  it("falls back to 'campaign' when a memo names no source", async () => {
    await new PrismaBalanceStore().applyGrant('org-1', 'campaign:r2', 5, inThirtyDays(), {
      kind: 'grant',
      idempotencyKey: 'grant:campaign:r2',
    });

    expect(insertedGrant().values).toContain('campaign');
  });
});
