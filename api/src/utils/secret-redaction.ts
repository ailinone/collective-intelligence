// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * One redactor for secrets and personal data in text that leaves the request path: Sentry
 * events, the anonymous chat audit table and the content sent to Ailin Systems (R1-39).
 *
 * Every pattern is linear in the length of the text (no nested quantifiers over the same
 * characters). A match is replaced by `[REDACTED:<kind>]`, so the output says what was removed
 * without keeping any part of it. Redaction is idempotent: the placeholders match no pattern.
 *
 * `CONTENT_REDACTION_MODE=legacy` restores the previous behaviour of the Sentry scrub (only
 * `sk-` keys and bearer tokens) and of the other call sites (no redaction). It exists as a
 * rollback, not as a configuration.
 */

import { narrowAs } from './type-guards';

export type RedactionKind =
  | 'private_key'
  | 'jwt'
  | 'bearer_token'
  | 'basic_credentials'
  | 'url_credentials'
  | 'anthropic_key'
  | 'openai_key'
  | 'ailin_key'
  | 'ailin_access_key'
  | 'google_api_key'
  | 'google_oauth_token'
  | 'xai_key'
  | 'groq_key'
  | 'huggingface_token'
  | 'github_token'
  | 'gitlab_token'
  | 'slack_token'
  | 'stripe_key'
  | 'aws_access_key'
  | 'aws_secret'
  | 'secret_assignment'
  | 'email'
  | 'card_number'
  | 'ipv4'
  | 'ipv6'
  | 'phone';

interface Rule {
  kind: RedactionKind;
  pattern: RegExp;
  /** Return null to keep the match (for example a digit run that fails the Luhn check). */
  replace?: (match: string, ...groups: string[]) => string | null;
}

const tag = (kind: RedactionKind): string => `[REDACTED:${kind}]`;

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// Order matters: the most specific shapes run first, so a key inside a bearer header is reported
// as the header, and an `sk-ant-` key is not reported as a generic `sk-` key.
const RULES: readonly Rule[] = [
  { kind: 'private_key', pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,20000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g },
  { kind: 'bearer_token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi },
  { kind: 'basic_credentials', pattern: /\bBasic\s+[A-Za-z0-9+/]{8,}=*/g },
  {
    kind: 'url_credentials',
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@:]{1,256}:[^\s/@]{1,256}@/gi,
    replace: (_m, scheme) => `${scheme}${tag('url_credentials')}@`,
  },
  { kind: 'anthropic_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { kind: 'stripe_key', pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/g },
  { kind: 'openai_key', pattern: /\bsk-[A-Za-z0-9_-]{16,}/g },
  { kind: 'ailin_key', pattern: /\bai1sk_[A-Za-z0-9_-]{8,}/g },
  { kind: 'ailin_access_key', pattern: /\bak_[A-Za-z0-9_-]{16,}/g },
  { kind: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { kind: 'google_oauth_token', pattern: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  { kind: 'xai_key', pattern: /\bxai-[A-Za-z0-9]{20,}/g },
  { kind: 'groq_key', pattern: /\bgsk_[A-Za-z0-9]{20,}/g },
  { kind: 'huggingface_token', pattern: /\bhf_[A-Za-z0-9]{20,}/g },
  { kind: 'github_token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { kind: 'gitlab_token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'slack_token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'aws_access_key', pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  {
    kind: 'aws_secret',
    pattern: /\b(aws_secret_access_key|AWS_SECRET_ACCESS_KEY)(\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40}/g,
    replace: (_m, name, sep) => `${name}${sep}${tag('aws_secret')}`,
  },
  {
    kind: 'secret_assignment',
    pattern:
      /\b(password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|token)(\s*[:=]\s*["']?)[^\s"',;}{\]]{6,}/gi,
    replace: (match, name, sep) => (match.includes('[REDACTED:') ? null : `${name}${sep}${tag('secret_assignment')}`),
  },
  { kind: 'email', pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g },
  {
    kind: 'card_number',
    pattern: /(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])/g,
    replace: (match) => (luhn(match.replace(/\D/g, '')) ? tag('card_number') : null),
  },
  {
    kind: 'ipv4',
    pattern: /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/g,
  },
  { kind: 'ipv6', pattern: /(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}(?![0-9A-Fa-f:])|(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{1,4}:){1,6}:(?:[0-9A-Fa-f]{1,4}:?){1,6}(?![0-9A-Fa-f:])/g },
  { kind: 'phone', pattern: /(?<![\w+])\+\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,5}){2,4}(?!\d)/g },
];

interface RedactionResult {
  text: string;
  kinds: RedactionKind[];
}

/** Redact every secret and personal datum the rules know. Never throws. */
export function redactSensitive(text: string): RedactionResult {
  if (typeof text !== 'string' || text.length === 0) return { text: text ?? '', kinds: [] };
  let out = text;
  const kinds: RedactionKind[] = [];
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    let hit = false;
    out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.filter((g): g is string => typeof g === 'string');
      const replaced = rule.replace ? rule.replace(match, ...groups) : tag(rule.kind);
      if (replaced === null) return match;
      hit = true;
      return replaced;
    });
    if (hit) kinds.push(rule.kind);
  }
  return { text: out, kinds };
}

export function contentRedactionMode(env: NodeJS.ProcessEnv = process.env): 'full' | 'legacy' {
  return env.CONTENT_REDACTION_MODE?.trim().toLowerCase() === 'legacy' ? 'legacy' : 'full';
}

/** `redactSensitive(text).text` in `full` mode; the text unchanged in `legacy` mode. */
export function redactForEgress(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return contentRedactionMode(env) === 'legacy' ? text : redactSensitive(text).text;
}

/** Deep copy of a JSON-like value with every string leaf redacted (depth-limited). */
export function redactDeep<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  if (contentRedactionMode(env) === 'legacy') return value;
  return narrowAs<T>(redactValue(value, 0));
}

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitive(value).text;
  if (Array.isArray(value)) return value.map((item: unknown) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item, depth + 1);
    }
    return out;
  }
  return value;
}
