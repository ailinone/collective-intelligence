// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-08 against a real Postgres: the BYOK tables, rotation under the one-active index, the
 * organization filter, the audit trail, and a blob copied to another tenant's row failing by AAD.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ByokCredentialService } from '../byok-credential-service';
import { postgresCredentialStore } from '../credential-store';
import { LocalTestKekProvider } from '../kek-provider';

const PREFIX = `byok-it-${randomUUID().slice(0, 8)}`;
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ON = { BYOK_KEK_PROVIDER: 'local-test', BYOK_CACHE_TTL_MS: '0' } as NodeJS.ProcessEnv;
const kek = new LocalTestKekProvider(randomBytes(32), 'local-test-kek-v1', {} as NodeJS.ProcessEnv);
const service = new ByokCredentialService(postgresCredentialStore, () => kek, ON);
const secret = (label: string) => ['byok', label, randomUUID()].join('-');

let admin: Client;

describe('BYOK credential store (R4-08, real Postgres)', () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(
      `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $2, $2, now()), ($3, $4, $4, now())`,
      [ORG_A, `${PREFIX}-a`, ORG_B, `${PREFIX}-b`]
    );
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM organization_provider_credential_events WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await admin.query(`DELETE FROM organization_provider_credentials WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await admin.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await admin.end();
  });

  it('stores, rotates and revokes with one active version and an audit row per change', async () => {
    const first = secret('v1');
    const second = secret('v2');
    await service.put(ORG_A, 'openai', first, 'user-a', 'req-1');
    expect(await service.resolve(ORG_A, 'openai')).toMatchObject({ kind: 'tenant', secret: first, version: 1 });
    await service.put(ORG_A, 'openai', second, 'user-a', 'req-2');
    expect(await service.resolve(ORG_A, 'openai')).toMatchObject({ kind: 'tenant', secret: second, version: 2 });

    const rows = await admin.query(
      `SELECT version, status, encode(ciphertext, 'escape') AS c FROM organization_provider_credentials
        WHERE organization_id = $1 ORDER BY version`,
      [ORG_A]
    );
    expect(rows.rows.map((r: { status: string }) => r.status)).toEqual(['superseded', 'active']);
    expect(JSON.stringify(rows.rows)).not.toContain(first);

    expect(await service.revoke(ORG_A, 'openai', 'user-a', 'req-3')).toBe(true);
    expect(await service.resolve(ORG_A, 'openai')).toEqual({ kind: 'platform' });
    const events = await admin.query(
      `SELECT action FROM organization_provider_credential_events WHERE organization_id = $1 ORDER BY created_at, action`,
      [ORG_A]
    );
    expect(events.rows.map((r: { action: string }) => r.action).sort()).toEqual(['created', 'revoked', 'rotated']);
  });

  it("another organization does not see the tenant's credential (positive control first)", async () => {
    await service.put(ORG_A, 'anthropic', secret('a'), null, null);
    expect((await service.resolve(ORG_A, 'anthropic')).kind).toBe('tenant');
    expect(await service.resolve(ORG_B, 'anthropic')).toEqual({ kind: 'platform' });
    expect(await service.list(ORG_B)).toEqual([]);
  });

  it("a blob copied into another tenant's row fails by AAD and that provider fails closed", async () => {
    await service.put(ORG_A, 'mistral', secret('a'), null, null);
    await admin.query(
      `INSERT INTO organization_provider_credentials
         (id, organization_id, provider, version, status, ciphertext, iv, auth_tag, wrapped_dek, kek_provider, kek_key_id, fingerprint)
       SELECT $1, $2, provider, version, 'active', ciphertext, iv, auth_tag, wrapped_dek, kek_provider, kek_key_id, fingerprint
         FROM organization_provider_credentials WHERE organization_id = $3 AND provider = 'mistral' AND status = 'active'`,
      [randomUUID(), ORG_B, ORG_A]
    );
    expect(await service.resolve(ORG_B, 'mistral')).toEqual({ kind: 'unavailable' });
    expect((await service.resolve(ORG_A, 'mistral')).kind).toBe('tenant');
    const failures = await admin.query(
      `SELECT count(*)::int AS n FROM organization_provider_credential_events WHERE organization_id = $1 AND action = 'open_failed'`,
      [ORG_B]
    );
    expect(failures.rows[0].n).toBe(1);
  });

  it('the one-active index rejects a second active version written behind the service', async () => {
    await service.put(ORG_A, 'deepseek', secret('a'), null, null);
    await expect(
      admin.query(
        `INSERT INTO organization_provider_credentials
           (id, organization_id, provider, version, status, ciphertext, iv, auth_tag, wrapped_dek, kek_provider, kek_key_id, fingerprint)
         VALUES ($1, $2, 'deepseek', 99, 'active', '\\x00', '\\x00', '\\x00', '\\x00', 'local-test', 'k', 'f')`,
        [randomUUID(), ORG_A]
      )
    ).rejects.toThrow(/organization_provider_credentials_one_active/);
  });

  it('concurrent rotations never produce two versions with the same number', async () => {
    await Promise.all([1, 2, 3, 4].map((n) => service.put(ORG_A, 'cohere', secret(`c${n}`), null, null)));
    const rows = await admin.query(
      `SELECT version, status FROM organization_provider_credentials WHERE organization_id = $1 AND provider = 'cohere' ORDER BY version`,
      [ORG_A]
    );
    expect(rows.rows.map((r: { version: number }) => r.version)).toEqual([1, 2, 3, 4]);
    expect(rows.rows.filter((r: { status: string }) => r.status === 'active')).toHaveLength(1);
  });
});
