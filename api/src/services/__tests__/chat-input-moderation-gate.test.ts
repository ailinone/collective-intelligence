// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 Fase B / R0-22 — chat input moderation gate.
 *
 * The gate screens everything a chat request sends to a model (every role,
 * string or content-part array, tool-call arguments) against the effective
 * policy BEFORE any billing hold or provider call. A block decision maps to a
 * structured 400 `content_moderation_blocked`; a moderation outage to a 503
 * `moderation_unavailable`; an allow decision returns null (proceed).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

import {
  screenChatInput,
  type ChatInputForModeration,
} from '@/services/chat-input-moderation-gate';

const POLICY = { name: 'default', tenant: null, floor: null, failClosed: true, tenantBlocks: true };

function makeInput(overrides: Partial<ChatInputForModeration> = {}): ChatInputForModeration {
  return {
    organizationId: 'org_1',
    requestId: 'req_1',
    messages: [{ role: 'user', content: 'hello there' }],
    ...overrides,
  };
}

function screenedTexts(): string[] {
  return (evaluateMock.mock.calls[0][1] as { texts: string[] }).texts;
}

describe('screenChatInput (V3-0005, R0-22)', () => {
  beforeEach(() => {
    resolvePolicyMock.mockReset().mockResolvedValue(POLICY);
    evaluateMock.mockReset().mockResolvedValue({ allowed: true, flaggedCategories: [] });
  });

  it('allowed → null (request proceeds)', async () => {
    const gate = await screenChatInput(makeInput());
    expect(gate).toBeNull();
    expect(evaluateMock).toHaveBeenCalledWith(
      POLICY,
      expect.objectContaining({ organizationId: 'org_1', surface: 'input', texts: ['hello there'] })
    );
  });

  it('blocked decision → structured 400 with content_moderation_blocked', async () => {
    evaluateMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_blocked',
      policyName: 'default',
      flaggedCategories: ['violence'],
    });
    const gate = await screenChatInput(makeInput());
    expect(gate?.status).toBe(400);
    expect(gate?.body.error.code).toBe('content_moderation_blocked');
    expect(gate?.body.error.policy).toBe('default');
    expect(gate?.body.error.categories).toEqual(['violence']);
  });

  it('fail-closed decision → 503 moderation_unavailable (a retryable outage, not a verdict)', async () => {
    evaluateMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_fail_closed',
      flaggedCategories: [],
    });
    const gate = await screenChatInput(makeInput());
    expect(gate?.status).toBe(503);
    expect(gate?.body.error.code).toBe('moderation_unavailable');
  });

  it('an unreadable policy store (resolvePolicy → unavailable) is a 503, never an allow', async () => {
    resolvePolicyMock.mockResolvedValue('unavailable');
    const gate = await screenChatInput(makeInput());
    expect(gate?.status).toBe(503);
    expect(evaluateMock).not.toHaveBeenCalled();
  });

  it('screens ALL roles, not just user messages', async () => {
    await screenChatInput(
      makeInput({
        messages: [
          { role: 'system', content: 'be nice' },
          { role: 'user', content: 'first' },
          { role: 'assistant', content: 'ok' },
          { role: 'tool', content: 'tool output' },
          { role: 'user', content: 'second' },
        ],
      })
    );
    const joined = screenedTexts().join('\n');
    for (const fragment of ['be nice', 'first', 'ok', 'tool output', 'second']) {
      expect(joined).toContain(fragment);
    }
  });

  it('SO095-F02: the same text as a content-part array reaches the classifier', async () => {
    await screenChatInput(
      makeInput({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'the harmful sentence' },
              { type: 'image_url', image_url: { url: 'https://img.test/a.png' } },
            ],
          },
        ],
      })
    );
    expect(screenedTexts().join('\n')).toContain('the harmful sentence');
    expect((evaluateMock.mock.calls[0][1] as { images: string[] }).images).toEqual([
      'https://img.test/a.png',
    ]);
  });

  it('assistant tool-call arguments are screened', async () => {
    await screenChatInput(
      makeInput({
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"q":"bad words"}' } }],
          },
        ],
      })
    );
    expect(screenedTexts().join('\n')).toContain('bad words');
  });

  it('audio, video and file parts are reported as unscreenable media', async () => {
    await screenChatInput(
      makeInput({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
              { type: 'file', file: { file_id: 'f1' } },
            ],
          },
        ],
      })
    );
    expect((evaluateMock.mock.calls[0][1] as { unscreenableMedia: string[] }).unscreenableMedia).toEqual([
      'audio',
      'file',
    ]);
  });

  it('a request with nothing to screen never calls the service', async () => {
    const gate = await screenChatInput(makeInput({ messages: [{ role: 'user', content: '   ' }] }));
    expect(gate).toBeNull();
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it('no policy applies (resolvePolicy → null) → allow without classifying', async () => {
    resolvePolicyMock.mockResolvedValue(null);
    const gate = await screenChatInput(makeInput());
    expect(gate).toBeNull();
    expect(evaluateMock).not.toHaveBeenCalled();
  });

  it('the end user billing organization policy applies too, and a block there rejects', async () => {
    evaluateMock.mockImplementation(async (_policy: unknown, params: { organizationId: string }) =>
      params.organizationId === 'org_user'
        ? { allowed: false, reason: 'moderation_blocked', policyName: 'user-org', flaggedCategories: [] }
        : { allowed: true, flaggedCategories: [] }
    );
    const gate = await screenChatInput(makeInput({ billingOrganizationId: 'org_user' }));
    expect(gate?.status).toBe(400);
    expect(gate?.body.error.policy).toBe('user-org');
    expect(resolvePolicyMock.mock.calls.map((c) => (c[0] as { organizationId: string }).organizationId)).toEqual([
      'org_1',
      'org_user',
    ]);
  });

  it('anonymous traffic is flagged to the policy resolver', async () => {
    await screenChatInput(makeInput({ anonymous: true }));
    expect(resolvePolicyMock).toHaveBeenCalledWith(expect.objectContaining({ anonymous: true }));
  });

  it('more text than MODERATION_MAX_CHUNKS windows is refused (default) rather than half-screened', async () => {
    vi.stubEnv('MODERATION_CHUNK_CHARS', '100');
    vi.stubEnv('MODERATION_MAX_CHUNKS', '2');
    try {
      const gate = await screenChatInput(
        makeInput({ messages: [{ role: 'user', content: 'a'.repeat(1000) }] })
      );
      expect(gate?.status).toBe(400);
      expect(evaluateMock).not.toHaveBeenCalled();

      vi.stubEnv('MODERATION_INPUT_OVERFLOW', 'screen_recent');
      const recent = await screenChatInput(
        makeInput({ messages: [{ role: 'user', content: 'a'.repeat(1000) }] })
      );
      expect(recent).toBeNull();
      expect(screenedTexts()).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('gate errors themselves fail closed (structured 503, not a crash)', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('unexpected'));
    const gate = await screenChatInput(makeInput());
    expect(gate?.status).toBe(503);
    expect(gate?.body.error.code).toBe('moderation_unavailable');
  });
});
