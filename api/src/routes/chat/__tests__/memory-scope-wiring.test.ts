// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Chat completions wiring for end-user memory (R0-21 / S1-07).
 *
 * - The memory scope and end-user subject are server-set only: a client that
 *   sends them has them stripped by normalizeChatRequest.
 * - The route resolves the scope after input moderation and writes memory
 *   only on success paths: after output moderation for non-streaming, on a
 *   completed (not failed, not aborted, not vetoed) stream otherwise.
 */
import { describe, expect, it } from 'vitest';
import { normalizeChatRequest } from '../chat-routes';
import type { ChatRequest } from '@/types';
import { readChatExecutionEnvelopeSource, readChatPathSource } from './chat-path-sources';

const SOURCE = readChatPathSource();
const ENVELOPE = readChatExecutionEnvelopeSource();

describe('normalizeChatRequest — memory fields', () => {
  it('strips a client-supplied memory scope and end-user subject, keeps user and the opt-out', () => {
    const r = normalizeChatRequest({
      messages: [{ role: 'user', content: 'hi' }],
      user: 'alice',
      ailin_memory: false,
      ailin_memory_scope: {
        organizationId: 'org',
        subjectId: '11111111-1111-4111-8111-111111111111',
        source: 'authenticated_user',
      },
      ailin_end_user: { subjectId: '11111111-1111-4111-8111-111111111111', source: 'acting_user' },
    } as ChatRequest);
    expect(r.ailin_memory_scope).toBeUndefined();
    expect(r.ailin_end_user).toBeUndefined();
    expect(r.user).toBe('alice');
    expect(r.ailin_memory).toBe(false);
  });
});

describe('chat-routes memory lifecycle (source invariants)', () => {
  it('resolves the memory scope after input moderation', () => {
    const moderation = SOURCE.indexOf('await screenChatInput(');
    const prepare = SOURCE.indexOf('await prepareEndUserMemory(chatRequest');
    expect(moderation).toBeGreaterThan(0);
    expect(prepare).toBeGreaterThan(moderation);
  });

  it('commits memory only after output moderation on the non-streaming path', () => {
    const outputModeration = SOURCE.indexOf('await envelope.moderateFinalOutput(');
    const commit = SOURCE.indexOf('envelope.commitMemory()', outputModeration);
    expect(outputModeration).toBeGreaterThan(0);
    expect(commit).toBeGreaterThan(outputModeration);
  });

  it('commits on streaming paths only when the stream completed cleanly', () => {
    // Every path commits through the execution envelope, which never commits a
    // vetoed answer (the collective branch used to skip that check).
    expect(ENVELOPE).toMatch(
      /commitMemory\(\): void \{\s*if \(this\.vetoed\) return;\s*this\.init\.memory\?\.commit\(\);/
    );
    expect(SOURCE).toMatch(/if \(!collectiveFailed\) \{\s*envelope\.commitMemory\(\);/);
    expect(SOURCE.match(/envelope\.commitMemory\(\)/g)).toHaveLength(3);
    expect(SOURCE.match(/endUserMemory\??\.commit\(\)/g)).toBeNull();
  });

  it('documents `user` and `ailin_memory` in the request schema', () => {
    expect(SOURCE).toMatch(/\n {6}user: \{\n {8}type: 'string',/);
    expect(SOURCE).toMatch(/\n {6}ailin_memory: \{\n {8}type: 'boolean',/);
  });
});
