// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The test bootstrap may drop the public schema only of a database made for tests (R1-22, TE151-F01).
 * The database names below are the ones this repository uses: the Testcontainers and docker-compose test
 * database, and the development default that the audit showed would have been wiped.
 */

import { describe, expect, it } from 'vitest';
import { assertDisposableDatabase, databaseNameOf, isDisposableDatabase } from './disposable-database';

const url = (database: string): string => `postgresql://user:pass@localhost:5433/${database}`;

describe('disposable test database guard', () => {
  it('reads the database name of a connection URL', () => {
    expect(databaseNameOf(url('ailin_dev_test'))).toBe('ailin_dev_test');
    expect(databaseNameOf('postgresql://u:p@h:5432/db?sslmode=require')).toBe('db');
    expect(databaseNameOf('not a url')).toBe('');
    expect(databaseNameOf('postgresql://u:p@h:5432')).toBe('');
  });

  it('accepts the databases made for tests', () => {
    for (const name of ['ailin_dev_test', 'ci_test', 'app-test', 'test']) expect(isDisposableDatabase(url(name), {}), name).toBe(true);
  });

  it('refuses the development default and anything else, which the bootstrap used to wipe', () => {
    for (const name of ['ailin_dev', 'ailin', 'postgres', 'production', 'latest_testing', 'contest']) expect(isDisposableDatabase(url(name), {}), name).toBe(false);
    expect(isDisposableDatabase('postgresql://u:p@h:5432', {})).toBe(false);
  });

  it('lets the operator confirm one exact name, and only that one', () => {
    expect(isDisposableDatabase(url('ailin_dev'), { TEST_DATABASE_RESET_CONFIRM: 'ailin_dev' })).toBe(true);
    expect(isDisposableDatabase(url('ailin_prod'), { TEST_DATABASE_RESET_CONFIRM: 'ailin_dev' })).toBe(false);
    expect(isDisposableDatabase(url('ailin_dev'), { TEST_DATABASE_RESET_CONFIRM: '' })).toBe(false);
  });

  it('throws before any query, naming the database and the way out', () => {
    expect(() => assertDisposableDatabase(url('ailin_dev'), {})).toThrow(/Refusing to drop the schema of database "ailin_dev".*TEST_DATABASE_RESET_CONFIRM=ailin_dev/);
    expect(() => assertDisposableDatabase('garbage', {})).toThrow('(no database name)');
    expect(() => assertDisposableDatabase(url('ailin_dev_test'), {})).not.toThrow();
  });
});
