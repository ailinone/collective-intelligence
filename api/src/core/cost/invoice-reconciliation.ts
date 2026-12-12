// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reconciliation of computed provider cost against a provider invoice (R1-06).
 *
 * Our side: the `provider_call_cost` log lines (core/cost/provider-call-ledger.ts, written with
 * PROVIDER_CALL_COST_LOG=on), one JSON object per line, as the logger writes them.
 * Their side: the provider's cost export, as CSV, one row per (day, model) with the cost in USD
 * and, when the export has them, the tokens by class. Column names are mapped by the caller, so
 * any vendor export can be read without editing this code.
 *
 * Both sides are grouped by UTC day, provider and canonical model id. A group diverges by
 * |computed - invoiced| / invoiced. The run passes when every group and the total are within the
 * tolerance (default 2%), nothing is left unmatched, and the sample has at least the required
 * number of calls with cache tokens (default 1,000, the acceptance of R1-06).
 */

import { canonicalRateCardModelId } from '@/config/pricing/first-party-rate-card';

const TOKEN_CLASSES = ['uncached_input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output'] as const;
type TokenClass = (typeof TOKEN_CLASSES)[number];

interface LedgerCall {
  readonly day: string;
  readonly provider: string;
  readonly model: string;
  readonly tokens: Readonly<Record<TokenClass, number>>;
  readonly costUsd: number;
}

interface InvoiceRow {
  readonly day: string;
  readonly provider: string;
  readonly model: string;
  readonly costUsd: number;
  readonly tokens: Readonly<Partial<Record<TokenClass, number>>>;
}

/** Our column name -> the column name in the vendor export. */
export type InvoiceColumns = Readonly<{
  day: string;
  provider?: string;
  model: string;
  cost_usd: string;
}> &
  Readonly<Partial<Record<`${TokenClass}_tokens`, string>>>;

export const DEFAULT_INVOICE_COLUMNS: InvoiceColumns = {
  day: 'date',
  provider: 'provider',
  model: 'model',
  cost_usd: 'cost_usd',
  uncached_input_tokens: 'uncached_input_tokens',
  cache_read_tokens: 'cache_read_input_tokens',
  cache_write_5m_tokens: 'cache_write_5m_input_tokens',
  cache_write_1h_tokens: 'cache_write_1h_input_tokens',
  output_tokens: 'output_tokens',
};

interface ReconciliationOptions {
  readonly tolerance?: number;
  readonly minCachedCalls?: number;
  /** Provider for invoice rows whose export has no provider column. */
  readonly invoiceProvider?: string;
  /** Model aliases applied to both sides before grouping (`from` -> `to`). */
  readonly modelAliases?: Readonly<Record<string, string>>;
  /** Only these providers from the ledger (an invoice covers one vendor). */
  readonly providers?: readonly string[];
}

interface GroupResult {
  readonly key: string;
  readonly calls: number;
  readonly computedUsd: number;
  readonly invoicedUsd: number | null;
  readonly divergence: number | null;
  readonly tokenDivergence: Readonly<Partial<Record<TokenClass, number>>>;
  readonly withinTolerance: boolean;
}

export interface ReconciliationReport {
  readonly tolerance: number;
  readonly calls: number;
  readonly cachedCalls: number;
  readonly minCachedCalls: number;
  readonly computedUsd: number;
  readonly invoicedUsd: number;
  readonly totalDivergence: number | null;
  readonly groups: readonly GroupResult[];
  readonly unmatchedInvoice: readonly string[];
  readonly pass: boolean;
  readonly reasons: readonly string[];
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function dayOf(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString().slice(0, 10);
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : undefined;
}

function canonicalModel(model: string, aliases: Readonly<Record<string, string>> = {}): string {
  const id = canonicalRateCardModelId(model);
  return aliases[id] ?? id;
}

/** Reads the ledger lines; lines that are not a `provider_call_cost` record are skipped. */
export function parseLedger(jsonl: string): LedgerCall[] {
  const calls: LedgerCall[] = [];
  for (const line of jsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.event !== 'provider_call_cost') continue;
    const day = dayOf(record.time ?? record.timestamp);
    if (!day || typeof record.provider !== 'string' || typeof record.model !== 'string') continue;
    const raw = (record.tokens ?? {}) as Record<string, unknown>;
    const tokens = Object.fromEntries(TOKEN_CLASSES.map((c) => [c, Math.max(0, num(raw[c]))])) as Record<TokenClass, number>;
    calls.push({ day, provider: record.provider, model: record.model, tokens, costUsd: Math.max(0, num(record.costUsd)) });
  }
  return calls;
}

