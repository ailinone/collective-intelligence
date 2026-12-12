// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02 regression: the gateway-origin check decides "internal network or not"
 * on the trusted client IP, not on a value the caller writes into
 * X-Forwarded-For.
 *
 * With `trustProxy: true`, `request.ip` was the LEFTMOST X-Forwarded-For entry,
 * so `X-Forwarded-For: 10.0.0.1` made any remote caller look like an internal
 * host and let its forged `X-Auth-Request-*` headers through. The app below is
 * deliberately built with the old `trustProxy: true`: the middleware must not
 * depend on it.
 */

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('@/utils/logger', () => {
  const quiet = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    child: () => quiet,
  };
  return { logger: quiet };
});

import { validateGatewayOrigin } from '../gateway-origin-middleware';

const WAF = '10.0.0.5';
const NGINX = '10.0.0.4';
const REMOTE = '203.0.113.7';

async function build() {
  const app = Fastify({ trustProxy: true });
  app.addHook('preHandler', validateGatewayOrigin);
  app.get('/whoami', async (request) => ({
    user: request.headers['x-auth-request-user'] ?? null,
  }));
  await app.ready();
  return app;
}

describe('validateGatewayOrigin', () => {
  it('strips forged X-Auth-Request-* headers even when X-Forwarded-For claims an internal address', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/whoami',
        remoteAddress: WAF,
        headers: {
          'x-forwarded-for': `10.0.0.1, ${REMOTE}, ${NGINX}`,
          'x-auth-request-user': 'admin',
        },
      });
      expect(res.json()).toEqual({ user: null });
    } finally {
      await app.close();
    }
  });

  it('keeps the headers on a genuine internal call (private TCP peer, no forwarding)', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/whoami',
        remoteAddress: '172.18.0.9',
        headers: { 'x-auth-request-user': 'svc' },
      });
      expect(res.json()).toEqual({ user: 'svc' });
    } finally {
      await app.close();
    }
  });
});
