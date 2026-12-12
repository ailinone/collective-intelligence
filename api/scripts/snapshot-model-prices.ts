// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Price snapshot for experiment cost accounting (A07 blocker B3).
 *
 * Freezes the live model-catalog pricing into a versioned JSON artifact so an
 * experiment can later recompute costs under the exact prices that were
 * current when it ran (audit requirement: "custos com preço vigente auditado;
 * quando preço em metadado não for confiável, tratar custo como UNVERIFIED").
 *
 * Read-only against the configured database (the same `Model` rows the
 * runtime's catalog cache is built from). Never calls providers, never
 * writes to the DB. Output: reports/experiments/a07-price-snapshot-<UTC>.json
 *
 * Usage:
 *   pnpm -C api exec tsx scripts/snapshot-model-prices.ts [--out <dir>]
 *
 * Artifact contract (v1):
 *   {
 *     schema: "a07-price-snapshot/v1",
 *     captured_at_utc, ci_commit, catalog_rows,
 *     rows: [{ provider_id, model_id, name, status, context_window,
 *              input_cost_per_1k_usd, output_cost_per_1k_usd,
 *              last_synced_at, zero_price: boolean }]
 *   }
 *
 * `zero_price` flags rows whose catalog price is 0/absent — those costs must
 * be reported as UNVERIFIED (not "free") in any experiment that uses them.
 */

import { PrismaClient } from '@prisma/client';
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const prisma = new PrismaClient();

function gitCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function outDirFromArgs(): string {
  const i = process.argv.indexOf('--out');
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : 'reports/experiments';
}

async function main(): Promise<void> {
  const models = await prisma.model.findMany({
    select: {
      providerId: true,
      id: true,
      name: true,
      status: true,
      contextWindow: true,
      inputCostPer1k: true,
      outputCostPer1k: true,
      lastSyncedAt: true,
    },
    orderBy: [{ providerId: 'asc' }, { id: 'asc' }],
  });

  const rows = models.map((m) => {
    const input = Number(m.inputCostPer1k);
    const output = Number(m.outputCostPer1k);
    return {
      provider_id: m.providerId,
      model_id: m.id,
      name: m.name,
      status: m.status,
      context_window: m.contextWindow,
      input_cost_per_1k_usd: Number.isFinite(input) ? input : null,
      output_cost_per_1k_usd: Number.isFinite(output) ? output : null,
      last_synced_at: m.lastSyncedAt ? m.lastSyncedAt.toISOString() : null,
      zero_price:
        !Number.isFinite(input) ||
        input === 0 ||
        !Number.isFinite(output) ||
        output === 0,
    };
  });

  const zeroCount = rows.filter((r) => r.zero_price).length;
  const artifact = {
    schema: 'a07-price-snapshot/v1',
    captured_at_utc: new Date().toISOString(),
    ci_commit: gitCommit(),
    catalog_rows: rows.length,
    zero_price_rows: zeroCount,
    rows,
  };

  const stamp = artifact.captured_at_utc.replace(/[:.]/g, '-');
  const dir = resolve(process.cwd(), outDirFromArgs());
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `a07-price-snapshot-${stamp}.json`);
  writeFileSync(path, JSON.stringify(artifact, null, 2) + '\n');

  console.log(`price snapshot: ${rows.length} rows (${zeroCount} zero-price → UNVERIFIED costs)`);
  console.log(path);
}

main()
  .catch((err) => {
    console.error('price snapshot failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
