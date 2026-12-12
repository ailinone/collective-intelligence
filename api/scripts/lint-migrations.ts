// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Migration safety lint.
 *
 * `prisma migrate deploy` applies each migration as one multi-statement script
 * against a live database, and on boot it blocks the API from starting. A
 * migration that takes a long lock or rewrites a big table therefore stops
 * writes (and the rollout) for as long as it runs. This lint reads the SQL of
 * every migration that is NOT in the baseline (the ones that already shipped)
 * and rejects the patterns that cause that.
 *
 * Rules (id: what it rejects):
 *   index-not-concurrent         CREATE INDEX without CONCURRENTLY on an existing table
 *   concurrent-not-alone         CONCURRENTLY next to other statements (Postgres refuses it
 *                                inside the implicit transaction of a multi-statement script)
 *   missing-lock-timeout         DDL on existing tables with no `SET lock_timeout`
 *   add-column-not-null          ADD COLUMN ... NOT NULL with no DEFAULT (fails on a non-empty
 *                                table, or rewrites it)
 *   alter-column-type            ALTER COLUMN ... TYPE (rewrites the table)
 *   set-not-null                 ALTER COLUMN ... SET NOT NULL (scans the table under lock)
 *   constraint-not-validated     ADD FOREIGN KEY / CHECK without NOT VALID (scans under lock)
 *   unbatched-backfill           UPDATE or DELETE without WHERE inside a migration
 *   destructive                  DROP TABLE / DROP COLUMN
 *
 * A statement that is safe for a reason the lint cannot see opts out with a line
 * in the file: `-- migration-lint: allow <rule-id> <reason>`. The reason is
 * mandatory so the review sees it.
 *
 * Usage: `tsx scripts/lint-migrations.ts` (exit 1 on any violation).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type MigrationRule =
  | 'index-not-concurrent'
  | 'concurrent-not-alone'
  | 'missing-lock-timeout'
  | 'add-column-not-null'
  | 'alter-column-type'
  | 'set-not-null'
  | 'constraint-not-validated'
  | 'unbatched-backfill'
  | 'destructive';

export interface MigrationViolation {
  migration: string;
  rule: MigrationRule;
  statement: string;
  message: string;
}

const ALLOW_DIRECTIVE = /--\s*migration-lint:\s*allow[ \t]+([a-z-]+)[ \t]+(\S.*)$/gim;

