// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-38 against a real Postgres: the least-privilege role, row-level security and the tenancy
 * foreign keys; and R1-39's content capture policy tables.
 *
 * Applies prisma/manual/r1-38-least-privilege.sql (the file the owner runs by hand) on the test
 * database, then connects as ci_app and checks what the application would see.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/index.js';
import { prisma } from '@/database/client';
import { withSystemContext, withTenant } from '@/database/tenant-context';
import {
  contentCaptureDecisions,
  resetContentCapturePolicyCache,
} from '@/services/privacy/content-capture-policy';

const PREFIX = `rls-it-${randomUUID().slice(0, 8)}`;
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_C = randomUUID();
const ORG_D = randomUUID();
const USER_A = randomUUID();
const KEY_ZDR = randomUUID();
const KEY_PLAIN = randomUUID();
// Synthetic login secret for the test role only, assembled at run time.
const APP_SECRET = ['rls', 'test', randomUUID().slice(0, 12)].join('-');
const ON = { DB_TENANT_CONTEXT: 'on' } as NodeJS.ProcessEnv;

let admin: Client;
// Foreign keys this file adds: removed again in afterAll, because the integration files share
// one database and other suites insert rows with organization ids that have no organizations row.
let addedForeignKeys: Array<{ table: string; name: string }> = [];
let appPool: Pool;
let appPrisma: PrismaClient;

function appUrl(): string {
  const url = new URL(process.env.DATABASE_URL as string);
  url.username = 'ci_app';
  url.password = APP_SECRET;
  return url.toString();
}

