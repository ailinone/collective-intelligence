// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Execution system prompt inheritance (2026-11): the carrier field, the
 * re-prepend rule and the kill-switch. Pure functions, no engine.
 */
import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '@/types';
import {
  EXECUTION_SYSTEM_PROMPT_FIELD,
  inheritExecutionSystemPrompt,
  isExecutionSystemPromptInheritanceEnabled,
  messagesCarryExecutionSystemPrompt,
  stampExecutionSystemPrompt,
  stripClientExecutionSystemPrompt,
} from '../execution-system-prompt-inheritance';

const PROMPT = 'You are Ailin¹. Mirror the user language. Respect everyone.';

function subRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'auto',
    messages: [{ role: 'user', content: 'adjudicate these answers' }],
    [EXECUTION_SYSTEM_PROMPT_FIELD]: PROMPT,
    ...overrides,
  } as ChatRequest;
}

describe('stamp / strip', () => {
  it('stamps the carrier and clears it when no prompt was built', () => {
    const base: ChatRequest = { model: 'auto', messages: [] };
    expect(stampExecutionSystemPrompt(base, PROMPT)[EXECUTION_SYSTEM_PROMPT_FIELD]).toBe(PROMPT);
    const smuggled = { ...base, [EXECUTION_SYSTEM_PROMPT_FIELD]: 'client text' } as ChatRequest;
    expect(EXECUTION_SYSTEM_PROMPT_FIELD in stampExecutionSystemPrompt(smuggled, null)).toBe(false);
    expect(EXECUTION_SYSTEM_PROMPT_FIELD in stampExecutionSystemPrompt(smuggled, '')).toBe(false);
  });

  it('strip removes only the carrier and returns the same object when absent', () => {
    const base: ChatRequest = { model: 'auto', messages: [], temperature: 0.2 };
    expect(stripClientExecutionSystemPrompt(base)).toBe(base);
    const stripped = stripClientExecutionSystemPrompt(subRequest({ temperature: 0.2 }));
    expect(EXECUTION_SYSTEM_PROMPT_FIELD in stripped).toBe(false);
    expect(stripped.temperature).toBe(0.2);
  });
});

describe('inheritExecutionSystemPrompt', () => {
  it('prepends the engine prompt to a sub-request that has no system message', () => {
    const out = inheritExecutionSystemPrompt(subRequest(), {});
    expect(out.messages[0]).toEqual({ role: 'system', content: PROMPT });
    expect(out.messages[1]?.content).toBe('adjudicate these answers');
    // The carrier stays on the request (later sub-requests may spread it again).
    expect(out[EXECUTION_SYSTEM_PROMPT_FIELD]).toBe(PROMPT);
  });

  it('keeps the strategy role prompt AFTER the engine prompt', () => {
    const out = inheritExecutionSystemPrompt(
      subRequest({
        messages: [
          { role: 'system', content: 'You are the adjudicator. Output JSON.' },
          { role: 'user', content: 'responses...' },
        ],
      }),
      {}
    );
    expect(out.messages.map((m) => m.role)).toEqual(['system', 'system', 'user']);
    expect(out.messages[0].content).toBe(PROMPT);
    expect(out.messages[1].content).toBe('You are the adjudicator. Output JSON.');
  });

  it('is a no-op when the prompt is already present (request.messages forwarded verbatim)', () => {
    const req = subRequest({
      messages: [
        { role: 'system', content: PROMPT },
        { role: 'user', content: 'hello' },
      ],
    });
    expect(inheritExecutionSystemPrompt(req, {})).toBe(req);
    // Also when folded into a larger system message by normalizeSystemMessages.
    const folded = subRequest({
      messages: [{ role: 'system', content: `${PROMPT}\n\nYou are a critic.` }],
    });
    expect(inheritExecutionSystemPrompt(folded, {})).toBe(folded);
    expect(messagesCarryExecutionSystemPrompt(folded.messages, PROMPT)).toBe(true);
  });

  it('is a no-op without a carrier and under the kill-switch', () => {
    const plain: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'x' }] };
    expect(inheritExecutionSystemPrompt(plain, {})).toBe(plain);
    const req = subRequest();
    expect(
      inheritExecutionSystemPrompt(req, { STRATEGY_INHERIT_EXECUTION_SYSTEM_PROMPT: 'false' })
    ).toBe(req);
    expect(isExecutionSystemPromptInheritanceEnabled({})).toBe(true);
    expect(
      isExecutionSystemPromptInheritanceEnabled({
        STRATEGY_INHERIT_EXECUTION_SYSTEM_PROMPT: 'false',
      })
    ).toBe(false);
  });

  it('recognizes the prompt inside array system content', () => {
    const req = subRequest({
      messages: [
        { role: 'system', content: [{ type: 'text', text: PROMPT }] as never },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(inheritExecutionSystemPrompt(req, {})).toBe(req);
  });
});
