// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * schema.prisma <-> prisma/migrations table parity (2026-11).
 *
 * The wallet tables (wallet_hold, wallet_failed_debit, wallet_grants) and
 * credit_transaction.idempotency_key shipped as raw-SQL migrations "ahead of a
 * client regen" and stayed undeclared in schema.prisma for almost five months:
 * `prisma migrate dev` / `db pull` proposed DROPping money tables, and nothing
 * in CI noticed. This hermetic test reads both sources from disk (no DB) and
 * fails when a migration creates a table the schema does not declare.
 *
 * KNOWN_SQL_ONLY_TABLES lists the pre-existing, deliberate exceptions (raw-SQL
 * subsystems, partition children, C3 validation infra). The list is checked in
 * BOTH directions: a new undeclared table fails, and declaring one of these
 * without removing it from the list also fails, so the allowlist can only
 * shrink honestly.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PRISMA_DIR = resolve(__dirname, '../../../prisma');

const KNOWN_SQL_ONLY_TABLES: ReadonlySet<string> = new Set([
  // request_logs partitioning (20251229120000): partitioned parent kept SQL-only.
  'request_logs_partitioned',
  // C3 validation infrastructure (20260411000000): raw-SQL analytics tables.
  'learning_snapshots',
  'diversity_measurements',
  'calibration_annotations',
  'reward_hacking_events',
  // Broadcast (20260417150110): partitioned tables + default partitions.
  'broadcast_processed_trace',
  'broadcast_processed_trace_default',
  'routing_event',
  'routing_event_default',
  // Capability ontology / HCRA (20260420003552): raw-SQL + pgvector.
  'capability_ontology',
  'model_capability_assertions',
  // Content capture policy (20261128200000, R1-39): read and written with raw SQL by
  // services/privacy/content-capture-policy.ts, like the training-consent tables.
  'content_capture_policy',
  'api_key_content_policy',
  // Durable agent runtime (20261128230000, R3-02): append-only event log and run leases, read
  // and written with raw SQL (fenced inserts, CAS leases) by core/agents/durable/agent-run-store.ts.
  'agent_run_events',
  'agent_run_leases',
  // Agent memory (20261128231000, R3-12): scoped rows with provenance, read and written with raw
  // SQL by core/agents/memory/agent-memory-store.ts.
  'agent_memories',
  // Agent tool policy (20261129000000, R3-10, R3-09): signed receipts and human approvals of tool
  // calls, raw SQL in core/agents/policy/pg-receipt-store.ts and core/agents/approvals/approval-store.ts.
  'agent_tool_receipts',
  'agent_run_approvals',
  // Organization MCP servers (20261129010000, R3-09): raw SQL in core/mcp/mcp-server-store.ts.
  'organization_mcp_servers',
  'organization_mcp_tools',
]);

/** SQL artifacts that are not real tables (placeholder rows, parse noise). */
const IGNORED_NAMES: ReadonlySet<string> = new Set(['_prisma_placeholder', 'IF']);

function snakeCase(name: string): string {
  return name.replace(/(?<!^)(?=[A-Z])/g, '_').toLowerCase();
}

function tablesCreatedByMigrations(): Map<string, string> {
  const migrationsDir = join(PRISMA_DIR, 'migrations');
  const created = new Map<string, string>();
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const dir of dirs) {
    let sql: string;
    try {
      sql = readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8');
    } catch {
      continue;
    }
    for (const m of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+"?([A-Za-z_]\w*)"?/g)) {
      if (!created.has(m[1])) created.set(m[1], dir);
    }
    for (const m of sql.matchAll(/DROP TABLE(?: IF EXISTS)?\s+"?([A-Za-z_]\w*)"?/g)) {
      created.delete(m[1]);
    }
  }
  for (const name of IGNORED_NAMES) created.delete(name);
  return created;
}

function tablesDeclaredBySchema(): Set<string> {
  const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
  const declared = new Set<string>();
  for (const m of schema.matchAll(/@@map\("([^"]+)"\)/g)) declared.add(m[1]);
  for (const m of schema.matchAll(/^model\s+(\w+)/gm)) {
    declared.add(m[1]);
    declared.add(snakeCase(m[1]));
  }
  return declared;
}

describe('schema.prisma declares every table the migrations create', () => {
  const created = tablesCreatedByMigrations();
  const declared = tablesDeclaredBySchema();

  it('parses a plausible number of tables from both sources', () => {
    expect(created.size).toBeGreaterThan(50);
    expect(declared.size).toBeGreaterThan(100);
  });

  it('has no undeclared table outside the documented SQL-only allowlist', () => {
    const undeclared = [...created.entries()]
      .filter(([table]) => !declared.has(table) && !declared.has(table.toLowerCase()))
      .filter(([table]) => !KNOWN_SQL_ONLY_TABLES.has(table))
      .map(([table, migration]) => `${table} (created by ${migration})`);
    expect(
      undeclared,
      'migration creates a table that schema.prisma does not declare; add the model (with @@map) or, for a deliberate raw-SQL table, extend KNOWN_SQL_ONLY_TABLES with a reason'
    ).toEqual([]);
  });

  it('declares the wallet money tables that were undeclared until 2026-11', () => {
    for (const table of ['wallet_hold', 'wallet_failed_debit', 'wallet_grants']) {
      expect(declared.has(table), `${table} must be declared in schema.prisma`).toBe(true);
    }
    const schema = readFileSync(join(PRISMA_DIR, 'schema.prisma'), 'utf8');
    expect(schema).toMatch(/idempotencyKey\s+String\?\s+@map\("idempotency_key"\)/);
  });

  it('keeps the allowlist honest: every listed table is really still SQL-only', () => {
    const stale = [...KNOWN_SQL_ONLY_TABLES].filter(
      (table) => declared.has(table) || !created.has(table)
    );
    expect(
      stale,
      'these allowlisted tables are now declared in schema.prisma (or no longer created by any migration); remove them from KNOWN_SQL_ONLY_TABLES'
    ).toEqual([]);
  });
});