describe('tenant row-level security (R1-38)', () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    const sql = readFileSync(join(process.cwd(), 'prisma', 'manual', 'r1-38-least-privilege.sql'), 'utf8');
    const fkQuery = `SELECT conrelid::regclass::text AS table, conname AS name FROM pg_constraint
                      WHERE contype = 'f' AND conname LIKE '%_organization_id_fkey'`;
    const before = new Set((await admin.query(fkQuery)).rows.map((r: { name: string }) => r.name));
    await admin.query(sql);
    addedForeignKeys = (await admin.query(fkQuery)).rows.filter((r: { name: string }) => !before.has(r.name));
    await admin.query(`ALTER ROLE ci_app LOGIN PASSWORD '${APP_SECRET}'`);

    await admin.query(
      `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $2, $3, now()), ($4, $5, $6, now())`,
      [ORG_A, `${PREFIX}-a`, `${PREFIX}-a`, ORG_B, `${PREFIX}-b`, `${PREFIX}-b`]
    );
    await admin.query(
      `INSERT INTO agents (id, organization_id, name, model) VALUES ($1, $2, 'a', 'm'), ($3, $4, 'b', 'm')`,
      [`${PREFIX}-agent-a`, ORG_A, `${PREFIX}-agent-b`, ORG_B]
    );

    appPool = new Pool({ connectionString: appUrl(), max: 2 });
    appPrisma = new PrismaClient({ adapter: new PrismaPg(appPool) });
  });

  afterAll(async () => {
    await appPrisma?.$disconnect().catch(() => undefined);
    await appPool?.end().catch(() => undefined);
    await admin.query(`DELETE FROM agents WHERE id LIKE $1`, [`${PREFIX}-%`]);
    await admin.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    for (const fk of addedForeignKeys) {
      await admin.query(`ALTER TABLE ${fk.table} DROP CONSTRAINT IF EXISTS "${fk.name}"`);
    }
    await admin.query(`ALTER ROLE ci_app NOLOGIN PASSWORD NULL`);
    await admin.end();
  });

  it('the application role is not a superuser and cannot bypass row-level security', async () => {
    const rows = await appPrisma.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it('the setup is real: the owner sees both tenants rows', async () => {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM agents WHERE id LIKE $1`, [`${PREFIX}-%`]);
    expect(rows[0].n).toBe(2);
  });

  it('a query without tenant context returns 0 rows', async () => {
    const rows = await appPrisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM agents WHERE id LIKE ${`${PREFIX}-%`}`;
    expect(rows).toEqual([]);
  });

  it('with the tenant context only that tenant is visible', async () => {
    const rows = await withTenant(
      appPrisma,
      ORG_A,
      (tx) => tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM agents WHERE id LIKE ${`${PREFIX}-%`}`,
      ON
    );
    expect(rows.map((r) => r.id)).toEqual([`${PREFIX}-agent-a`]);
  });

  it('the context does not leak to the next statement on the same pooled connection', async () => {
    await withTenant(appPrisma, ORG_A, (tx) => tx.$queryRaw`SELECT 1`, ON);
    const rows = await appPrisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM agents WHERE id LIKE ${`${PREFIX}-%`}`;
    expect(rows).toEqual([]);
  });

  it('a write for another tenant is refused', async () => {
    await expect(
      withTenant(
        appPrisma,
        ORG_A,
        (tx) => tx.$executeRaw`INSERT INTO agents (id, organization_id, name, model)
                               VALUES (${`${PREFIX}-agent-x`}, ${ORG_B}::uuid, 'x', 'm')`,
        ON
      )
    ).rejects.toThrow(/row-level security/i);
  });

  it('the system context sees every tenant', async () => {
    const rows = await withSystemContext(
      appPrisma,
      (tx) => tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM agents WHERE id LIKE ${`${PREFIX}-%`}`,
      ON
    );
    expect(rows[0].n).toBe(2);
  });

  it('the application role cannot run DDL', async () => {
    await expect(appPrisma.$executeRawUnsafe(`CREATE TABLE ${PREFIX.replace(/-/g, '_')}_x (id int)`)).rejects.toThrow(
      /permission denied/i
    );
  });

  it('the tenancy foreign key refuses an organization that does not exist', async () => {
    expect(addedForeignKeys.map((fk) => fk.table)).toContain('agents');
    await expect(
      admin.query(`INSERT INTO agents (id, organization_id, name, model) VALUES ($1, $2, 'o', 'm')`, [
        `${PREFIX}-orphan`,
        randomUUID(),
      ])
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('every table with an organization_id has a policy, except the documented exceptions', async () => {
    const { rows } = await admin.query(`
      SELECT c.table_name
        FROM information_schema.columns c
        JOIN pg_class k ON k.relname = c.table_name AND k.relnamespace = 'public'::regnamespace
       WHERE c.table_schema = 'public' AND c.column_name = 'organization_id'
         AND k.relkind IN ('r', 'p') AND NOT k.relispartition
         AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = k.oid AND p.polname = 'tenant_isolation')
       ORDER BY 1`);
    expect(rows.map((r: { table_name: string }) => r.table_name)).toEqual([
      'api_keys',
      'auth_login_challenges',
      'billing_plans',
      'credit_transaction',
      'organization_balance',
      'request_logs_old',
      'training_data_consent_events',
      'user_roles',
      'users',
      'wallet_failed_debit',
      'wallet_grants',
      'wallet_hold',
    ]);
  });
});

describe('content capture policy tables (R1-39)', () => {
  beforeAll(async () => {
    resetContentCapturePolicyCache();
    await prisma.$executeRawUnsafe(
      `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $2, $2, now()), ($3, $4, $4, now())`,
      ORG_C,
      `${PREFIX}-c`,
      ORG_D,
      `${PREFIX}-d`
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO users (id, email, name, password_hash, organization_id, updated_at)
       VALUES ($1, $2, 'u', 'not-a-hash', $3, now())`,
      USER_A,
      `${PREFIX}@users.invalid`,
      ORG_C
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO api_keys (id, name, key_hash, key_prefix, user_id, organization_id)
       VALUES ($1, 'zdr', $2, $3, $5, $6), ($4, 'plain', $7, $8, $5, $6)`,
      KEY_ZDR,
      `${PREFIX}-h1`,
      `${PREFIX}-p1`,
      KEY_PLAIN,
      USER_A,
      ORG_C,
      `${PREFIX}-h2`,
      `${PREFIX}-p2`
    );
  });

  afterAll(async () => {
    // Cascades to the users, keys and both policy tables.
    await prisma.$executeRawUnsafe(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [ORG_C, ORG_D]);
  });

  it('defaults to off, and opts in only with a legal basis', async () => {
    const env = {} as NodeJS.ProcessEnv;
    expect(await contentCaptureDecisions([{ organizationId: ORG_C, apiKeyId: KEY_PLAIN }], env, 1)).toEqual([false]);
    await expect(
      prisma.$executeRawUnsafe(`INSERT INTO content_capture_policy (organization_id, capture) VALUES ($1, 'on')`, ORG_C)
    ).rejects.toThrow();
    await prisma.$executeRawUnsafe(
      `INSERT INTO content_capture_policy (organization_id, capture, legal_basis_ref) VALUES ($1, 'on', 'dpa-test')`,
      ORG_C
    );
    await prisma.$executeRawUnsafe(`INSERT INTO api_key_content_policy (api_key_id) VALUES ($1)`, KEY_ZDR);
    resetContentCapturePolicyCache();
    expect(
      await contentCaptureDecisions(
        [
          { organizationId: ORG_C, apiKeyId: KEY_PLAIN },
          { organizationId: ORG_C, apiKeyId: KEY_ZDR },
          { organizationId: ORG_C, apiKeyUnknown: true },
          { organizationId: ORG_D, apiKeyId: KEY_PLAIN },
        ],
        env,
        2
      )
    ).toEqual([true, false, false, false]);
  });
});
