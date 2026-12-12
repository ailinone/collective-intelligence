// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-06: the invoice reconciliation harness, on synthetic data only. The invoice side is computed
 * here with the vendor's published arithmetic, independently of the gateway's code; the ledger side
 * with the gateway's own cost function. Real invoices are the owner's to run (see the script).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCsv, parseInvoice, parseLedger, reconcile } from '../invoice-reconciliation';
import { formatReport, parseArgs, runReconciliation } from '../scripts/reconcile-provider-invoice';
import { priceUsageByClass } from '@/providers/base/token-class-cost';
import type { Model, Usage } from '@/types';

const OPUS_55: Model = {
  id: 'claude-opus-5-5',
  providerId: 'anthropic',
  provider: 'anthropic',
  name: 'claude-opus-5-5',
  displayName: 'Claude Opus 5.5',
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  inputCostPer1k: 0.004,
  outputCostPer1k: 0.02,
  capabilities: ['chat'],
  performance: { latency: 1, throughput: 1, quality: 1, reliability: 1 } as Model['performance'],
  status: 'active',
};
const twoRate = (m: Model, i: number, o: number) => (i / 1000) * m.inputCostPer1k + (o / 1000) * m.outputCostPer1k;

/** Deterministic token mix: a cached prefix every call, a write every fifth, varying output. */
function usageOf(i: number): Usage {
  const cacheRead = 20_000 + (i % 7) * 1_000;
  const cacheWrite = i % 5 === 0 ? 3_000 : 0;
  const uncached = 200 + (i % 11) * 10;
  const output = 300 + (i % 13) * 25;
  return {
    prompt_tokens: cacheRead + cacheWrite + uncached,
    completion_tokens: output,
    total_tokens: cacheRead + cacheWrite + uncached + output,
    prompt_tokens_details: { cached_tokens: cacheRead, cache_creation_tokens: cacheWrite, cache_creation_1h_tokens: 0 },
  };
}

/** The vendor's arithmetic, written out: $4 in, $20 out, $0.20 cache read, $5 5-minute write, per 1M. */
function vendorCost(u: Usage): number {
  const read = u.prompt_tokens_details?.cached_tokens ?? 0;
  const write = u.prompt_tokens_details?.cache_creation_tokens ?? 0;
  const uncached = u.prompt_tokens - read - write;
  return (uncached * 4 + read * 0.2 + write * 5 + u.completion_tokens * 20) / 1_000_000;
}

function ledgerLine(i: number, costUsd: number, usage: Usage): string {
  const read = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const write = usage.prompt_tokens_details?.cache_creation_tokens ?? 0;
  return JSON.stringify({
    level: 30,
    time: Date.parse('2026-11-27T10:00:00Z') + i * 1_000,
    component: 'provider-call-ledger',
    event: 'provider_call_cost',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    tokens: {
      uncached_input: usage.prompt_tokens - read - write,
      cache_read: read,
      cache_write_5m: write,
      cache_write_1h: 0,
      output: usage.completion_tokens,
      reasoning: 0,
    },
    costUsd,
    msg: 'provider_call_cost',
  });
}

function invoiceCsv(total: number, tokens: Record<string, number>): string {
  return [
    'date,provider,model,uncached_input_tokens,cache_read_input_tokens,cache_write_5m_input_tokens,cache_write_1h_input_tokens,output_tokens,cost_usd',
    `2026-11-27,anthropic,claude-opus-5-5-20261101,${tokens.uncached},${tokens.read},${tokens.write},0,${tokens.output},${total.toFixed(6)}`,
  ].join('\n');
}

function scenario(costOf: (u: Usage) => number, calls = 1_000) {
  const lines: string[] = [];
  let invoiced = 0;
  const tokens = { uncached: 0, read: 0, write: 0, output: 0 };
  for (let i = 0; i < calls; i++) {
    const usage = usageOf(i);
    lines.push(ledgerLine(i, costOf(usage), usage));
    invoiced += vendorCost(usage);
    tokens.read += usage.prompt_tokens_details!.cached_tokens!;
    tokens.write += usage.prompt_tokens_details!.cache_creation_tokens!;
    tokens.uncached += usage.prompt_tokens - usage.prompt_tokens_details!.cached_tokens! - usage.prompt_tokens_details!.cache_creation_tokens!;
    tokens.output += usage.completion_tokens;
  }
  // Noise the ledger must ignore: ordinary log lines and a broken one.
  lines.splice(10, 0, JSON.stringify({ level: 30, msg: 'Chat completion successful' }), '{not json');
  return { ledger: lines.join('\n'), invoice: invoiceCsv(invoiced, tokens) };
}

