// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Migration safety gate (R1-48).
 *
 * Every migration that is not in the baseline must pass scripts/lint-migrations.ts:
 * a CREATE INDEX without CONCURRENTLY, an unbatched backfill or DDL with no
 * lock_timeout stops writes (and the boot-time `migrate deploy`) for as long as
 * it runs on a big table. The same lint is run here against two real legacy
 * migrations to show it catches what it was written for, and against the
 * operator-applied files under prisma/pending/, which must pass it too.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  lintMigrationSql,
  lintMigrationsDir,
  readBaseline,
  splitStatements,
} from '../../../scripts/lint-migrations';

const API_ROOT = join(__dirname, '..', '..', '..');
const MIGRATIONS = join(API_ROOT, 'prisma', 'migrations');
const BASELINE = join(API_ROOT, 'scripts', 'migration-lint-baseline.txt');
const PENDING = join(API_ROOT, 'prisma', 'pending', 'request-logs');

const rules = (sql: string) => lintMigrationSql(sql, 'fixture').map((v) => v.rule);

describe('splitStatements', () => {
  it('ignores comments, quoted semicolons and dollar-quoted bodies', () => {
    const sql = `
      -- a comment; with a semicolon
      SELECT 'a;b';
      /* block; comment */
      DO $$ BEGIN PERFORM 1; PERFORM 2; END $$;
      SELECT 2
    `;
    expect(splitStatements(sql)).toEqual([
      "SELECT 'a;b'",
      'DO $$ BEGIN PERFORM 1; PERFORM 2; END $$',
      'SELECT 2',
    ]);
  });
});

