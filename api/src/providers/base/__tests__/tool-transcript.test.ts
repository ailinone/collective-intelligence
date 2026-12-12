// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28: the tool transcript an adapter sends is valid (every call answered, every
 * result matched, in the order of the calls) without a tool result being invented.
 */
import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolCall } from '@/types';
import { MISSING_TOOL_RESULT, parseToolArguments, repairToolTranscript } from '../tool-transcript';

const call = (id: string, name = 'lookup'): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: '{}' },
});

describe('repairToolTranscript', () => {
  it('leaves a valid transcript untouched, by identity of content and order', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '', tool_calls: [call('a'), call('b')] },
      { role: 'tool', tool_call_id: 'a', content: 'ra' },
      { role: 'tool', tool_call_id: 'b', content: 'rb' },
      { role: 'assistant', content: 'done' },
    ];
    const r = repairToolTranscript(messages);
    expect(r.messages).toEqual(messages);
    expect(r.synthesizedResults).toBe(0);
    expect(r.orphanedResults).toBe(0);
  });

  it('puts results in the order of the calls, each with its own tool_call_id', () => {
    const r = repairToolTranscript([
      { role: 'assistant', content: '', tool_calls: [call('a'), call('b'), call('c')] },
      { role: 'tool', tool_call_id: 'c', content: 'rc' },
      { role: 'tool', tool_call_id: 'a', content: 'ra' },
      { role: 'tool', tool_call_id: 'b', content: 'rb' },
    ]);
    expect(r.messages.slice(1).map((m) => [m.tool_call_id, m.content])).toEqual([
      ['a', 'ra'],
      ['b', 'rb'],
      ['c', 'rc'],
    ]);
  });

  it('answers a call that has no result with a result that says so', () => {
    const r = repairToolTranscript([
      { role: 'assistant', content: '', tool_calls: [call('a', 'lookup'), call('b', 'fetch')] },
      { role: 'tool', tool_call_id: 'a', content: 'ra' },
      { role: 'user', content: 'and?' },
    ]);
    expect(r.synthesizedResults).toBe(1);
    expect(r.messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    expect(r.messages[2]).toMatchObject({
      tool_call_id: 'b',
      name: 'fetch',
      content: MISSING_TOOL_RESULT,
    });
  });

  it('a call at the very end of the transcript is answered too', () => {
    const r = repairToolTranscript([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '', tool_calls: [call('a')] },
    ]);
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(r.messages[2].content).toBe(MISSING_TOOL_RESULT);
  });

  it('turns a result with no matching call into a labelled user message, keeping its text', () => {
    const r = repairToolTranscript([
      { role: 'user', content: 'u' },
      { role: 'tool', tool_call_id: 'gone', name: 'lookup', content: 'late result' },
      { role: 'assistant', content: '', tool_calls: [call('a')] },
      { role: 'tool', tool_call_id: 'a', content: 'ra' },
      { role: 'tool', tool_call_id: 'stray', content: 'stray result' },
    ]);
    expect(r.orphanedResults).toBe(2);
    expect(r.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant', 'tool', 'user']);
    expect(String(r.messages[1].content)).toContain('late result');
    expect(String(r.messages[1].content)).toContain('gone');
    expect(String(r.messages[4].content)).toContain('stray result');
  });

  it('ignores a duplicated call id and a second result for the same call', () => {
    const r = repairToolTranscript([
      { role: 'assistant', content: '', tool_calls: [call('a'), call('a')] },
      { role: 'tool', tool_call_id: 'a', content: 'first' },
      { role: 'tool', tool_call_id: 'a', content: 'second' },
    ]);
    expect(r.messages.filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['first']);
    expect(r.orphanedResults).toBe(1);
  });

  it('does not mutate its input', () => {
    const messages: ChatMessage[] = [{ role: 'assistant', content: '', tool_calls: [call('a')] }];
    const snapshot = JSON.stringify(messages);
    repairToolTranscript(messages);
    expect(JSON.stringify(messages)).toBe(snapshot);
  });
});

describe('parseToolArguments', () => {
  it('parses an object, treats an empty string as no arguments', () => {
    expect(parseToolArguments('{"a":1}')).toEqual({ args: { a: 1 }, valid: true });
    expect(parseToolArguments('')).toEqual({ args: {}, valid: true });
    expect(parseToolArguments(undefined)).toEqual({ args: {}, valid: true });
  });

  it('reports arguments that are not a JSON object as invalid', () => {
    expect(parseToolArguments('{"a":')).toEqual({ args: {}, valid: false });
    expect(parseToolArguments('[1,2]')).toEqual({ args: {}, valid: false });
    expect(parseToolArguments('"text"')).toEqual({ args: {}, valid: false });
  });
});
