// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring contract for the shadow jailbreak input detector in POST /v1/chat/completions.
 *
 * The behavior lives in prompts/jailbreak-input-shadow.ts and is covered there. What can rot
 * silently is the single call site: a refactor that moves it behind a gate (so rejected requests
 * are no longer counted), makes it `await`ed or conditional (so it can stall or change control
 * flow), or adds a second call (so requests are counted twice). Spinning up the full route needs
 * Prisma, Redis and the provider registry, so, like the other chat-routes wiring tests, this
 * locks the source shape instead.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROUTES_PATH = join(__dirname, '..', 'chat-routes.ts');
const source = readFileSync(ROUTES_PATH, 'utf8').replace(/\r\n/g, '\n');

const CALL = /^ {6}observeJailbreakInput\(chatRequest\.messages\);$/m;

function indexOfOrFail(needle: string | RegExp): number {
  const index = typeof needle === 'string' ? source.indexOf(needle) : source.search(needle);
  expect(index, `expected to find ${String(needle)} in chat-routes.ts`).toBeGreaterThan(-1);
  return index;
}

describe('chat-routes: shadow jailbreak input detector wiring', () => {
  it('imports the observer from the shadow module', () => {
    expect(source).toMatch(
      /import \{ observeJailbreakInput \} from '@\/core\/orchestration\/prompts\/jailbreak-input-shadow';/
    );
  });

  it('calls it exactly once, as a plain statement of the handler', () => {
    const calls = source.match(/observeJailbreakInput\(/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(source).toMatch(CALL);
    expect(source).not.toMatch(/await\s+observeJailbreakInput\(/);
    expect(source).not.toMatch(/return\s+observeJailbreakInput\(/);
    expect(source).not.toMatch(/\.then\(\s*observeJailbreakInput/);
  });

  it('inspects the normalized messages, after normalizeChatRequest', () => {
    const normalized = indexOfOrFail('const chatRequest = normalizeChatRequest(request.body);');
    const call = indexOfOrFail(CALL);
    expect(call).toBeGreaterThan(normalized);
  });

  it('runs after the tenant check but before any quota or wallet gate can reject the request', () => {
    const tenantCheck = indexOfOrFail("message: 'Tenant context required'");
    const call = indexOfOrFail(CALL);
    const anonymousQuota = indexOfOrFail('checkAndConsumeAnonymousQuota(');
    expect(call).toBeGreaterThan(tenantCheck);
    expect(call).toBeLessThan(anonymousQuota);
  });

  it('is not guarded by a condition on the previous line', () => {
    const lines = source.split('\n');
    const callLine = lines.findIndex((line) => CALL.test(line));
    expect(callLine).toBeGreaterThan(0);
    // The previous code line is a comment or a closed block, never an `if (...)` header.
    const previous = lines
      .slice(0, callLine)
      .reverse()
      .find((line) => line.trim() !== '' && !line.trim().startsWith('//'));
    expect(previous?.trim()).toBe('}');
  });
});
