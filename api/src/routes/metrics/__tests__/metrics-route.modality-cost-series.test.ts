// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The modality cost-visibility counters live in `ci-metrics.ts`'s registry,
 * which is the default prom-client registry. GET /metrics (the endpoint the
 * `ci_api` Prometheus job scrapes) serves that same registry, so recording
 * through the helpers must make the series appear in the scraped payload. Real
 * registry, no stub: this is the scrape-path half of the contract.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config', () => ({
  config: { observability: { prometheusToken: undefined } },
}));

import {
  ciMetricsRegistry,
  recordMediaUnbilled,
  recordModalityCall,
  recordModalityUnits,
} from '@/observability/ci-metrics';
import { register } from 'prom-client';

async function buildServer(): Promise<FastifyInstance> {
  const { registerMetricsRoute } = await import('../metrics-route');
  const server = Fastify();
  await registerMetricsRoute(server);
  await server.ready();
  return server;
}

describe('GET /metrics exposes the modality cost-visibility series', () => {
  let server: FastifyInstance | undefined;

  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
  });

  it('registers the counters on the registry the scrape endpoint serves', () => {
    expect(ciMetricsRegistry).toBe(register);
    for (const name of [
      'ci_modality_calls_total',
      'ci_modality_units_total',
      'ci_media_unbilled_total',
    ]) {
      expect(register.getSingleMetric(name)).toBeDefined();
    }
  });

  it('includes the three series after they are recorded', async () => {
    recordModalityCall({ modality: 'image', provider: 'scrape-probe', costSource: 'missing' });
    recordModalityUnits({
      modality: 'image',
      provider: 'scrape-probe',
      units: [{ unit: 'image', quantity: 2 }],
    });
    recordMediaUnbilled({ path: 'chat_video_early', modality: 'video' });

    server = await buildServer();
    const res = await server.inject({ method: 'GET', url: '/metrics' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(
      /ci_modality_calls_total\{[^}]*provider="scrape-probe"[^}]*cost_source="missing"[^}]*\} \d+/
    );
    expect(res.body).toMatch(
      /ci_modality_units_total\{[^}]*provider="scrape-probe"[^}]*unit="image"[^}]*\} 2/
    );
    expect(res.body).toMatch(/ci_media_unbilled_total\{[^}]*path="chat_video_early"[^}]*\} \d+/);
  });
});
