// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-08: BYOK credential lifecycle (store, rotate, revoke, open), per-tenant adapters, and the
 * guarantee that the credential never reaches a log line. The store is in memory here; the real
 * SQL and the tenant policy are exercised by the integration test.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logged: unknown[] = [];
vi.mock('@/utils/logger', () => {
  const sink = (...args: unknown[]) => {
    logged.push(args);
  };
  const child = () => ({ info: sink, warn: sink, error: sink, debug: sink, child });
  return { logger: { info: sink, warn: sink, error: sink, debug: sink, child } };
});

import { ByokCredentialService, ByokError } from '../byok-credential-service';
import type { CredentialStore, StoredCredential } from '../credential-store';
import { LocalTestKekProvider, type KekProvider } from '../kek-provider';
import { resolveTenantAdapter } from '../tenant-adapter';
import type { ProviderAdapter, ProviderConfig } from '@/providers/base/provider-adapter';

function memoryStore(): CredentialStore & { rows: StoredCredential[]; events: string[] } {
  const rows: StoredCredential[] = [];
  const events: string[] = [];
  return {
    rows,
    events,
    async rotate(organizationId, provider, _actor, _req, build, newId) {
      const version = Math.max(0, ...rows.filter((r) => r.organizationId === organizationId && r.provider === provider).map((r) => r.version)) + 1;
      const fresh = await build(newId, version);
      const previous = rows.find((r) => r.organizationId === organizationId && r.provider === provider && r.status === 'active');
      if (previous) previous.status = 'superseded';
      rows.push({ ...fresh.sealed, id: newId, organizationId, provider, version, status: 'active', fingerprint: fresh.fingerprint });
      events.push(previous ? 'rotated' : 'created');
      return { id: newId, version, previousId: previous?.id ?? null };
    },
    async findActive(organizationId, provider) {
      return rows.find((r) => r.organizationId === organizationId && r.provider === provider && r.status === 'active') ?? null;
    },
    async list(organizationId) {
      return rows
        .filter((r) => r.organizationId === organizationId)
        .map((r) => ({ id: r.id, provider: r.provider, version: r.version, status: r.status, fingerprint: r.fingerprint, kekProvider: r.kekProvider, createdBy: null, createdAt: new Date(0), supersededAt: null, revokedAt: null }));
    },
    async revoke(organizationId, provider) {
      const row = rows.find((r) => r.organizationId === organizationId && r.provider === provider && r.status === 'active');
      if (!row) return null;
      row.status = 'revoked';
      events.push('revoked');
      return row.id;
    },
    async recordEvent(_o, _c, _p, action) {
      events.push(action);
    },
  };
}

const ON = { BYOK_KEK_PROVIDER: 'local-test', BYOK_CACHE_TTL_MS: '0' } as NodeJS.ProcessEnv;
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const secretOf = (label: string) => ['byok', label, randomUUID()].join('-');

class FakeAdapter {
  constructor(readonly config: ProviderConfig) {}
  getName(): string {
    return 'openai';
  }
  /** Stands in for a provider call: reports which credential went on the wire. */
  async chatCompletion(): Promise<{ authorization: string; organization?: string }> {
    return { authorization: `Bearer ${this.config.apiKey}`, organization: this.config.organization };
  }
}

const PLATFORM_KEY = ['platform', 'synthetic', 'value'].join('-');
const shared = new FakeAdapter({ apiKey: PLATFORM_KEY, organization: 'platform-org', apiKeyPool: ['pool-a'] }) as unknown as ProviderAdapter;

let kek: KekProvider;
let store: ReturnType<typeof memoryStore>;
let service: ByokCredentialService;

beforeEach(() => {
  logged.length = 0;
  kek = new LocalTestKekProvider(randomBytes(32), 'local-test-kek-v1', {} as NodeJS.ProcessEnv);
  store = memoryStore();
  service = new ByokCredentialService(store, () => kek, ON);
});