describe('lintMigrationSql', () => {
  it('rejects CREATE INDEX without CONCURRENTLY on an existing table', () => {
    expect(rules(`SET lock_timeout = '5s'; CREATE INDEX "i" ON "invoices"("status");`)).toContain(
      'index-not-concurrent'
    );
  });

  it('accepts CREATE INDEX CONCURRENTLY alone in its migration', () => {
    expect(rules(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "i" ON "invoices"("status");`)).toEqual(
      []
    );
  });

  it('rejects CONCURRENTLY next to other statements', () => {
    expect(
      rules(`SET lock_timeout = '5s'; CREATE INDEX CONCURRENTLY "i" ON "invoices"("status");`)
    ).toContain('concurrent-not-alone');
  });

  it('accepts a plain index on a table the same migration creates', () => {
    expect(
      rules(`CREATE TABLE "fresh" ("id" int); CREATE INDEX "fresh_idx" ON "fresh"("id");`)
    ).toEqual([]);
  });

  it('requires lock_timeout for DDL on existing tables', () => {
    expect(rules(`ALTER TABLE "invoices" ADD COLUMN "x" text;`)).toContain('missing-lock-timeout');
    expect(
      rules(`SET LOCAL lock_timeout = '5s'; ALTER TABLE "invoices" ADD COLUMN "x" text;`)
    ).toEqual([]);
  });

  it('rejects ADD COLUMN NOT NULL without a default, accepts it with one', () => {
    const bare = `SET lock_timeout='5s'; ALTER TABLE "t" ADD COLUMN "c" integer NOT NULL;`;
    const withDefault = `SET lock_timeout='5s'; ALTER TABLE "t" ADD COLUMN "c" integer NOT NULL DEFAULT 0;`;
    expect(rules(bare)).toContain('add-column-not-null');
    expect(rules(withDefault)).toEqual([]);
  });

  it('rejects a type change, SET NOT NULL and an unvalidated constraint', () => {
    const header = `SET lock_timeout='5s';`;
    expect(rules(`${header} ALTER TABLE "t" ALTER COLUMN "c" TYPE bigint;`)).toContain(
      'alter-column-type'
    );
    expect(rules(`${header} ALTER TABLE "t" ALTER COLUMN "c" SET NOT NULL;`)).toContain(
      'set-not-null'
    );
    expect(
      rules(
        `${header} ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("o") REFERENCES "orgs"("id");`
      )
    ).toContain('constraint-not-validated');
    expect(
      rules(
        `${header} ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("o") REFERENCES "orgs"("id") NOT VALID;`
      )
    ).toEqual([]);
  });

  it('rejects an UPDATE or DELETE with no WHERE', () => {
    expect(rules(`SET lock_timeout='5s'; UPDATE "t" SET "c" = 1;`)).toContain('unbatched-backfill');
    expect(rules(`SET lock_timeout='5s'; UPDATE "t" SET "c" = 1 WHERE "id" < 10;`)).toEqual([]);
  });

  it('rejects DROP TABLE and DROP COLUMN unless the file says why it is safe', () => {
    const drop = `SET lock_timeout='5s'; DROP TABLE "old";`;
    expect(rules(drop)).toContain('destructive');
    expect(rules(`-- migration-lint: allow destructive archived and verified\n${drop}`)).toEqual(
      []
    );
    expect(rules(`SET lock_timeout='5s'; ALTER TABLE "t" DROP COLUMN "c";`)).toContain(
      'destructive'
    );
  });

  it('an allow directive needs a reason', () => {
    expect(
      rules(`-- migration-lint: allow destructive\nSET lock_timeout='5s'; DROP TABLE "old";`)
    ).toContain('destructive');
  });
});

describe('the migrations in the repository', () => {
  it('every migration added after the baseline passes the lint', () => {
    const violations = lintMigrationsDir(MIGRATIONS, BASELINE);
    expect(
      violations.map((v) => `${v.migration}: [${v.rule}] ${v.statement}`),
      'New migrations must be safe on a live database; see scripts/lint-migrations.ts'
    ).toEqual([]);
  });

  it('the baseline only names migrations that exist', () => {
    const existing = new Set(readdirSync(MIGRATIONS));
    for (const name of readBaseline(BASELINE)) expect(existing.has(name), name).toBe(true);
  });

  it('would have caught the unsafe pattern in real legacy migrations', () => {
    const cutover = readFileSync(
      join(MIGRATIONS, '20260414_billing_saga_and_partitioning', 'migration.sql'),
      'utf8'
    );
    expect(lintMigrationSql(cutover, 'cutover').map((v) => v.rule)).toContain(
      'index-not-concurrent'
    );

    const backfill = readFileSync(
      join(MIGRATIONS, '20260410_multi_provider_models', 'migration.sql'),
      'utf8'
    );
    expect(lintMigrationSql(backfill, 'backfill').map((v) => v.rule)).toContain(
      'unbatched-backfill'
    );
  });
});

describe('prisma/pending: operator-applied R1-48 files', () => {
  const drop = readFileSync(join(PENDING, '02_contract_drop_request_logs_old.sql'), 'utf8');

  it('are outside prisma/migrations, so migrate deploy (and the API boot) never applies them', () => {
    expect(existsSync(join(MIGRATIONS, 'pending'))).toBe(false);
    expect(PENDING.startsWith(MIGRATIONS)).toBe(false);
    expect(readdirSync(MIGRATIONS).some((name) => /drop_request_logs_old/.test(name))).toBe(false);
  });

  it('the contract migration passes the lint, with its justification on the record', () => {
    expect(lintMigrationSql(drop, 'drop_request_logs_old')).toEqual([]);
    const withoutReason = drop.replace(/^-- migration-lint:.*$/m, '');
    expect(lintMigrationSql(withoutReason, 'drop_request_logs_old').map((v) => v.rule)).toContain(
      'destructive'
    );
  });

  it('the contract migration aborts when rows inside the retention window remain', () => {
    expect(drop).toMatch(/lock_timeout/);
    expect(drop).toMatch(/RAISE EXCEPTION/);
    expect(drop).toMatch(/created_at >= now\(\) - interval '90 days'/);
    expect(drop.indexOf('RAISE EXCEPTION')).toBeLessThan(drop.indexOf('DROP TABLE IF EXISTS'));
  });

  it('the verify script is read-only', () => {
    const verify = readFileSync(join(PENDING, '01_verify_request_logs_old.sql'), 'utf8');
    const statements = splitStatements(verify).map((s) => s.trim().toUpperCase());
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) expect(statement.startsWith('SELECT')).toBe(true);
  });
});
