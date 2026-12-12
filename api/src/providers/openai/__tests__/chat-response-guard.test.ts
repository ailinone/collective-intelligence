// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import { asChatCompletion, assertWellFormedChatResponse } from '../chat-response-guard';

type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion;

const completion = (choices: unknown): ChatCompletion =>
  ({ id: 'c1', model: 'gpt-x', choices }) as unknown as ChatCompletion;

function check(response: ChatCompletion) {
  const log = { warn: vi.fn() };
  const run = () =>
    assertWellFormedChatResponse(response, { provider: 'openai', endpoint: 'chat', log });
  return { run, log };
}

describe('asChatCompletion', () => {
  it('returns the payload when it has a model and a choices array', () => {
    const payload = completion([]);
    expect(asChatCompletion(payload)).toBe(payload);
  });

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['an object without choices', { model: 'gpt-x' }],
    ['an object without a model', { choices: [] }],
    ['choices that is not an array', { model: 'gpt-x', choices: {} }],
  ])('throws on %s', (_label, payload) => {
    expect(() => asChatCompletion(payload)).toThrow('Unexpected response format from OpenAI API');
  });
});

describe('assertWellFormedChatResponse', () => {
  it.each([
    ['text content', [{ message: { role: 'assistant', content: 'hi' } }]],
    ['an empty string', [{ message: { role: 'assistant', content: '' } }]],
    ['null content with tool calls', [{ message: { content: null, tool_calls: [{ id: 't' }] } }]],
    ['undefined content with tool calls', [{ message: { tool_calls: [{ id: 't' }] } }]],
    ['null content and no tool calls (refusal shape)', [{ message: { content: null } }]],
  ])('accepts %s', (_label, choices) => {
    const { run, log } = check(completion(choices));
    expect(run).not.toThrow();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty choices array', []],
    ['a missing choices field', undefined],
    ['a choice without a message', [{ finish_reason: 'stop' }]],
    ['a message with neither content nor tool calls', [{ message: { role: 'assistant' } }]],
    ['a message with an empty tool call list', [{ message: { tool_calls: [] } }]],
  ])('rejects %s, logs it, and names the provider', (_label, choices) => {
    const { run, log } = check(completion(choices));
    expect(run).toThrow('Provider openai returned invalid chat response');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-x', endpoint: 'chat' }),
      'Provider returned structurally invalid chat response'
    );
  });
});