describe('BYOK credential service (R4-08)', () => {
  it('off: every provider uses the platform key and nothing is read', async () => {
    const off = new ByokCredentialService(store, () => null, {} as NodeJS.ProcessEnv);
    const spy = vi.spyOn(store, 'findActive');
    expect(await off.resolve(ORG_A, 'openai')).toEqual({ kind: 'platform' });
    expect(spy).not.toHaveBeenCalled();
    await expect(off.put(ORG_A, 'openai', secretOf('x'), null, null)).rejects.toMatchObject({ code: 'byok_disabled' });
  });

  it('a request for the tenant uses the tenant credential; another tenant keeps the platform key', async () => {
    const secret = secretOf('a');
    await service.put(ORG_A, 'openai', secret, 'user-1', 'req-1');
    const adapterA = await resolveTenantAdapter(shared, ORG_A, service);
    const adapterB = await resolveTenantAdapter(shared, ORG_B, service);
    const wireA = await (adapterA as unknown as FakeAdapter).chatCompletion();
    const wireB = await (adapterB as unknown as FakeAdapter).chatCompletion();
    expect(wireA.authorization).toBe(`Bearer ${secret}`);
    expect(wireA.organization).toBeUndefined();
    expect((adapterA as unknown as FakeAdapter).config.apiKeyPool).toBeUndefined();
    expect(adapterB).toBe(shared);
    expect(wireB.authorization).toBe(`Bearer ${PLATFORM_KEY}`);
  });

  it('rotation makes the new version the one in use; revocation returns the provider to the platform key', async () => {
    const first = secretOf('v1');
    const second = secretOf('v2');
    expect((await service.put(ORG_A, 'openai', first, null, null)).rotated).toBe(false);
    const out = await service.put(ORG_A, 'openai', second, null, null);
    expect(out).toMatchObject({ version: 2, rotated: true });
    expect(await service.resolve(ORG_A, 'openai')).toMatchObject({ kind: 'tenant', secret: second, version: 2 });
    expect(store.rows.map((r) => r.status)).toEqual(['superseded', 'active']);
    expect(await service.revoke(ORG_A, 'openai', null, null)).toBe(true);
    expect(await resolveTenantAdapter(shared, ORG_A, service)).toBe(shared);
    expect(store.events).toEqual(['created', 'rotated', 'revoked']);
  });

  it("a row copied into another tenant fails by AAD and that provider fails closed, never the platform key", async () => {
    await service.put(ORG_A, 'openai', secretOf('a'), null, null);
    const stolen = store.rows[0];
    store.rows.push({ ...stolen, id: randomUUID(), organizationId: ORG_B });
    expect(await service.resolve(ORG_B, 'openai')).toEqual({ kind: 'unavailable' });
    expect(await resolveTenantAdapter(shared, ORG_B, service)).toBeNull();
    expect(store.events).toContain('open_failed');
    expect(await service.resolve(ORG_A, 'openai')).toMatchObject({ kind: 'tenant' });
  });

  it('a KEK outage after storing fails closed for that tenant and provider', async () => {
    await service.put(ORG_A, 'openai', secretOf('a'), null, null);
    const down = new ByokCredentialService(store, () => {
      throw new Error('kms down');
    }, ON);
    expect(await down.resolve(ORG_A, 'openai')).toEqual({ kind: 'unavailable' });
  });

  it('rejects unsupported providers and malformed credentials', async () => {
    await expect(service.put(ORG_A, 'openrouter', secretOf('a'), null, null)).rejects.toBeInstanceOf(ByokError);
    await expect(service.put(ORG_A, 'openai', 'has space inside', null, null)).rejects.toMatchObject({ code: 'invalid_credential' });
    expect(await service.resolve(ORG_A, 'openrouter')).toEqual({ kind: 'platform' });
  });

  it('the credential never appears in a log line, a listing or the stored row', async () => {
    const secret = secretOf('never-logged');
    await service.put(ORG_A, 'openai', secret, null, null);
    await service.resolve(ORG_A, 'openai');
    store.rows.push({ ...store.rows[0], id: randomUUID(), organizationId: ORG_B });
    await service.resolve(ORG_B, 'openai');
    const listing = await service.list(ORG_A);
    expect(logged.length).toBeGreaterThan(0);
    const everything = JSON.stringify({ logged, listing, rows: store.rows.map((r) => ({ ...r, ciphertext: r.ciphertext.toString('utf8') })) });
    expect(everything).not.toContain(secret);
  });
});

describe('engine wiring (R4-08)', () => {
  it('the adapter the engine hands to strategies goes through the tenant resolution', () => {
    const engine = readFileSync(resolve(__dirname, '../../../core/orchestration/orchestration-engine.ts'), 'utf8');
    expect(engine).toMatch(/resolveTenantAdapter\(result\.adapter, context\.organizationId\)/);
  });
});
