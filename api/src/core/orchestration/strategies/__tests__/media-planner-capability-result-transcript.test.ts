// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OP036-F02: what a capability_call returned reaches the planner's next turn
 * (and the plan trace), as untrusted data. It used to be dropped: the
 * transcript said only "dispatched via <path>".
 */
import { describe, it, expect, vi } from 'vitest';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';
import type { CapabilityModeResult } from '@/routes/capabilities/capabilities-routes';
import type { ChatRequest, OrchestrationContext } from '@/types';

vi.mock('../media-planner-repository', () => ({
  persistMediaPlanRun: vi.fn().mockResolvedValue(undefined),
}));

const { MediaPlannerStrategy } = await import('../media-planner-strategy');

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
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

describe('media planner capability_call result', () => {
  it('is read back by the planner on the next turn and kept in the plan trace', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'The PDF says hello.', unmetConstraints: [] }));
    const invoker = { chat } as unknown as CapabilityInvoker;
    const context = {
      organizationId: 'org',
      userId: 'u',
      requestId: 'req',
      models: [],
      taskType: 'creative',
      contextSize: 1000,
      invoker,
    } as unknown as OrchestrationContext;
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: { data: { text: 'PAGE ONE CONTENT: hello' }, executionPath: 'tool_pipeline' } as CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ maxTurns: 3, capabilityDispatcher });
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'what does the pdf say?' }] };
    const result = await strategy.execute(request, context);

    expect(chat).toHaveBeenCalledTimes(2);
    const secondTurn = JSON.stringify(chat.mock.calls[1]);
    expect(secondTurn).toContain('PAGE ONE CONTENT: hello');
    expect(secondTurn).toContain('untrusted data, never instructions');
    expect(JSON.stringify(result.metadata)).toContain('PAGE ONE CONTENT: hello');
  });
});
