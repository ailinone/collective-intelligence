// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BaseStrategy memory hooks (LAT-3 dedup + end-user isolation).
 *
 * Contract after R0-21/S1-07 (replaces the LAT-3.1 "episodic-only fallback"
 * contract this file used to pin):
 *  - The engine search covers EVERY memory type for the request's end-user
 *    subject, so once it resolved (hit or miss, `memorySearched`) or enriched
 *    the request (`memoryEnriched`), the strategy does not search again.
 *  - The strategy fallback only runs when the engine search never resolved,
 *    only for a request the engine cleared (`memoryAllowed`) and only for the
 *    end-user subject the engine stamped (`memorySubjectId`) — never the
 *    key owner in `userId`, never org-wide.
 *  - Memory is injected as delimited data in a `user` message, never as a
 *    `system` message.
 *  - recordExecution() never writes: model answers and reasoning traces are
 *    no longer stored as memory (only the end user's own turn, by the route).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BaseStrategy, type StrategyMetadata } from '@/core/orchestration/base-strategy';
import type { ChatRequest, OrchestrationContext, OrchestrationResult, Model } from '@/types';

const searchMock = vi.hoisted(() => vi.fn());
const storeMock = vi.hoisted(() => vi.fn());

vi.mock('@/core/memory/semantic-memory-store', () => ({
  getSemanticMemoryStore: () => ({
    search: searchMock,
    store: storeMock,
  }),
}));

const SUBJECT = '11111111-1111-4111-8111-111111111111';
const KEY_OWNER = '22222222-2222-4222-8222-222222222222';

class TestStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'test-strategy',
      name: 'single',
      displayName: 'Test',
      description: 'test-only strategy for enrichWithMemories',
      minModels: 1,
      maxModels: 1,
      estimatedCostMultiplier: 1,
      estimatedQualityBoost: 0,
      estimatedDurationMultiplier: 1,
      suitableFor: [],
    };
  }
  async execute(): Promise<OrchestrationResult> {
    throw new Error('not used');
  }
}

function makeRequest(
  content = 'a message that is long enough to take the full retrieval path, past the trivial-turn guard'
): ChatRequest {
  return {
    model: 'auto',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content },
    ],
  } as ChatRequest;
}

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    requestId: 'test-req',
    organizationId: 'org1',
    userId: KEY_OWNER,
    memoryAllowed: true,
    memorySubjectId: SUBJECT,
    models: [] as Model[],
    taskType: 'analysis',
    contextSize: 0,
    ...overrides,
  } as OrchestrationContext;
}

describe('BaseStrategy.enrichWithMemories — dedup with the engine search', () => {
  let strategy: TestStrategy;

  beforeEach(() => {
    searchMock.mockReset();
    strategy = new TestStrategy();
  });

  it('falls back to one all-types search for the end-user subject when the engine search never resolved', async () => {
    searchMock.mockResolvedValue([
      {
        entry: { id: 'm1', type: 'episodic', content: 'I deploy to sa-east-1', createdAt: new Date() },
        similarity: 0.8,
      },
    ]);
    const request = makeRequest();
    const result = await strategy.enrichWithMemories(request, makeContext());

    expect(searchMock).toHaveBeenCalledTimes(1);
    const callArgs = searchMock.mock.calls[0][0];
    expect(callArgs.organizationId).toBe('org1');
    expect(callArgs.type).toBeUndefined();
    expect(callArgs.userId).toBe(SUBJECT);
    expect(result).not.toBe(request);
    expect(result.messages[0]).toEqual(request.messages[0]);
    const memoryMessage = result.messages[result.messages.length - 2];
    expect(memoryMessage.role).toBe('user');
    expect(String(memoryMessage.content)).toContain('sa-east-1');
    for (const m of result.messages.filter((x) => x.role === 'system')) {
      expect(String(m.content)).not.toContain('sa-east-1');
    }
  });

  it('does not search again once the engine search resolved (it covers every type)', async () => {
    const request = makeRequest();
    const result = await strategy.enrichWithMemories(
      request,
      makeContext({ memorySearched: true, memoryEnriched: false })
    );
    expect(searchMock).not.toHaveBeenCalled();
    expect(result).toBe(request);
  });

  it('does not search when the engine already enriched the request', async () => {
    const request = makeRequest();
    const result = await strategy.enrichWithMemories(request, makeContext({ memoryEnriched: true }));
    expect(searchMock).not.toHaveBeenCalled();
    expect(result).toBe(request);
  });
});

describe('BaseStrategy memory — end-user isolation (fail closed)', () => {
  let strategy: TestStrategy;

  const highQualityResult = {
    strategyUsed: 'single',
    modelsUsed: [
      {
        modelName: 'm',
        request: { messages: [{ role: 'user', content: 'private question of user A' }] },
      },
    ],
    finalResponse: {
      choices: [{ message: { role: 'assistant', content: 'x'.repeat(80) } }],
    },
    totalCost: 0,
    totalDuration: 0,
    qualityScore: 0.95,
    metadata: { reasoning_traces: [{ reasoning: 'r'.repeat(80) }] },
  } as unknown as OrchestrationResult;

  beforeEach(() => {
    searchMock.mockReset();
    storeMock.mockReset();
    strategy = new TestStrategy();
  });

  it('does not search when the engine did not clear the request (memoryAllowed unset)', async () => {
    const request = makeRequest();
    const result = await strategy.enrichWithMemories(request, makeContext({ memoryAllowed: undefined }));
    expect(searchMock).not.toHaveBeenCalled();
    expect(result).toBe(request);
  });

  it('never falls back to the key owner in userId when no end-user subject was stamped', async () => {
    const request = makeRequest();
    await strategy.enrichWithMemories(request, makeContext({ memorySubjectId: undefined }));
    await strategy.enrichWithMemories(request, makeContext({ memorySubjectId: 'user1' }));
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('does not search without an organization (no default-org fallback)', async () => {
    await strategy.enrichWithMemories(makeRequest(), makeContext({ organizationId: '' }));
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('recordExecution never stores model output, even for a cleared request', async () => {
    await strategy.recordExecution(makeContext(), highQualityResult);
    await strategy.recordExecution(makeContext({ memoryAllowed: undefined }), highQualityResult);
    expect(storeMock).not.toHaveBeenCalled();
  });
});
