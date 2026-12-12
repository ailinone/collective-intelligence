// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The test bootstrap drops the `public` schema of the database it is pointed at (tests/utils/test-environment.ts).
 * That is only safe on a database made for tests. This guard refuses any other (R1-22, TE151-F01): the name must
 * end in `_test` (the Testcontainers database `ailin_dev_test`, the docker-compose one), or the operator must
 * confirm the exact name in TEST_DATABASE_RESET_CONFIRM.
 */

export function databaseNameOf(connectionUrl: string): string {
  try {
    return decodeURIComponent(new URL(connectionUrl).pathname.replace(/^\//, ''));
  } catch {
    return '';
  }
}

export function isDisposableDatabase(connectionUrl: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const name = databaseNameOf(connectionUrl);
  if (name === '') return false;
  if (/(?:^|[_-])test$/i.test(name)) return true;
  return env.TEST_DATABASE_RESET_CONFIRM === name;
}

/** Throws, naming the database and the way out, unless it is safe to drop its schema. */
export function assertDisposableDatabase(connectionUrl: string, env: Readonly<Record<string, string | undefined>> = process.env): void {
  if (isDisposableDatabase(connectionUrl, env)) return;
  const name = databaseNameOf(connectionUrl) || '(no database name)';
  throw new Error(
    `Refusing to drop the schema of database "${name}": the test bootstrap only resets a database whose name ends in "_test". ` +
      `Point DATABASE_URL at a test database, or set TEST_DATABASE_RESET_CONFIRM=${name} if this database really is disposable.`
  );
}
