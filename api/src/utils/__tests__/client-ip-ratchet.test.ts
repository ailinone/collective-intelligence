// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02 ratchet: the caller's IP and the rate-limit identity have ONE source.
 *
 * `request.ip`, `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` may only
 * be read inside utils/client-ip.ts, and the rate limiters may not read raw
 * identity headers. A new read elsewhere re-opens the spoofing hole (the edge
 * appends to X-Forwarded-For, so unvetted values are caller-chosen); this test
 * fails the build instead.
 */

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', '..');
const MODULE = ['utils', 'client-ip.ts'].join(sep);

function isTestFile(path: string): boolean {
  return (
    /\.(test|spec)\.ts$/.test(path) ||
    path.split(sep).some((part) => part === '__tests__' || part === 'tests')
  );
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return name === 'node_modules' || name === 'generated' ? [] : sourceFiles(full);
    }
    return full.endsWith('.ts') && !full.endsWith('.d.ts') && !isTestFile(full) ? [full] : [];
  });
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function code(path: string): string {
  return stripComments(readFileSync(path, 'utf8'));
}

const FILES = sourceFiles(SRC).map((path) => ({ path, rel: relative(SRC, path) }));

describe('client IP has a single source', () => {
  it('scans a realistic number of source files', () => {
    expect(FILES.length).toBeGreaterThan(200);
  });

  it('request.ip / req.ip is only read inside utils/client-ip.ts', () => {
    const offenders = FILES.filter(
      ({ path, rel }) => rel !== MODULE && /\b(?:request|req)\.ip\b/.test(code(path))
    ).map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  it('forwarding headers are only read inside utils/client-ip.ts', () => {
    const offenders = FILES.filter(
      ({ path, rel }) =>
        rel !== MODULE && /['"`](?:x-forwarded-for|x-real-ip|cf-connecting-ip)['"`]/i.test(code(path))
    ).map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });
});

describe('rate limiters take identity only from validated auth', () => {
  for (const file of [
    join('api', 'middleware', 'token-bucket-rate-limit.ts'),
    join('api', 'middleware', 'route-rate-limit.ts'),
  ]) {
    it(`${file} never reads raw identity headers or query identity`, () => {
      const source = code(join(SRC, file));
      expect(source).not.toMatch(/['"`]x-api-key['"`]/i);
      expect(source).not.toMatch(/['"`]x-user-id['"`]/i);
      expect(source).not.toMatch(/['"`]x-(?:organization|tenant|workspace)-id['"`]/i);
      expect(source).not.toMatch(/resolveOrganizationId|resolveCanonicalIdentityContext/);
    });
  }
});

describe('server wiring', () => {
  const server = code(join(SRC, 'server.ts'));

  it('trusts the configured proxies, never `trustProxy: true`', () => {
    expect(server).not.toMatch(/trustProxy:\s*true/);
    expect(server).toContain('trustProxy: resolveTrustProxyOption()');
  });

  it('the global limiter keys on the trusted IP and has no loopback allow-list by address', () => {
    expect(server).toContain('keyGenerator: (request) => getClientIp(request)');
    expect(server).not.toMatch(/allowList:[^\n]*['"]127\.0\.0\.1['"]/);
    expect(server).toContain('isLoopbackSocketRequest');
  });
});