/** Minimal RFC 4180 CSV reader (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows.filter((r) => r.some((cell) => cell.trim() !== ''));
  if (!header) return [];
  const names = header.map((h) => h.trim());
  return body.map((cells) => Object.fromEntries(names.map((name, i) => [name, (cells[i] ?? '').trim()])));
}

export function parseInvoice(csv: string, columns: InvoiceColumns = DEFAULT_INVOICE_COLUMNS, invoiceProvider?: string): InvoiceRow[] {
  const out: InvoiceRow[] = [];
  for (const record of parseCsv(csv)) {
    const day = dayOf(record[columns.day]);
    const model = record[columns.model];
    const provider = (columns.provider ? record[columns.provider] : undefined) || invoiceProvider;
    if (!day || !model || !provider) throw new Error(`invoice row without day, model or provider: ${JSON.stringify(record)}`);
    const tokens: Partial<Record<TokenClass, number>> = {};
    for (const tokenClass of TOKEN_CLASSES) {
      const column = columns[`${tokenClass}_tokens`];
      if (column && record[column] !== undefined && record[column] !== '') tokens[tokenClass] = num(record[column]);
    }
    out.push({ day, provider, model, costUsd: num(record[columns.cost_usd]), tokens });
  }
  return out;
}

const divergence = (computed: number, invoiced: number): number =>
  invoiced > 0 ? Math.abs(computed - invoiced) / invoiced : computed > 0 ? Number.POSITIVE_INFINITY : 0;

interface OurGroup {
  calls: number;
  cost: number;
  tokens: Record<TokenClass, number>;
}

interface TheirGroup {
  cost: number;
  tokens: Partial<Record<TokenClass, number>>;
}

const emptyTokens = (): Record<TokenClass, number> => ({ uncached_input: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, output: 0 });
const hasCache = (call: LedgerCall): boolean => call.tokens.cache_read + call.tokens.cache_write_5m + call.tokens.cache_write_1h > 0;

function groupLedger(ledger: readonly LedgerCall[], keyOf: (call: LedgerCall) => string): Map<string, OurGroup> {
  const groups = new Map<string, OurGroup>();
  for (const call of ledger) {
    const key = keyOf(call);
    const group = groups.get(key) ?? { calls: 0, cost: 0, tokens: emptyTokens() };
    group.calls++;
    group.cost += call.costUsd;
    for (const tokenClass of TOKEN_CLASSES) group.tokens[tokenClass] += call.tokens[tokenClass];
    groups.set(key, group);
  }
  return groups;
}

function groupInvoice(invoice: readonly InvoiceRow[], keyOf: (row: InvoiceRow) => string): Map<string, TheirGroup> {
  const groups = new Map<string, TheirGroup>();
  for (const row of invoice) {
    const key = keyOf(row);
    const group = groups.get(key) ?? { cost: 0, tokens: {} };
    group.cost += row.costUsd;
    for (const [tokenClass, value] of Object.entries(row.tokens) as Array<[TokenClass, number]>) {
      group.tokens[tokenClass] = (group.tokens[tokenClass] ?? 0) + value;
    }
    groups.set(key, group);
  }
  return groups;
}

function compareGroup(key: string, ours: OurGroup, theirs: TheirGroup | undefined, tolerance: number): { result: GroupResult; reason?: string } {
  const tokenDivergence: Partial<Record<TokenClass, number>> = {};
  for (const [tokenClass, value] of Object.entries(theirs?.tokens ?? {}) as Array<[TokenClass, number]>) {
    tokenDivergence[tokenClass] = divergence(ours.tokens[tokenClass], value);
  }
  const div = theirs ? divergence(ours.cost, theirs.cost) : null;
  const within = div !== null && div <= tolerance;
  const result: GroupResult = {
    key,
    calls: ours.calls,
    computedUsd: ours.cost,
    invoicedUsd: theirs?.cost ?? null,
    divergence: div,
    tokenDivergence,
    withinTolerance: within,
  };
  if (!theirs) return { result, reason: `${key}: no invoice row for ${ours.calls} computed calls` };
  if (!within) {
    return {
      result,
      reason: `${key}: computed ${ours.cost.toFixed(6)} vs invoiced ${theirs.cost.toFixed(6)} (${((div ?? 0) * 100).toFixed(2)}%)`,
    };
  }
  return { result };
}

function totalReasons(totalDivergence: number | null, tolerance: number, cachedCalls: number, minCachedCalls: number): string[] {
  const reasons: string[] = [];
  if (totalDivergence === null) reasons.push('the invoice has no cost');
  else if (totalDivergence > tolerance) reasons.push(`total: ${(totalDivergence * 100).toFixed(2)}% above the ${(tolerance * 100).toFixed(2)}% tolerance`);
  if (cachedCalls < minCachedCalls) reasons.push(`only ${cachedCalls} calls with cache tokens (at least ${minCachedCalls} required)`);
  return reasons;
}

export function reconcile(ledger: readonly LedgerCall[], invoice: readonly InvoiceRow[], options: ReconciliationOptions = {}): ReconciliationReport {
  const tolerance = options.tolerance ?? 0.02;
  const minCachedCalls = options.minCachedCalls ?? 1000;
  const aliases = options.modelAliases ?? {};
  const providers = options.providers ? new Set(options.providers) : undefined;
  const keyOf = (row: { day: string; provider: string; model: string }) =>
    `${row.day}|${row.provider}|${canonicalModel(row.model, aliases)}`;

  const calls = providers ? ledger.filter((call) => providers.has(call.provider)) : ledger;
  const ours = groupLedger(calls, keyOf);
  const theirs = groupInvoice(invoice, keyOf);

  const reasons: string[] = [];
  const groups: GroupResult[] = [];
  for (const [key, group] of [...ours.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const { result, reason } = compareGroup(key, group, theirs.get(key), tolerance);
    groups.push(result);
    if (reason) reasons.push(reason);
  }
  const unmatchedInvoice = [...theirs.keys()].filter((key) => !ours.has(key) && (theirs.get(key)?.cost ?? 0) > 0).sort();
  for (const key of unmatchedInvoice) reasons.push(`${key}: invoiced but not in the ledger`);

  const cachedCalls = calls.filter(hasCache).length;
  const computedUsd = groups.reduce((sum, g) => sum + g.computedUsd, 0);
  const invoicedUsd = [...theirs.values()].reduce((sum, g) => sum + g.cost, 0);
  const totalDivergence = invoicedUsd > 0 ? divergence(computedUsd, invoicedUsd) : null;
  reasons.push(...totalReasons(totalDivergence, tolerance, cachedCalls, minCachedCalls));

  return {
    tolerance,
    calls: calls.length,
    cachedCalls,
    minCachedCalls,
    computedUsd,
    invoicedUsd,
    totalDivergence,
    groups,
    unmatchedInvoice,
    pass: reasons.length === 0,
    reasons,
  };
}
