// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * PII handling for the training export, measured instead of declared (R0-33).
 *
 * Two independent passes over every free-text value that may reach a training file:
 *
 *  1. redaction, with the same patterns the coordination layer already applies before it
 *     persists a signal (`redactPii`);
 *  2. a residual scan with a stricter, separate detector over the REDACTED value. A row in which
 *     the scan still finds something is dropped from the export, never written.
 *
 * The export manifest records what both passes saw (rows scanned, rows redacted, rows dropped,
 * the residual rate, the detector name). `pii_status` is derived from those numbers
 * (`derivePiiStatus`), so a manifest cannot say `redacted` without a measured residual rate under
 * the limit. This is a pattern detector: names and addresses in free text are not detected, and
 * its recall on real traffic is NOT measured (`recall_measured: false`); the recall and precision
 * measurement against a labelled set is R3-21.
 */

import { redactPii } from '@/core/coordination/signal-validator';

export const PII_DETECTOR_NAME = 'regex-v1';

/** Highest tolerated share of scanned rows that still carry detectable PII after redaction. */
export const DEFAULT_RESIDUAL_LIMIT = 0.01;

const MAX_DEPTH = 24;

/**
 * A run of non-whitespace characters longer than this is not natural text (an encoded blob, a
 * minified bundle, a very long URL). Pattern matching over such a run is quadratic for some of
 * the detectors, so the text is not matched at all: it is reported as `unscannable_token_run`,
 * which is a residual, and the row is dropped. Natural prose and code never reach this length.
 */
export const MAX_TOKEN_RUN = 1_000;

export function hasOversizedTokenRun(text: string): boolean {
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // whitespace: space, tab, newline, carriage return, form feed, vertical tab, NBSP
    if (code === 32 || (code >= 9 && code <= 13) || code === 0xa0) run = 0;
    else {
      run += 1;
      if (run > MAX_TOKEN_RUN) return true;
    }
  }
  return false;
}

export type PiiStatus = 'not_scanned' | 'clean' | 'redacted' | 'residual_above_limit';

function digitsOf(text: string): number[] {
  return Array.from(text.replace(/\D/g, ''), (d) => Number(d));
}

export function luhnValid(digits: number[]): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits[digits.length - 1 - i];
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function cpfValid(raw: string): boolean {
  const d = digitsOf(raw);
  if (d.length !== 11 || d.every((x) => x === d[0])) return false;
  const check = (len: number): number => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += d[i] * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === d[9] && check(10) === d[10];
}

export function cnpjValid(raw: string): boolean {
  const d = digitsOf(raw);
  if (d.length !== 14 || d.every((x) => x === d[0])) return false;
  const check = (len: number): number => {
    const weights =
      len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += d[i] * weights[i];
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  return check(12) === d[12] && check(13) === d[13];
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_INTERNATIONAL = /(?<![\w+])\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,5}){2,4}(?!\d)/;
const PHONE_FORMATTED = /(?<![\w.])(?:\(\d{2,3}\)\s?|\d{2,3}[\s.-])\d{4,5}[\s.-]\d{4}(?!\d)/;
const IPV4 =
  /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/;
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i;
const DIGIT_RUN = /(?<![\d.])\d(?:[\s.-]?\d){10,18}(?![\d.])/g;
const LONG_TOKEN = /[A-Za-z0-9+/_-]{40,}/g;

/**
 * Names of the detectors that still fire on `text`. Every detector is linear in the length of the
 * text (no nested quantifiers, no look-ahead over unbounded runs).
 */
export function residualScan(text: string): string[] {
  if (hasOversizedTokenRun(text)) return ['unscannable_token_run'];
  const found: string[] = [];
  if (EMAIL.test(text)) found.push('email');
  if (PHONE_INTERNATIONAL.test(text) || PHONE_FORMATTED.test(text)) found.push('phone');
  if (IPV4.test(text)) found.push('ip_address');
  if (JWT.test(text)) found.push('jwt');
  if (URL_CREDENTIALS.test(text)) found.push('url_credentials');

  let national = false;
  let card = false;
  for (const match of text.matchAll(DIGIT_RUN)) {
    const run = match[0];
    const digits = digitsOf(run);
    if (!national && (cpfValid(run) || cnpjValid(run))) national = true;
    if (!card && digits.length >= 13 && luhnValid(digits)) card = true;
  }
  if (national) found.push('national_id');
  if (card) found.push('card_number');

  for (const match of text.matchAll(LONG_TOKEN)) {
    const token = match[0];
    if (/\d/.test(token) && /[A-Za-z]/.test(token)) {
      found.push('secret_token');
      break;
    }
  }
  return found;
}

