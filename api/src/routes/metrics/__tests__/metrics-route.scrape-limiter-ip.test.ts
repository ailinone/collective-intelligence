// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02: the /metrics scrape limiter is keyed on the trusted client IP.
 *
 * It used to key on `request.ip`, which under `trustProxy: true` is the
 * caller-controlled leftmost X-Forwarded-For entry, so rotating that header
 * minted a fresh bucket per request and the limit never applied.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/metrics', () => ({
  getMetrics: vi.fn(async () => '# HELP stub_metric\nstub_metric 1\n'),
}));

vi.mock('@/config', () => ({
  config: { observability: { prometheusToken: undefined } },
}));

import { registerMetricsRoute } from '../metrics-route';

let server: FastifyInstance | undefined;

afterEach(async () => {
  if (server) await server.close();
  server = undefined;
});

describe('/metrics scrape limiter', () => {
  it('cannot be dodged by rotating X-Forwarded-For entries', async () => {
    // Old trustProxy: true on purpose: the route must not depend on request.ip.
    server = Fastify({ trustProxy: true });
    await registerMetricsRoute(server);
    await server.ready();

    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const res = await server.inject({
        method: 'GET',
        url: '/metrics',
        remoteAddress: '10.0.0.5',
        headers: { 'x-forwarded-for': `6.6.6.${i}, 203.0.113.9, 10.0.0.4` },
      });
      statuses.push(res.statusCode);
    }

    // Same real client (203.0.113.9) every time: the 31st request in the window is refused.
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(30).every((status) => status === 429)).toBe(true);
  });
});
