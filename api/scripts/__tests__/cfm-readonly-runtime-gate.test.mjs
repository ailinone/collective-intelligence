// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeTarget, runReadOnlyGate } from '../cfm-readonly-runtime-gate.mjs';

const fixture = {
  '/health': { status: 'UP' },
  '/v1/status/health': {
    status: 'healthy',
    checks: { database: 'healthy', redis: 'healthy' },
  },
  '/v1/status/ready': {
    status: 'ready',
    checks: { database: 'healthy', redis: 'healthy' },
  },
  '/v1/models/strategies': {
    catalogVersion: 'v2',
    strategies: [{ id: 'consensus:medium', selectable: true }],
  },
  '/v1/models/best%3Amedium': {
    id: 'best:medium',
    kind: 'collective_strategy',
    strategy: { family: 'best' },
  },
};

function mockFetch(routes, requested) {
  return async (url, init) => {
    const p = new URL(url).pathname;
    requested.push({ path: p, method: init.method });
    if (!Object.hasOwn(routes, p)) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(routes[p]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

test('accepts only HTTPS origins or loopback HTTP, never embedded credentials', () => {
  assert.equal(normalizeTarget('https://staging.example.com/'), 'https://staging.example.com');
  assert.equal(normalizeTarget('http://127.0.0.1:9000'), 'http://127.0.0.1:9000');
  assert.throws(() => normalizeTarget('http://staging.example.com'), /https_required/);
  assert.throws(() => normalizeTarget('https://user:token@staging.example.com'), /origin_only/);
  assert.throws(() => normalizeTarget('https://staging.example.com/v1'), /origin_only/);
});

test('safe read-only control-plane checks succeed and never issue paid requests', async () => {
  const calls = [];
  const result = await runReadOnlyGate('https://staging.example.com', mockFetch(fixture, calls));
  assert.equal(result.passed, true);
  assert.equal(result.checks.length, 5);
  assert.ok(calls.every((c) => c.method === 'GET'));
  assert.ok(calls.every((c) => !c.path.startsWith('/v1/chat')));
  assert.ok(calls.some((c) => c.path === '/v1/status/ready'));
  assert.ok(calls.some((c) => c.path === '/v1/status/health'));
});

test('not-ready database fails the gate even if HTTP is 200', async () => {
  const routes = {
    ...fixture,
    '/v1/status/ready': {
      ...fixture['/v1/status/ready'],
      checks: { database: 'unhealthy', redis: 'healthy' },
    },
  };
  const result = await runReadOnlyGate('https://staging.example.com', mockFetch(routes, []));
  assert.equal(result.passed, false);
  assert.equal(result.checks[2].reason, 'unexpected_contract');
});

test('missing catalog and unreachable endpoint fail closed', async () => {
  const routes = { ...fixture };
  delete routes['/v1/models/strategies'];
  const result = await runReadOnlyGate('https://staging.example.com', mockFetch(routes, []));
  assert.equal(result.passed, false);
  assert.equal(result.checks[3].status, 404);
});

test('healthy edge does not mask unready Redis dependency', async () => {
  const routes = {
    ...fixture,
    '/v1/status/ready': {
      ...fixture['/v1/status/ready'],
      checks: { database: 'healthy', redis: 'unhealthy' },
    },
  };
  const result = await runReadOnlyGate('https://staging.example.com', mockFetch(routes, []));
  assert.equal(result.passed, false);
  assert.equal(result.checks[0].passed, true);
  assert.equal(result.checks[2].passed, false);
});