function mapStrings(value: unknown, fn: (text: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return fn(value);
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = mapStrings(item, fn, depth + 1);
  }
  return out;
}

function collectStrings(value: unknown, into: string[], depth = 0): void {
  if (typeof value === 'string') {
    into.push(value);
    return;
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') return;
  const items = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const item of items) collectStrings(item, into, depth + 1);
}

export interface SanitizedValue<T> {
  value: T;
  /** Redaction patterns that matched. */
  redacted: string[];
  /** Detectors of the residual scan that still fire on the redacted value. */
  residual: string[];
}

/** Redact every string leaf of `value`, then scan the result for what is left. */
export function sanitizeForTraining<T>(value: T): SanitizedValue<T> {
  const redacted = new Set<string>();
  const clean = mapStrings(value, (text) => {
    // Not matched at all (see MAX_TOKEN_RUN): the residual scan reports it and the row is dropped.
    if (hasOversizedTokenRun(text)) return text;
    const result = redactPii(text);
    for (const pattern of result.patterns) redacted.add(pattern);
    return result.redacted;
  }) as T;

  const strings: string[] = [];
  collectStrings(clean, strings);
  const residual = new Set<string>();
  for (const text of strings) {
    for (const name of residualScan(text)) residual.add(name);
  }
  return { value: clean, redacted: [...redacted], residual: [...residual] };
}

export interface PiiManifest {
  detector: string;
  recall_measured: false;
  rows_scanned: number;
  rows_redacted: number;
  rows_dropped_residual: number;
  /** rows_dropped_residual / rows_scanned: the share that still carried PII after redaction. */
  residual_rate: number;
  residual_limit: number;
  by_pattern: Record<string, number>;
  status: PiiStatus;
}

/** Running totals of the two passes for one export stream. */
export class PiiTally {
  private scanned = 0;
  private redactedRows = 0;
  private dropped = 0;
  private readonly byPattern: Record<string, number> = {};

  record(result: SanitizedValue<unknown>): 'keep' | 'drop' {
    this.scanned += 1;
    if (result.redacted.length > 0) {
      this.redactedRows += 1;
      for (const p of result.redacted)
        this.byPattern[`redacted:${p}`] = (this.byPattern[`redacted:${p}`] ?? 0) + 1;
    }
    if (result.residual.length > 0) {
      this.dropped += 1;
      for (const p of result.residual)
        this.byPattern[`residual:${p}`] = (this.byPattern[`residual:${p}`] ?? 0) + 1;
      return 'drop';
    }
    return 'keep';
  }

  toManifest(limit: number = DEFAULT_RESIDUAL_LIMIT): PiiManifest {
    const residualRate = this.scanned === 0 ? 0 : this.dropped / this.scanned;
    return {
      detector: PII_DETECTOR_NAME,
      recall_measured: false,
      rows_scanned: this.scanned,
      rows_redacted: this.redactedRows,
      rows_dropped_residual: this.dropped,
      residual_rate: residualRate,
      residual_limit: limit,
      by_pattern: { ...this.byPattern },
      status: derivePiiStatus({
        rowsScanned: this.scanned,
        rowsRedacted: this.redactedRows,
        residualRate,
        limit,
      }),
    };
  }
}

/**
 * `redacted` is only ever the outcome of a measurement: rows were scanned, some needed redaction,
 * and the residual rate is at or under the limit. Nothing scanned is `not_scanned`, never `clean`.
 */
export function derivePiiStatus(input: {
  rowsScanned: number;
  rowsRedacted: number;
  residualRate: number;
  limit: number;
}): PiiStatus {
  if (input.rowsScanned === 0) return 'not_scanned';
  if (input.residualRate > input.limit) return 'residual_above_limit';
  return input.rowsRedacted > 0 ? 'redacted' : 'clean';
}

/** Combine the status of several streams: the worst scanned one wins; nothing scanned is `not_scanned`. */
export function worstPiiStatus(statuses: PiiStatus[]): PiiStatus {
  const scanned = statuses.filter((status) => status !== 'not_scanned');
  if (scanned.length === 0) return 'not_scanned';
  for (const status of ['residual_above_limit', 'redacted'] as const) {
    if (scanned.includes(status)) return status;
  }
  return 'clean';
}
