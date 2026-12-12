// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-30 / OP039-F06: the consensus coordinator (synthesis path) receives the
 * client's task. It used to get only `Task: <taskType>` and the voter
 * outputs, so it had to guess the question.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatMessage, ChatRequest, ChatResponse, Model } from '@/types';

const chatCompletion = vi.fn(async (_req: ChatRequest): Promise<ChatResponse> => ({
  id: 'r',
  object: 'chat.completion',
  created: 0,
  model: 'coord',
  choices: [{ index: 0, message: { role: 'assistant', content: 'synthesized' }, finish_reason: 'stop', logprobs: null }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
}));

const coordinator: Model = {
  id: 'coord',
  providerId: 'p',
  provider: 'p',
  name: 'coord',
  displayName: 'coord',
  contextWindow: 128000,
  maxOutputTokens: 4096,
  inputCostPer1k: 0.001,
  outputCostPer1k: 0.002,
  capabilities: ['chat'],
  performance: { latencyMs: 1, throughput: 1, quality: 0.95, reliability: 0.99 },
  status: 'active',
} as Model;

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    getAllModels: async () => [coordinator],
    findModel: async () => ({ adapter: { chatCompletion, calculateCost: () => 0.001 }, model: coordinator }),
  }),
}));

import { ResponseAggregator } from '../response-aggregator';

function voter(id: string, content: string) {
  return {
    modelId: id,
    modelName: id,
    response: {
      id,
      object: 'chat.completion' as const,
      created: 0,
      model: id,
      choices: [{ index: 0, message: { role: 'assistant' as const, content }, finish_reason: 'stop' as const, logprobs: null }],
    },
    cost: 0,
    durationMs: 1,
    success: true,
  };
}

const TASK: ChatMessage[] = [
  { role: 'system', content: 'Answer in Portuguese, as a numbered list.' },
  { role: 'user', content: 'We use Postgres 16.' },
  { role: 'assistant', content: 'Understood, Postgres 16.' },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'How do I tune it for this workload?' },
      { type: 'image_url', image_url: { url: 'https://example.test/graph.png' } },
    ],
  },
];

describe('consensus coordinator prompt', () => {
  beforeEach(() => chatCompletion.mockClear());

  it('carries the client system prompt, history and media when taskMessages is given', async () => {
    const agg = new ResponseAggregator();
    const out = await agg.aggregate([voter('v1', 'Raise shared_buffers.'), voter('v2', 'Tune work_mem.')], 'synthesis', {
      requestId: 'r1',
      taskType: 'analysis',
      qualityThreshold: 0.8,
      coordinatorCandidateModelIds: ['coord'],
      taskMessages: TASK,
    });
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const messages = chatCompletion.mock.calls[0][0].messages;
    const systems = messages.filter((m) => m.role === 'system').map((m) => m.content as string);
    expect(systems.some((s) => s.includes('Answer in Portuguese, as a numbered list.'))).toBe(true);
    const user = messages[messages.length - 1];
    expect(Array.isArray(user.content)).toBe(true);
    const parts = user.content as Array<{ type: string; text?: string }>;
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    expect(text).toContain('We use Postgres 16.');
    expect(text).toContain('Understood, Postgres 16.');
    expect(text).toContain('How do I tune it for this workload?');
    expect(text).toContain('<voter_output');
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);
    expect(out.metadata.taskContext).toMatchObject({ includedTurns: 3, mediaParts: 1, truncated: false });
  });

  it('keeps the previous two-message prompt when no task is passed', async () => {
    const agg = new ResponseAggregator();
    await agg.aggregate([voter('v1', 'A'), voter('v2', 'B')], 'synthesis', {
      requestId: 'r2',
      taskType: 'analysis',
      qualityThreshold: 0.8,
      coordinatorCandidateModelIds: ['coord'],
    });
    const messages = chatCompletion.mock.calls[0][0].messages;
    expect(messages).toHaveLength(2);
    expect(messages[1].content as string).toMatch(/^Task: analysis/);
  });
});
