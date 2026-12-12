// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * POST/GET /v1/responses under AILIN_HIDE_MODELS.
 *
 * The Responses API builds its own envelope and never went through
 * applyBranding, so the top-level `model`, `ailin_metadata.models_used`,
 * `resolved_model`, `final_decider_*` and `fallback_chain` carried the real
 * ids on every path: the buffered POST, the streaming `ailin.metadata` frame
 * plus terminal envelope, and the stored object served by GET.
 *
 * Behavior is covered through the streaming driver (the testable core, same
 * approach as responses-streaming.test.ts). The buffered POST and GET handlers
 * need Fastify + Prisma + the engine, so they are pinned by wiring assertions
 * on the source, including the one that keeps billing on the RAW object.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({
  prisma: {
    requestLog: {
      upsert: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  getOrchestrationEngine: () => ({ executeStream: vi.fn() }),
  isOrchestrationEngineInitialized: () => true,
}));
vi.mock('@/services/billing-usage-tracker', () => ({
  trackChatUsage: vi.fn().mockResolvedValue(undefined),
}));

import { brandingConfig } from '@/config';
import type { ChatResponse } from '@/types';
import { streamResponse, type SSESink } from '../responses-routes';

const REAL = { model: 'zeta-large-9000', other: 'omega-mini-7b' };

class RecordingSink implements SSESink {
  public frames: string[] = [];
  write(chunk: string): boolean {
    this.frames.push(chunk);
    return true;
  }
  end(): void {
    /* not needed */
  }
  raw(): string {
    return this.frames.join('');
  }
  events(): Array<Record<string, unknown>> {
    return this.frames
      .filter((f) => f.startsWith('data: ') && !f.includes('[DONE]'))
      .map((f) => JSON.parse(f.slice('data: '.length).trim()) as Record<string, unknown>);
  }
}

async function* stream(): AsyncGenerator<ChatResponse> {
  yield {
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: REAL.model,
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: 'Hello' },
        finish_reason: null,
        logprobs: null,
      },
    ],
  };
  yield {
    id: 'c2',
    object: 'chat.completion',
    created: 1,
    model: REAL.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: ' world' },
        finish_reason: 'stop',
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    ailin_metadata: {
      strategy_used: 'consensus',
      models_used: [REAL.model, REAL.other],
      model_count: 2,
      execution_time_ms: 10,
      cost_usd: 0.002,
      cache_hit: false,
      resolved_model: REAL.model,
      final_decider_model_id: REAL.model,
    },
  };
}

describe('streamResponse: model identity on the wire', () => {
  beforeEach(() => {
    brandingConfig.hideModels = true;
  });
  afterEach(() => {
    brandingConfig.hideModels = false;
  });

  it('hides the real ids in the ailin.metadata frame and the terminal envelope', async () => {
    const sink = new RecordingSink();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_1',
      requestedModel: 'auto',
      startTime: Date.now(),
      brandingOptions: {},
    });
    expect(sink.raw()).not.toContain(REAL.model);
    expect(sink.raw()).not.toContain(REAL.other);

    const meta = sink.events().find((e) => e.type === 'ailin.metadata') as {
      ailin_metadata: Record<string, unknown>;
    };
    expect(meta.ailin_metadata).toMatchObject({
      models_used: [brandingConfig.brandName],
      strategy_used: 'consensus',
      resolved_model: brandingConfig.brandName,
      final_decider_model_id: brandingConfig.brandName,
      total_cost: 0.002,
    });
  });

  it('masks even when the caller passes no branding options at all', async () => {
    const sink = new RecordingSink();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_2',
      requestedModel: 'auto',
      startTime: Date.now(),
    });
    expect(sink.raw()).not.toContain(REAL.model);
  });

  it('keeps the answer text and the cost untouched', async () => {
    const sink = new RecordingSink();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_3',
      requestedModel: 'auto',
      startTime: Date.now(),
    });
    const completed = sink.events().find((e) => e.type === 'response.completed') as {
      response: {
        output: Array<{ content: Array<{ text: string }> }>;
        usage: { total_tokens: number };
      };
    };
    expect(completed.response.output[0].content[0].text).toBe('Hello world');
    expect(completed.response.usage.total_tokens).toBe(12);
  });

  it('hands billing and persistence the RAW provenance (onComplete is not branded)', async () => {
    const sink = new RecordingSink();
    const onComplete = vi.fn();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_4',
      requestedModel: 'auto',
      startTime: Date.now(),
      onComplete,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    const summary = onComplete.mock.calls[0][0] as {
      modelsUsed: string[];
      resolvedModel?: string;
      finalDeciderModelId?: string;
    };
    expect(summary.modelsUsed).toEqual([REAL.model, REAL.other]);
    expect(summary.resolvedModel).toBe(REAL.model);
    expect(summary.finalDeciderModelId).toBe(REAL.model);
  });

  it('a pinned model that answered keeps its name (owner exception)', async () => {
    const sink = new RecordingSink();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_5',
      requestedModel: REAL.model,
      startTime: Date.now(),
      brandingOptions: { explicitModel: REAL.model },
    });
    const meta = sink.events().find((e) => e.type === 'ailin.metadata') as {
      ailin_metadata: { final_decider_model_id: string };
    };
    expect(meta.ailin_metadata.final_decider_model_id).toBe(REAL.model);
  });

  it('with AILIN_HIDE_MODELS off nothing is masked', async () => {
    brandingConfig.hideModels = false;
    const sink = new RecordingSink();
    await streamResponse({
      source: stream(),
      sink,
      responseId: 'resp_6',
      requestedModel: 'auto',
      startTime: Date.now(),
    });
    expect(sink.raw()).toContain(REAL.model);
  });
});

describe('responses-routes wiring', () => {
  const source = readFileSync(join(__dirname, '..', 'responses-routes.ts'), 'utf8');

  it('the buffered POST returns the branded object, with the pin taken from the built chat request', () => {
    expect(source).toMatch(
      /body:\s*applyResponsesBranding\(response,\s*\{\s*explicitModel:\s*getPinnedModelId\(gateChatShape\)\s*\?\?\s*undefined,?\s*\}\)/
    );
    expect(source).not.toMatch(/body:\s*response\s*\}/);
  });

  it('usage tracking still reads the RAW response, before it is branded', () => {
    const track = source.indexOf('await trackChatUsage({');
    const brand = source.indexOf('body: applyResponsesBranding(response');
    expect(track).toBeGreaterThan(-1);
    expect(brand).toBeGreaterThan(track);
    expect(source.slice(track, brand)).toMatch(/model:\s*response\.model/);
  });

  it('GET /v1/responses/:id brands the stored object (fail-closed, no pin context)', () => {
    expect(source).toMatch(/return reply\.send\(applyResponsesBranding\(response\)\)/);
    expect(source).not.toMatch(/return reply\.send\(response\)/);
  });

  it('the streaming call site passes the pin to the driver', () => {
    expect(source).toMatch(
      /brandingOptions:\s*\{\s*explicitModel:\s*getPinnedModelId\(chatRequest\)\s*\?\?\s*undefined\s*\}/
    );
  });
});
