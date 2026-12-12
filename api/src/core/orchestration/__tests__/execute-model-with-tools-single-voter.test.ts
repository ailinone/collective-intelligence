// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * F3 (2026-10-19) — single-voter authorization for `quorumOnly` tools inside
 * `executeModelWithTools()` (base-strategy.ts).
 *
 * Companion to execute-model-with-tools-quorum.test.ts: the quorum suite
 * covers the COLLECTIVE path (a majority of voters authorizes); this suite
 * covers the INDIVIDUAL path, where the CALLER owns the policy via
 * `options.singleVoterAuthorizedTools` — the set is only ever non-empty when
 * the engine attached its server-side provenance marker
 * (`__serverOfferedToolNames`) AND the flag resolved true for the request
 * (see single-model-strategy.ts's wiring). The gate here trusts the caller's
 * set and additionally caps execution at ONE single-voter run per tool name
 * per request (the planner fans out into multiple billable generations).
 *
 * Like the quorum suite, this drives the REAL executeModelWithTools on a
 * real SingleModelStrategy with only `executeModel` mocked.
 *
 * Runs under vitest.orchestration.config.ts (excluded from the bare
 * vitest.ci.config.ts).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SingleModelStrategy } from '../strategies/single-model-strategy';
import { toolRegistry } from '@/core/tools/tool-registry';
import type { ChatResponse, ChatRequest, Model, ModelExecution } from '@/types';
import { REQUEST_TENANT } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import type { ModelResponse } from '@/core/aggregation/response-aggregator';

// Tool-argument moderation reads the tenant policy from the database; not under test here.
vi.mock('@/services/inline-moderation-service', () => ({
  inlineModerationService: { screen: async () => ({ allowed: true }) },
}));

const TOOL_NAME = 'test_single_voter_media_tool';

type Exposed = {
  executeModelWithTools: (
    adapter: ProviderAdapter,
    model: Model,
    request: ChatRequest,
    role?: string,
    maxToolIterations?: number,
    signal?: AbortSignal,
    quorumVoters?: ModelResponse[],
    options?: { singleVoterAuthorizedTools?: ReadonlySet<string> }
  ) => Promise<ModelExecution>;
  executeModel: (...args: unknown[]) => Promise<ModelExecution>;
};

function toolCallResponse(args: string, id = 'call_1'): ChatResponse {
  return {
    id: 'r-toolcall',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id, type: 'function', function: { name: TOOL_NAME, arguments: args } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as ChatResponse;
}

function finalResponse(): ChatResponse {
  return {
    id: 'r-final',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as ChatResponse;
}

function voterResponse(args: string, modelId: string): ModelResponse {
  return {
    modelId,
    modelName: modelId,
    response: toolCallResponse(args, `${modelId}-call`),
    cost: 0,
    durationMs: 1,
    success: true,
  };
}

const REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'make a video of a cat' }],
  // Stamped by the orchestration engine in production; strategy tools run only for a tenant.
  [REQUEST_TENANT]: { organizationId: 'org-1', userId: 'user-1' },
};
const MODEL = { id: 'm', name: 'm' } as Model;
const ADAPTER = {} as ProviderAdapter;

let handlerCallCount = 0;

function strategyWithMockedExecution(responses: ChatResponse[]): Exposed {
  const strategy = new SingleModelStrategy() as unknown as Exposed;
  let call = 0;
  strategy.executeModel = async (): Promise<ModelExecution> => {
    const response = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return {
      modelId: 'm',
      modelName: 'm',
      role: 'primary',
      request: REQUEST,
      response,
      cost: 0,
      durationMs: 1,
      success: true,
    };
  };
  return strategy;
}

