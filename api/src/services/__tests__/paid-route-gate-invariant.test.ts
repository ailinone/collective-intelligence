// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-02 boot invariant: every route that spends provider money declares its
 * paid gate, or registering it throws and the server does not start.
 *
 * Two halves:
 *  1. The rule itself, over synthetic routes (a missing gate fails the boot,
 *     the guard hooks or a known `config.paidGate` pass, reads pass).
 *  2. The REAL route modules registered on one Fastify instance with the
 *     invariant in `enforce`: they all register, and the paid registrations
 *     they produce are exactly the list below, each with how it is gated. A
 *     new paid route either declares its gate (and is added here) or breaks
 *     this test and the boot.
 */
import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import {
  inspectPaidRouteGate,
  installPaidRouteGateInvariant,
  resolvePaidRouteGateInvariantMode,
  UndeclaredPaidRouteError,
} from '@/services/paid-route-gate-invariant';
import { paidRouteGuard } from '@/services/paid-route-admission';

const noop = async () => {};

async function appWith(mode: 'enforce' | 'warn' | 'off'): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  installPaidRouteGateInvariant(app, mode);
  return app;
}

describe('the rule', () => {
  it('enforce: a paid route without a gate makes registration throw', async () => {
    const app = await appWith('enforce');
    expect(() => app.post('/v1/images/generations', noop)).toThrow(UndeclaredPaidRouteError);
    expect(() => app.post('/v1/chat/completions', noop)).toThrow(/declares no paid gate/);
    // The positive case on the same instance: the guard hooks admit it.
    const guard = paidRouteGuard({ endpoint: '/v1/images/generations', family: 'images' });
    expect(() =>
      app.post(
        '/v1/images/generations',
        { preHandler: [noop, guard.preHandler], onResponse: guard.onResponse },
        noop
      )
    ).not.toThrow();
  });

  it('a known config.paidGate declaration passes; an unknown one does not', async () => {
    const app = await appWith('enforce');
    expect(() =>
      app.post('/v1/responses', { config: { paidGate: 'chat-wallet' } }, noop)
    ).not.toThrow();
    expect(() =>
      app.post('/v1/embeddings', { config: { paidGate: 'trust-me' as never } }, noop)
    ).toThrow(UndeclaredPaidRouteError);
  });

  it('a handler-side admission still needs the guard onResponse safety net', () => {
    const guard = paidRouteGuard({ endpoint: '/v1/audio/transcriptions', family: 'audio' });
    const base = { method: 'POST' as const, url: '/v1/audio/transcriptions' };
    expect(
      inspectPaidRouteGate({ ...base, config: { paidGate: 'paid-route-guard:handler' } }).declared
    ).toBe(false);
    expect(
      inspectPaidRouteGate({
        ...base,
        config: { paidGate: 'paid-route-guard:handler' },
        onResponse: guard.onResponse,
      }).declared
    ).toBe(true);
    // Only one of the two guard hooks is not the guard.
    expect(inspectPaidRouteGate({ ...base, preHandler: [guard.preHandler] }).declared).toBe(false);
  });

  it('reads, deletes and paths outside the paid list are not checked; a websocket upgrade is', () => {
    expect(inspectPaidRouteGate({ method: 'GET', url: '/v1/threads/:id/runs' }).paid).toBe(false);
    expect(inspectPaidRouteGate({ method: 'DELETE', url: '/v1/responses/:id' }).paid).toBe(false);
    expect(inspectPaidRouteGate({ method: 'POST', url: '/v1/files' }).paid).toBe(false);
    expect(inspectPaidRouteGate({ method: 'GET', url: '/v1/realtime', websocket: true }).paid).toBe(
      true
    );
    expect(inspectPaidRouteGate({ method: 'HEAD', url: '/v1/realtime', websocket: true }).paid).toBe(
      false
    );
  });

  it('warn and off never throw; the default mode is enforce', async () => {
    const warn = await appWith('warn');
    expect(() => warn.post('/v1/embeddings', noop)).not.toThrow();
    const off = await appWith('off');
    expect(() => off.post('/v1/embeddings', noop)).not.toThrow();
    expect(resolvePaidRouteGateInvariantMode({})).toBe('enforce');
    expect(resolvePaidRouteGateInvariantMode({ PAID_ROUTE_GATE_INVARIANT: 'WARN' })).toBe('warn');
    expect(resolvePaidRouteGateInvariantMode({ PAID_ROUTE_GATE_INVARIANT: 'nope' })).toBe('enforce');
  });
});

