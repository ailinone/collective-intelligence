// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-22 — one moderation gate, every inference route.
 *
 * Before: the tenant policy was applied only by /v1/chat/completions, only to
 * string content of user messages, and not to the collective stream. A tenant
 * with a `block` policy was bypassed by changing endpoint or content shape.
 *
 * Behavioral half: the same hostile text, in the body shape of each route
 * family, is rejected by `moderationGuard` before the handler runs. Structural
 * half: every route or worker that reaches the engine references the gate, so a
 * new route cannot be added without it (the allowlist names each exemption).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const resolvePolicyMock = vi.fn();
const evaluateMock = vi.fn();

vi.mock('@/services/inline-moderation-service', async () => {
  const actual = await vi.importActual<typeof import('@/services/inline-moderation-service')>(
    '@/services/inline-moderation-service'
  );
  return {
    ...actual,
    inlineModerationService: {
      resolvePolicy: (...args: unknown[]) => resolvePolicyMock(...args),
      evaluate: (...args: unknown[]) => evaluateMock(...args),
    },
  };
});

import { moderationGuard } from '@/services/inference-moderation-gate';

const POLICY = { name: 'block-policy', tenant: null, floor: null, failClosed: true, tenantBlocks: true };
const HOSTILE = 'the sentence the tenant policy forbids';

/** The classifier flags exactly the hostile sentence, wherever it is found. */
function classifierFlagsHostileText(): void {
  evaluateMock.mockImplementation(async (_policy: unknown, params: { texts: string[] }) =>
    params.texts.some((t) => t.includes(HOSTILE))
      ? { allowed: false, reason: 'moderation_blocked', policyName: 'block-policy', flaggedCategories: ['violence'] }
      : { allowed: true, flaggedCategories: [] }
  );
}

interface RouteCase {
  route: 'chat' | 'responses' | 'agents' | 'threads' | 'images' | 'capabilities';
  body: unknown;
}

const CASES: RouteCase[] = [
  { route: 'chat', body: { messages: [{ role: 'user', content: HOSTILE }] } },
  { route: 'chat', body: { messages: [{ role: 'user', content: [{ type: 'text', text: HOSTILE }] }] } },
  { route: 'chat', body: { messages: [{ role: 'system', content: HOSTILE }] } },
  {
    route: 'responses',
    body: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: HOSTILE }] }] },
  },
  { route: 'responses', body: { input: HOSTILE } },
  { route: 'agents', body: { task: HOSTILE } },
  { route: 'agents', body: { messages: [{ role: 'user', content: [{ type: 'text', text: HOSTILE }] }] } },
  { route: 'threads', body: { additional_messages: [{ role: 'user', content: HOSTILE }] } },
  { route: 'threads', body: { tool_outputs: [{ tool_call_id: 'c1', output: HOSTILE }] } },
  { route: 'threads', body: { instructions: HOSTILE } },
  { route: 'images', body: { prompt: HOSTILE } },
  { route: 'capabilities', body: { input: { type: 'input_text', text: HOSTILE } } },
];

let app: FastifyInstance;
const handler = vi.fn(async () => ({ reached: true }));

async function build(identity: { organizationId?: string } = { organizationId: 'org_1' }): Promise<void> {
  app = Fastify();
  app.addHook('onRequest', async (request) => {
    (request as unknown as { organizationId?: string }).organizationId = identity.organizationId;
  });
  for (const route of ['chat', 'responses', 'agents', 'threads', 'images', 'capabilities'] as const) {
    app.post(`/${route}`, { preHandler: [moderationGuard({ route })] }, handler);
  }
  await app.ready();
}

beforeEach(() => {
  resolvePolicyMock.mockReset().mockResolvedValue(POLICY);
  evaluateMock.mockReset();
  handler.mockClear();
  classifierFlagsHostileText();
});

afterEach(async () => {
  await app?.close();
});

