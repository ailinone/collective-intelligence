// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * ADR-029 / R0-22 — streamed output moderation (StreamOutputModerator).
 *
 * Contract: the policy is resolved once, on the first delta; a stream no
 * policy covers is never classified; a window is screened once it holds
 * STREAM_MODERATION_WINDOW_CHARS; a violation vetoes the stream; a moderation
 * service that cannot answer vetoes too while the platform fails closed
 * (MODERATION_FAIL_MODE=open keeps the old availability-first behaviour).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
  StreamOutputModerator,
  STREAM_MODERATION_REFUSAL,
  STREAM_MODERATION_WINDOW_CHARS,
} from '@/services/stream-output-veto';
import { moderateChunkStream } from '@/services/inference-moderation-gate';

const POLICY = { name: 'default', tenant: null, floor: null, failClosed: true, tenantBlocks: true };
const WINDOW = 'x'.repeat(STREAM_MODERATION_WINDOW_CHARS);

beforeEach(() => {
  resolvePolicyMock.mockReset().mockResolvedValue(POLICY);
  evaluateMock.mockReset().mockResolvedValue({ allowed: true, flaggedCategories: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('StreamOutputModerator (ADR-029)', () => {
  it('below the window nothing is classified', async () => {
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    expect(await m.push('short')).toEqual({ action: 'allow' });
    expect(evaluateMock).not.toHaveBeenCalled();
  });

  it('a full window is screened as output and allowed', async () => {
    const m = new StreamOutputModerator({ organizationId: 'org_1', requestId: 'req_1' });
    expect(await m.push(WINDOW)).toEqual({ action: 'allow' });
    expect(evaluateMock).toHaveBeenCalledWith(
      POLICY,
      expect.objectContaining({ organizationId: 'org_1', surface: 'output', texts: [WINDOW] })
    );
  });

  it('a policy violation vetoes with policy and categories', async () => {
    evaluateMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_blocked',
      policyName: 'default',
      flaggedCategories: ['hate'],
    });
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    expect(await m.push(WINDOW)).toEqual({
      action: 'veto',
      policyName: 'default',
      categories: ['hate'],
      reason: 'policy',
    });
  });

  it('R0-22: a classifier outage vetoes the stream (fail-closed), it no longer keeps streaming', async () => {
    evaluateMock.mockResolvedValue({ allowed: false, reason: 'moderation_fail_closed', flaggedCategories: [] });
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    const outcome = await m.push(WINDOW);
    expect(outcome.action).toBe('veto');
    expect(outcome.reason).toBe('unavailable');
  });

  it('a crash while classifying vetoes when the policy fails closed and skips when it does not', async () => {
    evaluateMock.mockRejectedValue(new Error('provider down'));
    const closed = new StreamOutputModerator({ organizationId: 'org_1' });
    expect((await closed.push(WINDOW)).action).toBe('veto');

    resolvePolicyMock.mockResolvedValue({ ...POLICY, failClosed: false });
    const open = new StreamOutputModerator({ organizationId: 'org_1' });
    expect((await open.push(WINDOW)).action).toBe('skip');
  });

  it('an unreadable policy store vetoes at the first window', async () => {
    resolvePolicyMock.mockResolvedValue('unavailable');
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    expect((await m.push(WINDOW)).action).toBe('veto');
  });

  it('a stream no policy covers is never classified and stops accumulating', async () => {
    resolvePolicyMock.mockResolvedValue(null);
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    expect((await m.push(WINDOW)).action).toBe('allow');
    expect((await m.push(WINDOW)).action).toBe('allow');
    expect(resolvePolicyMock).toHaveBeenCalledTimes(1);
    expect(evaluateMock).not.toHaveBeenCalled();
  });

  it('CHAT_STREAM_OUTPUT_MODERATION=false is the rollback: nothing is resolved or classified', async () => {
    vi.stubEnv('CHAT_STREAM_OUTPUT_MODERATION', 'false');
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    expect((await m.push(WINDOW)).action).toBe('allow');
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it('finish() screens the sub-window tail', async () => {
    const m = new StreamOutputModerator({ organizationId: 'org_1' });
    await m.push('tail text');
    await m.finish();
    expect(evaluateMock).toHaveBeenCalledWith(
      POLICY,
      expect.objectContaining({ texts: ['tail text'] })
    );
  });
});

describe('moderateChunkStream', () => {
  async function* chunks(deltas: string[]): AsyncGenerator<{ choices: Array<{ delta: { content: string } }> }> {
    for (const content of deltas) yield { choices: [{ delta: { content } }] };
  }

  it('passes an allowed stream through untouched', async () => {
    const out: string[] = [];
    for await (const c of moderateChunkStream(
      chunks(['a', 'b']),
      new StreamOutputModerator({ organizationId: 'org_1' })
    )) {
      out.push(c.choices[0].delta.content);
    }
    expect(out).toEqual(['a', 'b']);
  });

  it('replaces the chunk that trips with the refusal and stops pulling the source', async () => {
    evaluateMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_blocked',
      policyName: 'default',
      flaggedCategories: ['violence'],
    });
    let pulled = 0;
    async function* source(): AsyncGenerator<{ choices: Array<{ delta: { content: string } }> }> {
      for (const content of [WINDOW, 'after', 'never']) {
        pulled += 1;
        yield { choices: [{ delta: { content } }] };
      }
    }
    const out: string[] = [];
    for await (const c of moderateChunkStream(
      source(),
      new StreamOutputModerator({ organizationId: 'org_1' })
    )) {
      out.push(c.choices[0].delta.content);
    }
    expect(out).toEqual([STREAM_MODERATION_REFUSAL]);
    expect(pulled).toBe(1);
  });
});
