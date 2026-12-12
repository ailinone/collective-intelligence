// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import {
  PiiTally,
  cnpjValid,
  cpfValid,
  derivePiiStatus,
  luhnValid,
  residualScan,
  sanitizeForTraining,
  worstPiiStatus,
} from '../pii-measure';

describe('validators', () => {
  it('accepts a valid CPF and rejects a wrong check digit and repeated digits', () => {
    expect(cpfValid('529.982.247-25')).toBe(true);
    expect(cpfValid('52998224726')).toBe(false);
    expect(cpfValid('111.111.111-11')).toBe(false);
  });

  it('accepts a valid CNPJ and rejects a wrong check digit', () => {
    expect(cnpjValid('11.222.333/0001-81')).toBe(true);
    expect(cnpjValid('11.222.333/0001-82')).toBe(false);
  });

  it('applies the Luhn check to card numbers', () => {
    expect(luhnValid(Array.from('4111111111111111', Number))).toBe(true);
    expect(luhnValid(Array.from('4111111111111112', Number))).toBe(false);
  });
});

describe('residualScan', () => {
  it('finds what a pattern redactor would miss', () => {
    expect(residualScan('call +49 30 1234 5678')).toContain('phone');
    expect(residualScan('server at 203.0.113.9')).toContain('ip_address');
    expect(residualScan('mail me: someone@example.org')).toContain('email');
    expect(residualScan('cpf 52998224725')).toContain('national_id');
    expect(residualScan('card 4111 1111 1111 1111')).toContain('card_number');
    expect(residualScan('https://user:hunter2@host.example/path')).toContain('url_credentials');
    expect(
      residualScan('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4')
    ).toContain('jwt');
    expect(residualScan(`key ${'a1'.repeat(25)}`)).toContain('secret_token');
  });

  it('leaves ordinary text, numbers and dates alone', () => {
    expect(residualScan('Compute 2 + 2 and print 12345 on 2026-11-28 at 12:00.')).toEqual([]);
    expect(residualScan('The function returns a list of 10 items, version 1.2.')).toEqual([]);
    expect(residualScan('a'.repeat(60))).toEqual([]);
  });

  it('reports an oversized token run instead of matching patterns over it', () => {
    const started = Date.now();
    expect(residualScan('9'.repeat(50_000))).toEqual(['unscannable_token_run']);
    expect(residualScan(`prefix ${'ab'.repeat(40_000)} suffix`)).toEqual(['unscannable_token_run']);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('stays fast on a long text made of many runs just under the limit', () => {
    const started = Date.now();
    residualScan(`${'a1'.repeat(499)} `.repeat(200));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('sanitizeForTraining', () => {
  it('redacts every string leaf and keeps the shape', () => {
    const input = {
      keep: 42,
      nested: { text: 'ping a@b.co', list: ['no pii', 'cpf 529.982.247-25'] },
    };
    const out = sanitizeForTraining(input);
    expect(out.value).toEqual({
      keep: 42,
      nested: { text: 'ping [REDACTED_EMAIL]', list: ['no pii', 'cpf [REDACTED_CPF]'] },
    });
    expect(out.redacted.sort()).toEqual(['cpf', 'email']);
    expect(out.residual).toEqual([]);
  });

  it('reports a residual when a redacted value still carries something detectable', () => {
    const out = sanitizeForTraining({ text: 'reach me at +44 20 7946 0958' });
    expect(out.residual).toContain('phone');
  });

  it('does not run the redaction patterns over an oversized run, and flags it', () => {
    const blob = 'x9'.repeat(2_000);
    const out = sanitizeForTraining({ text: blob });
    expect(out.value.text).toBe(blob);
    expect(out.residual).toEqual(['unscannable_token_run']);
  });

  it('does not mutate its input', () => {
    const input = { text: 'a@b.co' };
    sanitizeForTraining(input);
    expect(input.text).toBe('a@b.co');
  });
});

describe('status derivation', () => {
  it('never says clean or redacted without scanned rows', () => {
    expect(derivePiiStatus({ rowsScanned: 0, rowsRedacted: 0, residualRate: 0, limit: 0.01 })).toBe(
      'not_scanned'
    );
  });

  it('is residual_above_limit when the measured rate passes the limit', () => {
    expect(
      derivePiiStatus({ rowsScanned: 100, rowsRedacted: 5, residualRate: 0.02, limit: 0.01 })
    ).toBe('residual_above_limit');
    expect(
      derivePiiStatus({ rowsScanned: 100, rowsRedacted: 5, residualRate: 0.01, limit: 0.01 })
    ).toBe('redacted');
  });

  it('combines streams: the worst scanned one wins, an unscanned one does not mask the others', () => {
    expect(worstPiiStatus(['clean', 'redacted'])).toBe('redacted');
    expect(worstPiiStatus(['redacted', 'residual_above_limit'])).toBe('residual_above_limit');
    expect(worstPiiStatus(['not_scanned', 'clean'])).toBe('clean');
    expect(worstPiiStatus(['not_scanned', 'not_scanned'])).toBe('not_scanned');
  });

  it('PiiTally derives its manifest from what it saw', () => {
    const tally = new PiiTally();
    expect(tally.record(sanitizeForTraining({ t: 'fine' }))).toBe('keep');
    expect(tally.record(sanitizeForTraining({ t: 'a@b.co' }))).toBe('keep');
    expect(tally.record(sanitizeForTraining({ t: '+49 30 1234 5678' }))).toBe('drop');
    const manifest = tally.toManifest(0.5);
    expect(manifest).toMatchObject({
      rows_scanned: 3,
      rows_redacted: 1,
      rows_dropped_residual: 1,
      recall_measured: false,
      status: 'redacted',
    });
    expect(manifest.residual_rate).toBeCloseTo(1 / 3);
    expect(tally.toManifest(0.1).status).toBe('residual_above_limit');
  });
});