/** Remove comments and split into statements, respecting quotes and dollar-quoted bodies. */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let i = 0;
  let dollarTag: string | null = null;

  while (i < sql.length) {
    const rest = sql.slice(i);

    if (dollarTag) {
      if (rest.startsWith(dollarTag)) {
        current += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
      } else {
        current += sql[i];
        i += 1;
      }
      continue;
    }

    const dollarOpen = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
    if (dollarOpen) {
      dollarTag = dollarOpen[0];
      current += dollarTag;
      i += dollarTag.length;
      continue;
    }
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      i += end === -1 ? rest.length : end;
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/');
      i += end === -1 ? rest.length : end + 2;
      continue;
    }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (sql[i] === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += sql[i];
    i += 1;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function normalize(statement: string): string {
  return statement.replace(/\s+/g, ' ').trim().toUpperCase();
}

function allowedRules(sql: string): Set<string> {
  const allowed = new Set<string>();
  for (const match of sql.matchAll(ALLOW_DIRECTIVE)) allowed.add(match[1].toLowerCase());
  return allowed;
}

function tablesCreatedHere(statements: string[]): Set<string> {
  const created = new Set<string>();
  for (const statement of statements) {
    const match = /^CREATE (?:UNLOGGED |TEMP(?:ORARY)? )?TABLE (?:IF NOT EXISTS )?([^\s(]+)/.exec(
      normalize(statement)
    );
    if (match) created.add(match[1].replace(/"/g, '').replace(/^PUBLIC\./, ''));
  }
  return created;
}

function targetTable(normalized: string): string {
  const match =
    /^(?:ALTER TABLE (?:ONLY )?(?:IF EXISTS )?|CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?[^\s]+ ON (?:ONLY )?|UPDATE (?:ONLY )?|DELETE FROM (?:ONLY )?)([^\s(]+)/.exec(
      normalized
    );
  return match ? match[1].replace(/"/g, '').replace(/^PUBLIC\./, '') : '';
}

/** Lint the SQL of one migration. */
export function lintMigrationSql(sql: string, migration: string): MigrationViolation[] {
  const statements = splitStatements(sql);
  const allowed = allowedRules(sql);
  const created = tablesCreatedHere(statements);
  const violations: MigrationViolation[] = [];

  const flag = (rule: MigrationRule, statement: string, message: string) => {
    if (allowed.has(rule)) return;
    violations.push({
      migration,
      rule,
      statement: statement.replace(/\s+/g, ' ').slice(0, 140),
      message,
    });
  };

  const isOnNewTable = (normalized: string) => created.has(targetTable(normalized));
  const hasConcurrently = statements.some((s) => /\bCONCURRENTLY\b/i.test(s));
  const hasLockTimeout = statements.some((s) => /^SET (LOCAL )?LOCK_TIMEOUT\b/i.test(normalize(s)));

  if (hasConcurrently && statements.length > 1) {
    flag(
      'concurrent-not-alone',
      statements.find((s) => /\bCONCURRENTLY\b/i.test(s)) ?? '',
      'CONCURRENTLY cannot run inside the transaction Postgres wraps around a multi-statement script: put it alone in its own migration'
    );
  }

  let touchesExistingTable = false;
  for (const statement of statements) {
    const n = normalize(statement);

    if (/^CREATE (UNIQUE )?INDEX\b/.test(n) && !/\bCONCURRENTLY\b/.test(n) && !isOnNewTable(n)) {
      flag(
        'index-not-concurrent',
        statement,
        'CREATE INDEX on an existing table blocks writes while it builds: use CREATE INDEX CONCURRENTLY, alone in its migration'
      );
      touchesExistingTable = true;
    }
    if (/^ALTER TABLE\b/.test(n) && !isOnNewTable(n)) {
      touchesExistingTable = true;
      if (/\bADD COLUMN\b/.test(n)) {
        const columns = n.split(/\bADD COLUMN (?:IF NOT EXISTS )?/).slice(1);
        for (const column of columns) {
          if (/\bNOT NULL\b/.test(column) && !/\bDEFAULT\b/.test(column)) {
            flag(
              'add-column-not-null',
              statement,
              'ADD COLUMN ... NOT NULL without DEFAULT fails on a non-empty table: add it nullable (or with a constant DEFAULT), backfill in batches, then enforce'
            );
          }
        }
      }
      if (/\bALTER COLUMN\b[^;]*\bTYPE\b/.test(n)) {
        flag(
          'alter-column-type',
          statement,
          'ALTER COLUMN ... TYPE rewrites the whole table under an exclusive lock: add a new column and migrate in batches'
        );
      }
      if (/\bALTER COLUMN\b[^;]*\bSET NOT NULL\b/.test(n)) {
        flag(
          'set-not-null',
          statement,
          'SET NOT NULL scans the table under lock: add a CHECK (col IS NOT NULL) NOT VALID, VALIDATE it, then SET NOT NULL'
        );
      }
      if (/\bADD (CONSTRAINT [^\s]+ )?(FOREIGN KEY|CHECK)\b/.test(n) && !/\bNOT VALID\b/.test(n)) {
        flag(
          'constraint-not-validated',
          statement,
          'Adding a FOREIGN KEY or CHECK scans the table under lock: add it NOT VALID and VALIDATE CONSTRAINT in a later migration'
        );
      }
      if (/\bDROP COLUMN\b/.test(n)) {
        flag(
          'destructive',
          statement,
          'DROP COLUMN loses data and breaks a still-running old version: ship the code that stops using it first, then drop in a later release'
        );
      }
    }
    if (/^DROP TABLE\b/.test(n)) {
      touchesExistingTable = true;
      flag(
        'destructive',
        statement,
        'DROP TABLE loses data: take and verify an archive first and record why it is safe'
      );
    }
    if (/^(UPDATE|DELETE FROM)\b/.test(n) && !/\bWHERE\b/.test(n) && !isOnNewTable(n)) {
      touchesExistingTable = true;
      flag(
        'unbatched-backfill',
        statement,
        'UPDATE/DELETE with no WHERE rewrites the whole table in one transaction: backfill in batches outside the migration'
      );
    }
  }

  const singleConcurrent = hasConcurrently && statements.length === 1;
  if (touchesExistingTable && !hasLockTimeout && !singleConcurrent) {
    flag(
      'missing-lock-timeout',
      statements.find((s) => /^(ALTER|CREATE|DROP|UPDATE|DELETE)/i.test(normalize(s))) ?? '',
      "DDL on an existing table must start with SET lock_timeout = '5s' (or SET LOCAL) so it fails fast instead of queueing behind long transactions and blocking everyone behind it"
    );
  }

  return violations;
}

/** Names of the migrations that already shipped (never linted). */
export function readBaseline(path: string): Set<string> {
  if (!existsSync(path)) return new Set();
  return new Set(
    readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
  );
}

/** Lint every migration directory that is not in the baseline. */
export function lintMigrationsDir(
  migrationsDir: string,
  baselinePath: string
): MigrationViolation[] {
  const baseline = readBaseline(baselinePath);
  const violations: MigrationViolation[] = [];
  for (const name of readdirSync(migrationsDir).sort()) {
    const dir = join(migrationsDir, name);
    if (!statSync(dir).isDirectory() || baseline.has(name)) continue;
    const file = join(dir, 'migration.sql');
    if (!existsSync(file)) continue;
    violations.push(...lintMigrationSql(readFileSync(file, 'utf8'), name));
  }
  return violations;
}

if (require.main === module) {
  const root = join(__dirname, '..');
  const found = lintMigrationsDir(
    join(root, 'prisma', 'migrations'),
    join(__dirname, 'migration-lint-baseline.txt')
  );
  for (const v of found) {
    console.error(`${v.migration}: [${v.rule}] ${v.message}\n    ${v.statement}`);
  }
  if (found.length > 0) {
    console.error(`\n${found.length} migration lint violation(s).`);
    process.exit(1);
  }
  console.log('Migration lint passed.');
}
