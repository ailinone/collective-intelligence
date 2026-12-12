// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-39: credential fields are redacted wherever they sit in a logged object, not only at the
 * top level. Uses a real pino instance with the paths the application logger uses.
 */
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { logRedactionPaths } from '../logger';

function logged(paths: string[], obj: Record<string, unknown>): string {
  const lines: string[] = [];
  const stream = { write: (line: string) => void lines.push(line) };
  pino({ redact: { paths, censor: '[REDACTED]' } }, stream).info(obj, 'm');
  return lines.join('');
}

const marker = (n: number): string => `marker-value-${String(n).padStart(2, '0')}-end`;

const SAMPLE = {
  apiKey: marker(1),
  config: { apiKey: marker(2), nested: { token: marker(3) } },
  upstream: { headers: { authorization: marker(4), 'x-api-key': marker(5) } },
  'x-api-key': marker(6),
  req: { headers: { cookie: marker(7), authorization: marker(8) } },
  provider: { client_secret: marker(9), refreshToken: marker(10) },
  model: 'kept-model-name',
};

describe('logger redaction paths', () => {
  it('redacts credential fields at the top level and up to two levels down', () => {
    const out = logged(logRedactionPaths({} as NodeJS.ProcessEnv), SAMPLE);
    for (let n = 1; n <= 10; n += 1) expect(out).not.toContain(marker(n));
    expect(out).toContain('kept-model-name');
  });

  it('the legacy list missed the nested ones (CONTENT_REDACTION_MODE=legacy is the rollback)', () => {
    const out = logged(logRedactionPaths({ CONTENT_REDACTION_MODE: 'legacy' } as NodeJS.ProcessEnv), SAMPLE);
    expect(out).not.toContain(marker(1));
    expect(out).toContain(marker(2));
    expect(out).toContain(marker(4));
  });
});