/** Every paid registration of the real route modules, with how it is gated. */
const EXPECTED_PAID_ROUTES = [
  'POST /v1/audio/speech guard-hooks',
  'POST /v1/audio/transcriptions paid-route-guard:handler',
  'POST /v1/audio/translations paid-route-guard:handler',
  'POST /v1/capabilities/:capability/execute guard-hooks',
  'POST /v1/capabilities/:capability/stream delegated',
  'POST /v1/capabilities/media-plan/execute guard-hooks',
  'POST /v1/chat/completions chat-wallet',
  'POST /v1/chat/completions/extended-thinking chat-wallet',
  'POST /v1/chat/completions/ultra-thinking chat-wallet',
  'POST /v1/embeddings guard-hooks',
  'POST /v1/embeddings/create guard-hooks',
  'POST /v1/images/edits paid-route-guard:handler',
  'POST /v1/images/generations guard-hooks',
  'POST /v1/images/variations paid-route-guard:handler',
  'GET /v1/realtime realtime-session',
  'POST /v1/realtime/session no-provider-call',
  'POST /v1/rerank guard-hooks',
  'POST /v1/responses chat-wallet',
  'POST /v1/threads/:thread_id/runs guard-hooks',
  'POST /v1/threads/:thread_id/runs/:run_id/cancel no-provider-call',
  'POST /v1/threads/:thread_id/runs/:run_id/submit_tool_outputs guard-hooks',
  'POST /v1/videos guard-hooks',
  'POST /v1/videos/generations guard-hooks',
  'POST /v1/workflows/execute paid-route-guard:handler',
].sort();

const ROUTE_MODULES: Array<[string, string, unknown[]]> = [
  ['@/routes/chat/chat-routes', 'registerChatRoutes', [{}]],
  ['@/routes/chat/chat-routes', 'registerCapabilityRoutes', []],
  ['@/routes/capabilities/capabilities-routes', 'registerCapabilitiesRoutes', []],
  ['@/routes/capabilities/capabilities-search-routes', 'registerCapabilitySearchRoutes', []],
  ['@/routes/embeddings/embeddings-routes', 'registerEmbeddingsRoutes', [{}]],
  ['@/routes/rerank/rerank-routes', 'registerRerankRoutes', []],
  ['@/routes/audio/audio-routes', 'registerAudioRoutes', []],
  ['@/routes/videos/videos-routes', 'registerVideosRoutes', []],
  ['@/routes/images/images-routes', 'registerImagesRoutes', []],
  ['@/routes/search/search-routes', 'registerSearchRoutes', []],
  ['@/routes/moderations/moderations-routes', 'registerModerationsRoutes', []],
  ['@/routes/batches/batches-routes', 'registerBatchesRoutes', []],
  ['@/routes/agents/agents-routes', 'registerAgentsRoutes', []],
  ['@/routes/fine-tuning/fine-tuning-routes', 'registerFineTuningRoutes', []],
  ['@/routes/threads/threads-routes', 'registerThreadsRoutes', []],
  ['@/routes/pdf/pdf-routes', 'registerPDFRoutes', []],
  ['@/routes/extended-thinking/extended-thinking-routes', 'registerExtendedThinkingRoutes', []],
  ['@/routes/collective/collective-routes', 'registerCollectiveRoutes', []],
  ['@/routes/responses/responses-routes', 'registerResponsesRoutes', []],
  ['@/routes/realtime/realtime-routes', 'registerRealtimeRoutes', []],
  ['@/routes/translation/translation-routes', 'registerTranslationRoutes', []],
  ['@/routes/collective-intelligence/ci-routes', 'registerCollectiveIntelligenceRoutes', []],
];

describe('the real paid routes', () => {
  it('all register under enforce, and the paid registrations are exactly the declared list', async () => {
    const app = Fastify({ logger: false });
    await app.register(websocket);
    app.decorate('authenticate', noop);
    installPaidRouteGateInvariant(app, 'enforce');
    const paid: string[] = [];
    app.addHook('onRoute', (route) => {
      const verdict = inspectPaidRouteGate(route as Parameters<typeof inspectPaidRouteGate>[0]);
      if (verdict.paid) paid.push(`${String(route.method)} ${route.url} ${verdict.how}`);
    });
    for (const [path, fn, args] of ROUTE_MODULES) {
      const mod = (await import(path)) as Record<string, (...a: unknown[]) => Promise<void>>;
      expect(typeof mod[fn], `${path} exports ${fn}`).toBe('function');
      await mod[fn](app, ...args);
    }
    await app.ready();
    expect(paid.sort()).toEqual(EXPECTED_PAID_ROUTES);
    await app.close();
  }, 60_000);
});
