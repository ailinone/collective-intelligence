// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaPlannerStrategy: user-attached reference image seeding.
 *
 * `extractLastUserText` only reads the `text` parts of the last user message,
 * so an `image_url` attachment (the common "edit this photo..." case) used to
 * leave `runImageEdit` with nothing to edit. A reference image attached to the
 * triggering turn is now resolved into artifact index 0 before the turn loop
 * starts, so an `edit` action can target it directly with no prior `generate`.
 *
 * Mirrors the mocking style of `media-planner-strategy.edit-action.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';
import type { CapabilityModeResult } from '@/routes/capabilities/capabilities-routes';
import { EgressBlockedError } from '@/broadcast/infrastructure/destinations/safe-http';

const persistMediaPlanRunMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../media-planner-repository', () => ({
  persistMediaPlanRun: (...args: unknown[]) => persistMediaPlanRunMock(...args),
}));

const imageSizeMock = vi.fn().mockReturnValue({ width: 1024, height: 1024, type: 'png' });
vi.mock('image-size', () => ({ imageSize: (...args: unknown[]) => imageSizeMock(...args) }));

// `resolveUserImageAttachmentArtifact` fetches remote (http/https) reference
// images through the project's shared SSRF-safe egress guard (`safeFetch`,
// in `@/broadcast/infrastructure/destinations/safe-http`) rather than a bare
// `fetch()`, since a user-controlled URL is exactly what that guard exists for.
// Mocked at module level (same as every other real safeFetch consumer's
// tests) rather than exercised over real DNS/network, which would be both
// flaky and require actually reaching example.com in CI.
const safeFetchMock = vi.fn();
vi.mock('@/broadcast/infrastructure/destinations/safe-http', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/broadcast/infrastructure/destinations/safe-http')>();
  return {
    ...actual,
    safeFetch: (...args: unknown[]) => safeFetchMock(...args),
  };
});

const { MediaPlannerStrategy } = await import('../media-planner-strategy');

function makeImageRequest(text: string, imageUrl: string): ChatRequest {
  return {
    model: 'auto',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image_url', image_url: { url: imageUrl } },
        ],
      },
    ],
  };
}

function makeInvoker(overrides: Partial<CapabilityInvoker> = {}): CapabilityInvoker {
  return {
    chat: vi.fn().mockRejectedValue(new Error('chat() not stubbed for this test')),
    transcribe: vi.fn().mockRejectedValue(new Error('not implemented')),
    synthesize: vi.fn().mockRejectedValue(new Error('not implemented')),
    translate: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateVideo: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateImage: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateFile: vi.fn().mockRejectedValue(new Error('not implemented')),
    ...overrides,
  };
}

function makeContext(
  models: Model[],
  invoker: CapabilityInvoker,
  overrides: Partial<OrchestrationContext> = {}
): OrchestrationContext {
  return {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-test',
    models,
    taskType: 'creative',
    contextSize: 1000,
    invoker,
    ...overrides,
  };
}

function chatJson(value: unknown) {
  return {
    id: 'r',
    object: 'chat.completion' as const,
    created: 0,
    model: 'planner-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant' as const, content: JSON.stringify(value) },
        finish_reason: 'stop' as const,
        logprobs: null,
      },
    ],
  };
}

beforeEach(() => {
  persistMediaPlanRunMock.mockClear();
  imageSizeMock.mockClear();
  imageSizeMock.mockReturnValue({ width: 1024, height: 1024, type: 'png' });
  safeFetchMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MediaPlannerStrategy: reference image attachment seeding', () => {
  it('edits a data: URI reference image directly, with no generate turn needed', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'remove the background' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const attachedBytes = Buffer.from('attached photo bytes').toString('base64');
    const editedB64 = Buffer.from('edited photo bytes').toString('base64');
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ b64_json: editedB64 }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest(
        'remove the background from this photo',
        `data:image/png;base64,${attachedBytes}`
      ),
      context
    );

    expect(capabilityDispatcher).toHaveBeenCalledTimes(1);
    expect(capabilityDispatcher.mock.calls[0][1]).toMatchObject({
      prompt: 'remove the background',
      image_base64: attachedBytes,
    });
    expect(result.artifacts).toHaveLength(2); // seeded reference + edited
    const plan = result.metadata.plan as Array<{ outcome: { type: string; success?: boolean } }>;
    const editTurn = plan.find((t) => t.outcome.type === 'edit_result');
    expect(editTurn?.outcome.success).toBe(true);
  });

  it('fetches an http(s) reference image via the SSRF-safe egress guard and edits it', async () => {
    const remoteBytes = Buffer.from('remote photo bytes');
    safeFetchMock.mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'image/jpeg' },
      body: remoteBytes,
      redirects: 0,
    });

    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'make it black and white' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const editedB64 = Buffer.from('bw photo bytes').toString('base64');
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ b64_json: editedB64 }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest('make this black and white', 'https://example.com/photo.jpg'),
      context
    );

    expect(safeFetchMock).toHaveBeenCalledWith('https://example.com/photo.jpg', expect.anything());
    expect(capabilityDispatcher).toHaveBeenCalledTimes(1);
    expect(capabilityDispatcher.mock.calls[0][1]).toMatchObject({
      image_base64: remoteBytes.toString('base64'),
    });
    expect(result.artifacts).toHaveLength(2);
  });

  it('falls back to the prior no-artifact behavior when the attachment fetch fails', async () => {
    safeFetchMock.mockResolvedValue({
      status: 404,
      statusText: 'Not Found',
      headers: {},
      body: Buffer.alloc(0),
      redirects: 0,
    });

    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'make it black and white' }))
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'could not edit',
          unmetConstraints: ['no source image'],
        })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn();

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest('make this black and white', 'https://example.com/missing.jpg'),
      context
    );

    expect(capabilityDispatcher).not.toHaveBeenCalled();
    expect(result.artifacts ?? []).toHaveLength(0);
    const plan = result.metadata.plan as Array<{ outcome: { type: string; success?: boolean } }>;
    expect(plan[0].outcome).toMatchObject({ type: 'edit_result', success: false });
  });

  it('falls back gracefully when the SSRF egress guard blocks the URL (e.g. resolves to a private IP)', async () => {
    safeFetchMock.mockRejectedValue(
      new EgressBlockedError('ip_blocked', 'hostname resolves to forbidden address 169.254.169.254')
    );

    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'edit it' }))
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'could not edit',
          unmetConstraints: ['no source image'],
        })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn();

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest('edit it', 'http://169.254.169.254/latest/meta-data'),
      context
    );

    expect(capabilityDispatcher).not.toHaveBeenCalled();
    expect(result.artifacts ?? []).toHaveLength(0);
    const plan = result.metadata.plan as Array<{ outcome: { type: string; success?: boolean } }>;
    expect(plan[0].outcome).toMatchObject({ type: 'edit_result', success: false });
  });

  it('ignores a fetched URL whose content-type is not an image (even on 200)', async () => {
    safeFetchMock.mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/html' },
      body: Buffer.from('<html>not an image</html>'),
      redirects: 0,
    });

    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'edit it' }))
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'could not edit',
          unmetConstraints: ['no source image'],
        })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn();

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest('edit it', 'https://example.com/not-an-image'),
      context
    );

    expect(capabilityDispatcher).not.toHaveBeenCalled();
    expect(result.artifacts ?? []).toHaveLength(0);
  });

  it('ignores an attachment with an unsupported URL scheme (fails closed, no throw)', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'edit it' }))
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'could not edit',
          unmetConstraints: ['no source image'],
        })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn();

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(
      makeImageRequest('edit it', 'ftp://example.com/photo.jpg'),
      context
    );

    expect(capabilityDispatcher).not.toHaveBeenCalled();
    expect(result.artifacts ?? []).toHaveLength(0);
  });

  it('tells the planner about the seeded image but keeps the user request text unchanged elsewhere', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'remove the background' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const context = makeContext([], makeInvoker({ chat: invokerChat }));
    const attachedBytes = Buffer.from('attached photo bytes').toString('base64');
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ b64_json: Buffer.from('edited').toString('base64') }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    await strategy.execute(
      makeImageRequest(
        'remove the background from this photo',
        `data:image/png;base64,${attachedBytes}`
      ),
      context
    );

    for (const call of invokerChat.mock.calls) {
      const userMessage = (call[0] as Array<{ role: string; content: string }>).find(
        (m) => m.role === 'user'
      );
      expect(userMessage?.content).toContain('remove the background from this photo');
      expect(userMessage?.content).toContain('artifact index 0');
    }
    const persisted = persistMediaPlanRunMock.mock.calls[0][0] as {
      state: { originalRequest: string };
    };
    expect(persisted.state.originalRequest).toBe('remove the background from this photo');
  });

  it('does not mention the planner note or count the seeded image in the degraded summary', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'remove the background' }))
      // The best-effort localization call fails, so the deterministic text is returned.
      .mockRejectedValueOnce(new Error('localization unavailable'));
    const context = makeContext([], makeInvoker({ chat: invokerChat }));
    const attachedBytes = Buffer.from('attached photo bytes').toString('base64');
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ b64_json: Buffer.from('edited').toString('base64') }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher, maxTurns: 1 });
    const result = await strategy.execute(
      makeImageRequest(
        'remove the background from this photo',
        `data:image/png;base64,${attachedBytes}`
      ),
      context
    );

    expect(result.metadata.stopReason).not.toBe('final');
    const content = result.finalResponse.choices[0].message.content as string;
    expect(content).toContain('"remove the background from this photo"');
    expect(content).not.toContain('reference image was attached');
    expect(content).toContain('1 artifact(s) were produced before stopping.');
  });
});
