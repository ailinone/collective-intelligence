// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Partition retention planner (R1-48): which monthly partitions of a log table are
 * past retention, and what is refused. Pure logic; the CLI around it needs a real
 * database and is an operator tool.
 */

import { describe, expect, it } from 'vitest';
import {
  MIN_KEEP_DAYS,
  PARTITION_QUERY,
  parseArgs,
  parseRangeBound,
  planPartitionPurge,
  quoteIdentifier,
  statementsFor,
  type PartitionRow,
} from '../../../scripts/retention/purge-log-partitions';

const month = (year: number, m: number): PartitionRow => {
  const next = m === 12 ? [year + 1, 1] : [year, m + 1];
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    name: `request_logs_${year}_${pad(m)}`,
    bound: `FOR VALUES FROM ('${year}-${pad(m)}-01 00:00:00+00') TO ('${next[0]}-${pad(next[1])}-01 00:00:00+00')`,
  };
};

const NOW = new Date('2026-11-27T12:00:00Z');

describe('parseRangeBound', () => {
  it('reads timestamptz and plain timestamp bounds as UTC', () => {
    expect(
      parseRangeBound("FOR VALUES FROM ('2026-04-01 00:00:00+00') TO ('2026-05-01 00:00:00+00')")
    ).toEqual({ from: new Date('2026-04-01T00:00:00Z'), to: new Date('2026-05-01T00:00:00Z') });
    expect(
      parseRangeBound("FOR VALUES FROM ('2026-04-01 00:00:00') TO ('2026-05-01 00:00:00')")
    ).toEqual({ from: new Date('2026-04-01T00:00:00Z'), to: new Date('2026-05-01T00:00:00Z') });
  });

  it('does not understand a DEFAULT partition or a list partition', () => {
    expect(parseRangeBound('DEFAULT')).toBeNull();
    expect(parseRangeBound("FOR VALUES IN ('a')")).toBeNull();
  });
});

describe('planPartitionPurge', () => {
  const partitions = [
    month(2026, 4),
    month(2026, 7),
    month(2026, 8),
    month(2026, 9),
    month(2026, 10),
    month(2026, 11),
  ];

  it('drops only partitions that end before the retention cutoff', () => {
    const plan = planPartitionPurge(partitions, { table: 'request_logs', keepDays: 90, now: NOW });
    // cutoff = 2026-08-29: July ends 2026-08-01 (past), August ends 2026-09-01 (holds rows in window).
    expect(plan.drop.map((p) => p.name)).toEqual(['request_logs_2026_04', 'request_logs_2026_07']);
    expect(plan.keep.map((p) => p.name)).toEqual([
      'request_logs_2026_08',
      'request_logs_2026_09',
      'request_logs_2026_10',
      'request_logs_2026_11',
    ]);
  });

  it('never drops the partition that holds today', () => {
    const plan = planPartitionPurge([month(2026, 11)], {
      table: 'request_logs',
      keepDays: MIN_KEEP_DAYS,
      now: NOW,
    });
    expect(plan.drop).toEqual([]);
  });

  it('leaves alone anything it does not recognise, and says why', () => {
    const plan = planPartitionPurge(
      [
        { name: 'request_logs_default', bound: 'DEFAULT' },
        { name: 'request_logs_2026_04_backup', bound: month(2026, 4).bound },
        { name: 'request_logs_2026_05', bound: 'FOR VALUES IN (1)' },
        month(2026, 4),
      ],
      { table: 'request_logs', keepDays: 90, now: NOW }
    );
    expect(plan.drop.map((p) => p.name)).toEqual(['request_logs_2026_04']);
    expect(plan.skipped.map((s) => s.name).sort()).toEqual([
      'request_logs_2026_04_backup',
      'request_logs_2026_05',
      'request_logs_default',
    ]);
  });

  it('refuses a retention shorter than the floor and a table that is not allow-listed', () => {
    expect(() =>
      planPartitionPurge(partitions, { table: 'request_logs', keepDays: 7, now: NOW })
    ).toThrow(/at least 30/);
    expect(() =>
      planPartitionPurge(partitions, { table: 'request_logs', keepDays: Number.NaN, now: NOW })
    ).toThrow();
    expect(() =>
      planPartitionPurge(partitions, { table: 'users' as never, keepDays: 90, now: NOW })
    ).toThrow(/not allow-listed/);
  });
});

describe('statements', () => {
  it('detaches concurrently and then drops, one statement each', () => {
    expect(statementsFor('request_logs', 'request_logs_2026_04')).toEqual([
      'ALTER TABLE "request_logs" DETACH PARTITION "request_logs_2026_04" CONCURRENTLY',
      'DROP TABLE "request_logs_2026_04"',
    ]);
  });

  it('refuses an identifier that is not a plain lower-case name', () => {
    expect(() => quoteIdentifier('request_logs_2026_04"; DROP TABLE users; --')).toThrow();
    expect(() => statementsFor('request_logs', 'Request_Logs')).toThrow();
  });

  it('lists partitions of the public schema by parent name', () => {
    expect(PARTITION_QUERY).toMatch(/p\.relname = \$1/);
    expect(PARTITION_QUERY).toMatch(/'public'::regnamespace/);
  });
});

describe('parseArgs', () => {
  it('is a dry run unless --execute is passed', () => {
    expect(parseArgs([], {})).toEqual({
      table: 'request_logs',
      keepDays: 90,
      execute: false,
      archived: false,
    });
    expect(parseArgs(['--execute', '--archived', '--keep-days', '120'], {})).toMatchObject({
      keepDays: 120,
      execute: true,
      archived: true,
    });
  });

  it('takes the retention from the same variable the retention job uses', () => {
    expect(parseArgs([], { REQUEST_LOG_RETENTION_DAYS: '45' }).keepDays).toBe(45);
  });

  it('rejects a table that is not allow-listed', () => {
    expect(() => parseArgs(['--table', 'users'], {})).toThrow(/must be one of/);
  });
});