describe('invoice reconciliation', () => {
  it('passes 1,000 cached calls costed by the gateway, within 2% of the vendor arithmetic', () => {
    const { ledger, invoice } = scenario((u) => priceUsageByClass(OPUS_55, 'anthropic', u, twoRate).costUsd);
    const report = reconcile(parseLedger(ledger), parseInvoice(invoice));
    expect(report.reasons).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.calls).toBe(1_000);
    expect(report.cachedCalls).toBe(1_000);
    expect(report.totalDivergence).toBeLessThan(1e-6);
    // Tokens by class agree too.
    expect(Object.values(report.groups[0].tokenDivergence).every((d) => d === 0)).toBe(true);
  });

  it('fails the previous arithmetic (every cached token at the input rate) by a wide margin', () => {
    const { ledger, invoice } = scenario((u) => twoRate(OPUS_55, u.prompt_tokens, u.completion_tokens));
    const report = reconcile(parseLedger(ledger), parseInvoice(invoice));
    expect(report.pass).toBe(false);
    expect(report.totalDivergence).toBeGreaterThan(1);
    expect(report.reasons.join('\n')).toContain('above the 2.00% tolerance');
  });

  it('fails a 3% drift and passes a 1% drift (the tolerance is the acceptance)', () => {
    const real = (u: Usage) => priceUsageByClass(OPUS_55, 'anthropic', u, twoRate).costUsd;
    const drift3 = scenario((u) => real(u) * 1.03);
    const drift1 = scenario((u) => real(u) * 0.99);
    expect(reconcile(parseLedger(drift3.ledger), parseInvoice(drift3.invoice)).pass).toBe(false);
    expect(reconcile(parseLedger(drift1.ledger), parseInvoice(drift1.invoice)).pass).toBe(true);
  });

  it('a per-model divergence fails even when errors in two models cancel out in the total', () => {
    const line = (model: string, costUsd: number) =>
      JSON.stringify({
        time: '2026-11-27T10:00:00Z',
        event: 'provider_call_cost',
        provider: 'anthropic',
        model,
        tokens: { uncached_input: 1, cache_read: 1, cache_write_5m: 0, cache_write_1h: 0, output: 1 },
        costUsd,
      });
    const ledger = [line('claude-opus-5-5', 1.1), line('claude-sonnet-5-5', 0.9)].join('\n');
    const invoice = 'date,provider,model,cost_usd\n2026-11-27,anthropic,claude-opus-5-5,1\n2026-11-27,anthropic,claude-sonnet-5-5,1\n';
    const report = reconcile(parseLedger(ledger), parseInvoice(invoice), { minCachedCalls: 1 });
    expect(report.totalDivergence).toBeCloseTo(0, 12);
    expect(report.pass).toBe(false);
    expect(report.groups.map((g) => g.withinTolerance)).toEqual([false, false]);
  });

  it('does not pass a sample smaller than the required number of cached calls', () => {
    const { ledger, invoice } = scenario((u) => priceUsageByClass(OPUS_55, 'anthropic', u, twoRate).costUsd, 50);
    const report = reconcile(parseLedger(ledger), parseInvoice(invoice));
    expect(report.pass).toBe(false);
    expect(report.reasons).toEqual(['only 50 calls with cache tokens (at least 1000 required)']);
  });

  it('reports an invoiced day the ledger does not have, and computed calls the invoice does not have', () => {
    const { ledger, invoice } = scenario((u) => priceUsageByClass(OPUS_55, 'anthropic', u, twoRate).costUsd);
    const extra = `${invoice}\n2026-11-26,anthropic,claude-opus-5-5,0,0,0,0,0,1.25`;
    const report = reconcile(parseLedger(ledger), parseInvoice(extra));
    expect(report.unmatchedInvoice).toEqual(['2026-11-26|anthropic|claude-opus-5-5']);
    expect(report.pass).toBe(false);
  });

  it('reads a vendor export through column names, quoted fields and a fixed provider', () => {
    const csv = 'Day,Model,"Cost (USD)"\n2026-11-27,"claude-opus-5-5","1,234.50"\n';
    const rows = parseInvoice(csv, { day: 'Day', model: 'Model', cost_usd: 'Cost (USD)' }, 'anthropic');
    expect(rows).toEqual([{ day: '2026-11-27', provider: 'anthropic', model: 'claude-opus-5-5', costUsd: 1234.5, tokens: {} }]);
    expect(parseCsv('a,b\r\n"x ""y""",2\r\n')).toEqual([{ a: 'x "y"', b: '2' }]);
  });
});

describe('reconcile-provider-invoice script', () => {
  const fixtures = join(__dirname, 'fixtures');

  it('runs on the committed synthetic fixtures and prints a verdict', () => {
    const args = parseArgs([
      '--ledger', join(fixtures, 'provider-call-ledger.sample.jsonl'),
      '--invoice', join(fixtures, 'anthropic-invoice.sample.csv'),
      '--provider', 'anthropic',
      '--min-cached-calls', '3',
    ]);
    const report = runReconciliation(args);
    expect(report.pass).toBe(true);
    expect(formatReport(report)).toContain('PASS');
    // The same files with the production sample size fail on the sample, not on the cost.
    const strict = runReconciliation({ ...args, minCachedCalls: 1_000 });
    expect(strict.reasons).toEqual(['only 3 calls with cache tokens (at least 1000 required)']);
    expect(readFileSync(join(fixtures, 'anthropic-invoice.sample.csv'), 'utf8')).toContain('cost_usd');
  });

  it('rejects unknown arguments and missing files names', () => {
    expect(() => parseArgs(['--ledger', 'a'])).toThrow('--ledger and --invoice are required');
    expect(() => parseArgs(['--bogus'])).toThrow('unknown argument');
    expect(() => parseArgs(['--ledger', 'a', '--invoice', 'b', '--column', 'nope'])).toThrow('name=value');
  });
});
