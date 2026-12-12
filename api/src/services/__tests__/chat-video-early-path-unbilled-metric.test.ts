// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The chat early path for video generation charges zero (`cost_usd: 0` and
 * `totalCostOverride: 0`). That is a known gap; this suite pins that the gap is
 * counted in `ci_media_unbilled_total{path="chat_video_early"}` and that the
 * counter changes nothing the client or the billing tracker sees.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from 'pino';
import type { ChatRequest } from '@/types';

const generateVideo = vi.fn();
vi.mock('@/services/video-orchestration-service', () => ({
  VideoOrchestrationService: class {
    generateVideo = generateVideo;
  },
}));

const trackChatUsage = vi.fn();
vi.mock('@/services/billing-usage-tracker', () => ({
  trackChatUsage: (...args: unknown[]) => trackChatUsage(...args),
}));

vi.mock('@/cache/cache-service', () => ({
  getCacheService: () => ({ get: vi.fn().mockResolvedValue({ hit: false }) }),
}));

vi.mock('@/services/request-logger', () => ({
  getRequestLogger: () => ({}),
}));

vi.mock('@/services/broadcast-emit-hook', () => ({
  emitBroadcastTrace: vi.fn(),
}));

import { processChatRequest } from '@/services/chat-request-processor';
import { mediaUnbilledTotal } from '@/observability/ci-metrics';

function makeLog(): Logger {
  const noop = () => undefined;
  const log = {
    info: vi.fn(noop),
    warn: vi.fn(noop),
    error: vi.fn(noop),
    debug: vi.fn(noop),
    trace: vi.fn(noop),
    fatal: vi.fn(noop),
    child: () => log,
    level: 'info',
  };
  return log as unknown as Logger;
}

async function unbilledVideoEarly(): Promise<number> {
  const metric = await mediaUnbilledTotal.get();
  return (
    metric.values.find((v) => v.labels.path === 'chat_video_early' && v.labels.modality === 'video')
      ?.value ?? 0
  );
}

const VIDEO_REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'Please create a short video of a sunset using Sora' }],
};

const orchestrationEngine = {
  execute: vi.fn(() => {
    throw new Error('the video early path must not reach the orchestration engine');
  }),
};

describe('chat video early path: unbilled media counter', () => {
  const ORIGINAL_FLAG = process.env.MEDIA_COST_NULL_ON_UNKNOWN;

  beforeEach(() => {
    vi.clearAllMocks();
    trackChatUsage.mockResolvedValue(undefined);
    generateVideo.mockResolvedValue({
      videos: [{ url: 'https://example.com/v.mp4' }],
      modelUsed: 'video-fixture',
      provider: 'fixture-provider',
      durationMs: 1200,
      attempts: [],
    });
  });

  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.MEDIA_COST_NULL_ON_UNKNOWN;
    else process.env.MEDIA_COST_NULL_ON_UNKNOWN = ORIGINAL_FLAG;
  });

  it('counts a completed video and still charges zero', async () => {
    const before = await unbilledVideoEarly();

    const result = await processChatRequest({
      chatRequest: VIDEO_REQUEST,
      orchestrationEngine: orchestrationEngine as never,
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-video-early',
      log: makeLog(),
    });

    expect(await unbilledVideoEarly()).toBe(before + 1);
    expect(orchestrationEngine.execute).not.toHaveBeenCalled();
    // Behavior is unchanged: zero everywhere, same response shape.
    expect(result.response.ailin_metadata).toMatchObject({ cost_usd: 0 });
    expect(trackChatUsage).toHaveBeenCalledTimes(1);
    expect(trackChatUsage.mock.calls[0][0]).toMatchObject({
      totalCostOverride: 0,
      totalTokensOverride: 0,
    });
  });

  it('default (flag unset): identical cost_usd: 0, same as the baseline above', async () => {
    delete process.env.MEDIA_COST_NULL_ON_UNKNOWN;
    const result = await processChatRequest({
      chatRequest: VIDEO_REQUEST,
      orchestrationEngine: orchestrationEngine as never,
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-video-early-default',
      log: makeLog(),
    });
    expect(result.response.ailin_metadata).toMatchObject({ cost_usd: 0 });
  });

  it('MEDIA_COST_NULL_ON_UNKNOWN=on: cost_usd becomes null on the wire, billing untouched', async () => {
    process.env.MEDIA_COST_NULL_ON_UNKNOWN = 'on';

    const result = await processChatRequest({
      chatRequest: VIDEO_REQUEST,
      orchestrationEngine: orchestrationEngine as never,
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-video-early-null',
      log: makeLog(),
    });

    expect(result.response.ailin_metadata).toMatchObject({ cost_usd: null });
    // The wallet-facing override is a SEPARATE literal and must stay 0/0
    // regardless of the flag: this is an observability-only change.
    expect(trackChatUsage).toHaveBeenCalledTimes(1);
    expect(trackChatUsage.mock.calls[0][0]).toMatchObject({
      totalCostOverride: 0,
      totalTokensOverride: 0,
    });
  });

  it('any value other than the literal "on" behaves as off', async () => {
    process.env.MEDIA_COST_NULL_ON_UNKNOWN = 'true';
    const result = await processChatRequest({
      chatRequest: VIDEO_REQUEST,
      orchestrationEngine: orchestrationEngine as never,
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-video-early-truthy',
      log: makeLog(),
    });
    expect(result.response.ailin_metadata).toMatchObject({ cost_usd: 0 });
  });

  it('does not count a video that failed', async () => {
    generateVideo.mockRejectedValue(new Error('provider exhausted'));
    const before = await unbilledVideoEarly();

    await expect(
      processChatRequest({
        chatRequest: VIDEO_REQUEST,
        orchestrationEngine: orchestrationEngine as never,
        organizationId: 'org-1',
        userId: 'user-1',
        requestId: 'req-video-early-fail',
        log: makeLog(),
      })
    ).rejects.toThrow('provider exhausted');

    expect(await unbilledVideoEarly()).toBe(before);
    expect(trackChatUsage).not.toHaveBeenCalled();
  });
});
