// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0021 — sendSSEError must not forward raw upstream error text.
 *
 * Raw `Error`s reaching sendSSEError are frequently unwrapped provider/system
 * failures (vendor URLs, model ids, billing text, internal hostnames). Only
 * `ApplicationError` subclasses — whose messages every throw site constructs
 * deliberately — are trusted to the wire; everything else gets the stable
 * sanitized envelope, and the `code` companion is withheld too (Node system
 * codes ride on plain Errors).
 */
import { describe, expect, it, vi } from 'vitest';

import { sendSSEError } from '../sse';
import {
  ApplicationError,
  ContextWindowExceededError,
  ProviderError,
} from '../custom-errors';

const fakeReply = () => {
  const writes: string[] = [];
  return {
    writes,
    reply: { raw: { write: (chunk: string) => (writes.push(chunk), true) } } as never,
  };
};

const parseFrame = (write: string) => JSON.parse(write.replace(/^data: /, '').trim());

describe('sendSSEError — trust boundary (CI-CHAT-0021)', () => {
  it('raw Error: upstream/vendor detail is replaced by the sanitized envelope', () => {
    const { reply, writes } = fakeReply();
    sendSSEError(
      reply,
      new Error(
        'POST https://api.some-vendor.com/v1/chat/completions failed: model gpt-x-huge not authorized for org acme-internal'
      )
    );
    expect(writes).toHaveLength(1);
    const frame = parseFrame(writes[0]);
    expect(writes[0]).not.toContain('some-vendor.com');
    expect(writes[0]).not.toContain('gpt-x-huge');
    expect(writes[0]).not.toContain('acme-internal');
    expect(frame.choices[0].message.content).toMatch(/^Upstream provider error while streaming/);
    expect(frame.ailin_metadata).toBeUndefined();
  });

  it('plain Error with a system code: message sanitized AND code companion withheld', () => {
    const { reply, writes } = fakeReply();
    const err = new Error('connect ECONNREFUSED 10.0.0.5:443');
    (err as Error & { code?: string }).code = 'ECONNREFUSED';
    sendSSEError(reply, err);
    const frame = parseFrame(writes[0]);
    expect(frame.choices[0].message.content).toMatch(/^Upstream provider error while streaming/);
    expect(frame.ailin_metadata).toBeUndefined();
  });

  it('classified ApplicationError: user-facing message passes verbatim with its code', () => {
    const { reply, writes } = fakeReply();
    sendSSEError(
      reply,
      new ContextWindowExceededError(
        'Request context size exceeds the model context window. Reduce the request.'
      )
    );
    const frame = parseFrame(writes[0]);
    expect(frame.choices[0].message.content).toContain('Reduce the request');
    expect(frame.ailin_metadata).toEqual({ type: 'error', code: 'context_exceeded' });
  });

  it('ProviderError: deliberate provider-naming message is product text and passes', () => {
    const { reply, writes } = fakeReply();
    sendSSEError(reply, new ProviderError('Provider openai rate limit exceeded', 'openai', 429, 'provider_rate_limit'));
    const frame = parseFrame(writes[0]);
    expect(frame.choices[0].message.content).toBe('Provider openai rate limit exceeded');
    expect(frame.ailin_metadata).toEqual({ type: 'error', code: 'provider_rate_limit' });
  });

  it('curated plain-text messages survive only when wrapped as ApplicationError', () => {
    const { reply, writes } = fakeReply();
    sendSSEError(
      reply,
      new ApplicationError('Upstream provider error while streaming (request req-123).', 502, 'upstream_stream_error')
    );
    const frame = parseFrame(writes[0]);
    expect(frame.choices[0].message.content).toContain('req-123');
    expect(frame.ailin_metadata).toEqual({ type: 'error', code: 'upstream_stream_error' });
  });
});
