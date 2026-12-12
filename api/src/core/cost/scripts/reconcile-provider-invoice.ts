// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Compares the cost the gateway computed for provider calls with the provider's invoice (R1-06).
 *
 *   pnpm exec tsx src/core/cost/scripts/reconcile-provider-invoice.ts \
 *     --ledger <api log, JSON lines, PROVIDER_CALL_COST_LOG=on> \
 *     --invoice <cost export, CSV> \
 *     [--provider anthropic]                  only this provider's calls; also the provider of
 *                                             invoice rows when the export has no provider column
 *     [--column day=Date --column model=Model --column cost_usd=Cost ...]
 *                                             names of the export's columns (defaults: date, provider,
 *                                             model, cost_usd, uncached_input_tokens,
 *                                             cache_read_input_tokens, cache_write_5m_input_tokens,
 *                                             cache_write_1h_input_tokens, output_tokens)
 *     [--alias claude-opus-5-5-latest=claude-opus-5-5]
 *     [--tolerance 0.02] [--min-cached-calls 1000] [--json]
 *
 * Exit status: 0 when every (day, model) group and the total are within the tolerance, nothing is
 * unmatched and the sample has enough cached calls; 1 otherwise; 2 on bad input.
 */

import { readFileSync } from 'node:fs';
import {
  DEFAULT_INVOICE_COLUMNS,
  parseInvoice,
  parseLedger,
  reconcile,
  type InvoiceColumns,
  type ReconciliationReport,
} from '../invoice-reconciliation';

export interface CliArgs {
  ledger: string;
  invoice: string;
  provider?: string;
  columns: Record<string, string>;
  aliases: Record<string, string>;
  tolerance?: number;
  minCachedCalls?: number;
  json: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { ledger: '', invoice: '', columns: {}, aliases: {}, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    const pair = (raw: string): [string, string] => {
      const at = raw.indexOf('=');
      if (at <= 0) throw new Error(`${flag} expects name=value, got ${raw}`);
      return [raw.slice(0, at), raw.slice(at + 1)];
    };
    if (flag === '--ledger') args.ledger = value();
    else if (flag === '--invoice') args.invoice = value();
    else if (flag === '--provider') args.provider = value();
    else if (flag === '--column') {
      const [ours, theirs] = pair(value());
      args.columns[ours] = theirs;
    } else if (flag === '--alias') {
      const [from, to] = pair(value());
      args.aliases[from] = to;
    } else if (flag === '--tolerance') args.tolerance = Number(value());
    else if (flag === '--min-cached-calls') args.minCachedCalls = Number(value());
    else if (flag === '--json') args.json = true;
    else throw new Error(`unknown argument ${flag}`);
  }
  if (!args.ledger || !args.invoice) throw new Error('--ledger and --invoice are required');
  return args;
}

export function runReconciliation(args: CliArgs, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): ReconciliationReport {
  const columns = { ...DEFAULT_INVOICE_COLUMNS, ...args.columns } as InvoiceColumns;
  const ledger = parseLedger(read(args.ledger));
  const invoice = parseInvoice(read(args.invoice), columns, args.provider);
  return reconcile(ledger, invoice, {
    tolerance: args.tolerance,
    minCachedCalls: args.minCachedCalls,
    modelAliases: args.aliases,
    providers: args.provider ? [args.provider] : undefined,
  });
}

export function formatReport(report: ReconciliationReport): string {
  const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(2)}%`);
  const lines = [
    `calls ${report.calls} (with cache ${report.cachedCalls}, required ${report.minCachedCalls})`,
    `computed ${report.computedUsd.toFixed(6)} USD, invoiced ${report.invoicedUsd.toFixed(6)} USD, divergence ${pct(report.totalDivergence)} (tolerance ${pct(report.tolerance)})`,
    ...report.groups.map((g) => `  ${g.withinTolerance ? 'ok  ' : 'FAIL'} ${g.key} calls=${g.calls} computed=${g.computedUsd.toFixed(6)} invoiced=${g.invoicedUsd?.toFixed(6) ?? '-'} ${pct(g.divergence)}`),
    ...report.unmatchedInvoice.map((key) => `  FAIL ${key} invoiced, not in the ledger`),
    report.pass ? 'PASS' : `FAIL\n${report.reasons.map((r) => `  - ${r}`).join('\n')}`,
  ];
  return lines.join('\n');
}

function main(): void {
  let args: CliArgs;
  let report: ReconciliationReport;
  try {
    args = parseArgs(process.argv.slice(2));
    report = runReconciliation(args);
  } catch (error) {
    process.stderr.write(`reconcile-provider-invoice: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  process.stdout.write(`${args.json ? JSON.stringify(report, null, 2) : formatReport(report)}\n`);
  process.exit(report.pass ? 0 : 1);
}

if (process.argv[1] && /reconcile-provider-invoice\.ts$/.test(process.argv[1])) main();