describe('executeModelWithTools() — single-voter authorization for quorumOnly tools (F3)', () => {
  beforeEach(() => {
    handlerCallCount = 0;
    toolRegistry.register({
      name: TOOL_NAME,
      description: 'test-only single-voter-authorized media tool',
      category: 'video',
      safeForStrategies: false,
      strategyExecutionMode: 'quorumOnly',
      handler: async (args, toolCallId) => {
        handlerCallCount += 1;
        return {
          tool_call_id: toolCallId,
          success: true,
          output: `generated:${JSON.stringify(args)}`,
          artifact: {
            type: 'video',
            url: 'https://example.com/generated.mp4',
            mimeType: 'video/mp4',
          },
        };
      },
    });
    toolRegistry.markInitialized();
  });

  it('auto-executes when the caller-authorized set contains the tool — quorum semantics with n=1', async () => {
    const strategy = strategyWithMockedExecution([toolCallResponse('{"prompt":"a cat"}'), finalResponse()]);

    const execution = await strategy.executeModelWithTools(ADAPTER, MODEL, REQUEST, 'primary', 5, undefined, undefined, {
      singleVoterAuthorizedTools: new Set([TOOL_NAME]),
    });

    expect(handlerCallCount).toBe(1);
    expect(execution.response?.choices?.[0]?.finish_reason).toBe('stop');
    expect(execution.artifacts).toEqual([
      {
        type: 'video',
        url: 'https://example.com/generated.mp4',
        mimeType: 'video/mp4',
        sourceToolCallId: 'call_1',
        role: 'primary',
      },
    ]);
  });

  it('does NOT auto-execute without the caller-authorized set — fail-closed (client-declared provenance alone is never enough)', async () => {
    const strategy = strategyWithMockedExecution([toolCallResponse('{"prompt":"a cat"}')]);

    const execution = await strategy.executeModelWithTools(ADAPTER, MODEL, REQUEST);

    expect(handlerCallCount).toBe(0);
    expect(execution.response?.choices?.[0]?.finish_reason).toBe('tool_calls');
    expect(execution.artifacts).toBeUndefined();
  });

  it('does NOT auto-execute when the authorized set names a DIFFERENT tool', async () => {
    const strategy = strategyWithMockedExecution([toolCallResponse('{"prompt":"a cat"}')]);

    const execution = await strategy.executeModelWithTools(ADAPTER, MODEL, REQUEST, 'primary', 5, undefined, undefined, {
      singleVoterAuthorizedTools: new Set(['some_other_tool']),
    });

    expect(handlerCallCount).toBe(0);
    expect(execution.response?.choices?.[0]?.finish_reason).toBe('tool_calls');
  });

  it('caps single-voter executions at ONE per tool name per request — the second invocation gets a budget error, not a second billable run', async () => {
    const strategy = strategyWithMockedExecution([
      toolCallResponse('{"prompt":"first"}', 'call_1'),
      toolCallResponse('{"prompt":"second"}', 'call_2'),
      finalResponse(),
    ]);

    const execution = await strategy.executeModelWithTools(ADAPTER, MODEL, REQUEST, 'primary', 5, undefined, undefined, {
      singleVoterAuthorizedTools: new Set([TOOL_NAME]),
    });

    expect(handlerCallCount).toBe(1);
    expect(execution.response?.choices?.[0]?.finish_reason).toBe('stop');
  });

  it('collective quorum path is unaffected: majority still authorizes whether or not options are present', async () => {
    const args = '{"prompt":"a cat"}';
    const strategy = strategyWithMockedExecution([toolCallResponse(args), finalResponse()]);
    const quorumVoters = [voterResponse(args, 'v1'), voterResponse(args, 'v2')];

    const execution = await strategy.executeModelWithTools(
      ADAPTER,
      MODEL,
      REQUEST,
      'primary',
      5,
      undefined,
      quorumVoters,
      { singleVoterAuthorizedTools: new Set(['some_other_tool']) }
    );

    expect(handlerCallCount).toBe(1);
    expect(execution.response?.choices?.[0]?.finish_reason).toBe('stop');
  });
});
