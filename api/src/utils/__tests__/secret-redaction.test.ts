// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-39: secrets and personal data leave the request path redacted.
 *
 * Fixtures are assembled at run time from neutral pieces, so the source holds nothing that looks
 * like a credential. None of them is a real key.
 */
import { describe, expect, it } from 'vitest';
import { redactDeep, redactForEgress, redactSensitive, type RedactionKind } from '../secret-redaction';

const rep = (chars: string, n: number): string => chars.repeat(Math.ceil(n / chars.length)).slice(0, n);
const alnum = (n: number): string => rep('Ab3xY9qZ', n);
const hex = (n: number): string => rep('a1b2c3d4', n);
const upper = (n: number): string => rep('QZ7XW3', n);
const b64url = (n: number): string => rep('abcXYZ019_-', n);

/** Builds a Luhn-valid 16-digit number from a 15-digit prefix. */
function luhnNumber(prefix15: string): string {
  const digits = prefix15.split('').map(Number);
  let sum = 0;
  for (let i = 0; i < 15; i += 1) {
    let d = digits[14 - i];
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return prefix15 + String((10 - (sum % 10)) % 10);
}

const FORMS: Array<[RedactionKind, string]> = [
  ['private_key', ['-----BEGIN', 'RSA PRIVATE KEY-----\n', alnum(64), '\n-----END RSA PRIVATE KEY-----'].join(' ')],
  ['jwt', ['eyJ' + b64url(20), b64url(30), b64url(20)].join('.')],
  ['bearer_token', 'Authorization: ' + ['Bear', 'er'].join('') + ' ' + alnum(32)],
  ['basic_credentials', ['Bas', 'ic'].join('') + ' ' + alnum(24) + '=='],
  ['url_credentials', 'postgres://' + 'svc' + ':' + alnum(12) + '@db.internal:5432/app'],
  ['anthropic_key', ['sk', 'ant', alnum(32)].join('-')],
  ['openai_key', ['sk', 'proj', alnum(40)].join('-')],
  ['ailin_key', ['ai1sk', alnum(32)].join('_')],
  ['ailin_access_key', ['ak', alnum(24)].join('_')],
  ['google_api_key', ['AI', 'za'].join('') + b64url(35)],
  ['google_oauth_token', ['ya', '29.'].join('') + b64url(40)],
  ['xai_key', ['xai', alnum(40)].join('-')],
  ['groq_key', ['gsk', alnum(40)].join('_')],
  ['huggingface_token', ['hf', alnum(34)].join('_')],
  ['github_token', ['ghp', alnum(36)].join('_')],
  ['gitlab_token', ['glpat', alnum(20)].join('-')],
  ['slack_token', ['xoxb', '1234567890', alnum(24)].join('-')],
  ['stripe_key', ['sk', 'live', alnum(24)].join('_')],
  ['aws_access_key', ['AK', 'IA'].join('') + upper(16)],
  ['aws_secret', 'aws_secret_access_key = ' + rep('Ab3/xY9+qZ', 40)],
  ['secret_assignment', 'password=' + alnum(14)],
  ['email', ['maria.silva', 'example.com'].join('@')],
  ['card_number', luhnNumber('411111111111111').replace(/(\d{4})(?=\d)/g, '$1 ')],
  ['ipv4', ['203', '0', '113', '45'].join('.')],
  ['ipv6', ['2001', 'db8', '85a3', '0', '0', '8a2e', '370', '7334'].join(':')],
  ['phone', '+55 11 91234 5678'],
];

describe('redactSensitive', () => {
  it('covers at least 20 distinct forms of secrets and personal data', () => {
    expect(new Set(FORMS.map(([kind]) => kind)).size).toBeGreaterThanOrEqual(20);
  });

  it.each(FORMS)('redacts %s completely', (kind, secret) => {
    const text = `before ${secret} after`;
    const result = redactSensitive(text);
    expect(result.kinds).toContain(kind);
    expect(result.text.startsWith('before ')).toBe(true);
    expect(result.text.endsWith(' after')).toBe(true);
    // No piece of the secret longer than a separator survives.
    // The URL rule keeps scheme and host and removes only the credentials before the `@`.
    const core = secret
      .replace(/^(Authorization: |password=|aws_secret_access_key = |postgres:\/\/)/, '')
      .replace(/@db\.internal.*$/, '');
    for (const piece of core.split(/[\s.:=@/_+-]+/).filter((p) => p.length >= 6)) {
      expect(result.text).not.toContain(piece);
    }
  });

  it('is idempotent', () => {
    const once = redactSensitive(FORMS.map(([, s]) => s).join('\n')).text;
    expect(redactSensitive(once).text).toBe(once);
  });

  it('leaves ordinary prose and code alone', () => {
    const text = [
      'The meeting is at 10:30 on 2026-11-28; version 4.12.3 ships with 128 tests.',
      'const sum = values.reduce((a, b) => a + b, 0); // 1234567',
      'Order #4111 1111 1111 1112 is not a card (fails Luhn).',
    ].join('\n');
    expect(redactSensitive(text).text).toBe(text);
  });

  it('runs in linear time on adversarial input', () => {
    const inputs = [
      rep('a', 200_000),
      rep('1 ', 100_000),
      rep('a.', 100_000) + '@',
      rep('password=', 20_000),
      rep('ab:', 70_000),
    ];
    const started = Date.now();
    for (const text of inputs) redactSensitive(text);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('legacy mode is a rollback that changes nothing', () => {
    const secret = FORMS[7][1];
    expect(redactForEgress(secret, { CONTENT_REDACTION_MODE: 'legacy' } as NodeJS.ProcessEnv)).toBe(secret);
    expect(redactForEgress(secret, {} as NodeJS.ProcessEnv)).not.toContain(secret);
  });

  it('redactDeep reaches nested strings', () => {
    const email = FORMS.find(([k]) => k === 'email')![1];
    const value = { messages: [{ role: 'user', content: `mail me at ${email}` }], n: 3 };
    const out = redactDeep(value, {} as NodeJS.ProcessEnv);
    expect(JSON.stringify(out)).not.toContain(email);
    expect(out.n).toBe(3);
    expect(value.messages[0].content).toContain(email);
  });
});