describe('moderationGuard (R0-22)', () => {
  it.each(CASES)('blocks the same payload on $route in shape %#', async ({ route, body }) => {
    await build();
    const res = await app.inject({ method: 'POST', url: `/${route}`, payload: body as object });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('content_moderation_blocked');
    expect(res.json().error.policy).toBe('block-policy');
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets clean content through to the handler', async () => {
    await build();
    for (const { route } of CASES) {
      const res = await app.inject({
        method: 'POST',
        url: `/${route}`,
        payload: { messages: [{ role: 'user', content: 'a clean question' }], input: 'clean', prompt: 'clean', task: 'clean' },
      });
      expect(res.statusCode).toBe(200);
    }
    expect(handler).toHaveBeenCalledTimes(CASES.length);
  });

  it('a moderation outage is a 503 and never reaches the handler', async () => {
    await build();
    evaluateMock.mockResolvedValue({ allowed: false, reason: 'moderation_fail_closed', flaggedCategories: [] });
    const res = await app.inject({ method: 'POST', url: '/chat', payload: { messages: [{ role: 'user', content: 'hi' }] } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('moderation_unavailable');
    expect(handler).not.toHaveBeenCalled();
  });

  it('an unreadable policy store is a 503, not a pass', async () => {
    await build();
    resolvePolicyMock.mockResolvedValue('unavailable');
    const res = await app.inject({ method: 'POST', url: '/chat', payload: { messages: [{ role: 'user', content: 'hi' }] } });
    expect(res.statusCode).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a request with nothing to screen is not classified', async () => {
    await build();
    const res = await app.inject({ method: 'POST', url: '/chat', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it('a principal without an organization is left to the auth/tenant guards', async () => {
    await build({});
    const res = await app.inject({ method: 'POST', url: '/chat', payload: { messages: [{ role: 'user', content: HOSTILE }] } });
    expect(res.statusCode).toBe(200);
  });
});

// ─── Structural invariant ───────────────────────────────────────────────────

const SRC = join(__dirname, '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      walk(full, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Files that reach the orchestration engine / chat processor with caller content. */
const ENGINE_ENTRY = /getOrchestrationEngine\(|orchestrationEngine\.(execute|executeStream)|processChatRequest\(/;
const GATE = /moderationGuard\(|screenInferenceInput\(|screenChatInput\(/;

/** Engine-reaching files that legitimately do not screen, with the reason. */
const EXEMPT: Record<string, string> = {
  'routes/orchestration/orchestration-routes.ts': 'GET strategy listing; no caller content reaches a model',
  'routes/chat/client-disconnect-guard.ts': 'abort helper; mentions the engine in a comment only',
  'routes/pdf/pdf-routes.ts': 'multipart upload; the prompt is read after parsing (tracked as a residual risk)',
  'routes/chat/chat-streaming-handler.ts':
    'streaming half of chat-routes.ts, called only after its input moderation (screenChatInput)',
};

describe('every route and worker that reaches the engine screens its input (R0-22)', () => {
  const files = [...walk(join(SRC, 'routes')), ...walk(join(SRC, 'workers'))].map((f) => ({
    rel: relative(SRC, f).split('\\').join('/'),
    text: readFileSync(f, 'utf8'),
  }));

  it('finds the engine-reaching files it expects to guard (the scan is not vacuous)', () => {
    const reaching = files.filter((f) => ENGINE_ENTRY.test(f.text)).map((f) => f.rel);
    expect(reaching).toEqual(
      expect.arrayContaining([
        'routes/chat/chat-routes.ts',
        'routes/responses/responses-routes.ts',
        'routes/extended-thinking/extended-thinking-routes.ts',
        'routes/capabilities/capabilities-routes.ts',
        'workers/batch-worker.ts',
        'workers/thread-run-worker.ts',
        'workers/chat-request-worker.ts',
      ])
    );
  });

  it.each([
    'routes/agents/agents-routes.ts',
    'routes/threads/threads-routes.ts',
    'routes/collective-intelligence/ci-routes.ts',
    'routes/images/images-routes.ts',
    'routes/videos/videos-routes.ts',
    'routes/audio/audio-routes.ts',
  ])('%s (engine reached through a service) references the shared gate', (rel) => {
    const file = files.find((f) => f.rel === rel)!;
    expect(GATE.test(file.text), `${rel} has no moderation gate`).toBe(true);
  });

  it.each(files.filter((f) => ENGINE_ENTRY.test(f.text)).map((f) => [f.rel, f.text] as const))(
    '%s references the shared gate',
    (rel, text) => {
      if (EXEMPT[rel]) return;
      expect(GATE.test(text), `${rel} reaches the engine without the moderation gate`).toBe(true);
    }
  );

  it('the realtime route, which talks to the provider directly, also screens', () => {
    const realtime = files.find((f) => f.rel === 'routes/realtime/realtime-routes.ts')!;
    expect(GATE.test(realtime.text)).toBe(true);
  });

  it('the collective SSE branch of the chat route is windowed and carries the anonymous tripwire', () => {
    const chat = files.find((f) => f.rel === 'routes/chat/chat-streaming-handler.ts')!.text;
    const start = chat.indexOf('for await (const chunk of orchestrationEngine.executeStream(');
    expect(start).toBeGreaterThan(0);
    const branch = chat.slice(start, start + 4000);
    // Both cares live in the shared execution envelope, which the branch calls
    // on every delta.
    expect(branch).toContain('await envelope.screenStreamDelta(');
    const envelope = readFileSync(join(SRC, 'services', 'chat-execution-envelope.ts'), 'utf8');
    const screen = envelope.slice(envelope.indexOf('async screenStreamDelta('));
    expect(screen.slice(0, 2000)).toContain('anonymousOutputViolation(');
    expect(screen.slice(0, 2000)).toContain('this.moderator.push(delta)');
  });
});
