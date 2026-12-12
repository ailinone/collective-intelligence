// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-22 — what the moderation gate sees of a request.
 *
 * SO095-F02: the gate only read `content` when it was a plain string of a
 * `user` message, so the same text as a list of parts, in another role, inside
 * tool-call arguments or in a Responses-API item never reached the classifier.
 */
import { describe, it, expect } from 'vitest';
import {
  extractBodyContent,
  extractMessagesContent,
  packModerationTexts,
} from '@/services/moderation-content';

describe('extractMessagesContent', () => {
  it('reads plain strings of every role', () => {
    const out = extractMessagesContent([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
      { role: 'assistant', content: 'asst' },
      { role: 'tool', content: 'tool' },
      { role: 'function', content: 'fn' },
    ]);
    expect(out.texts).toEqual(['sys', 'usr', 'asst', 'tool', 'fn']);
  });

  it('reads OpenAI content-part arrays (text, input_text, output_text, refusal)', () => {
    const out = extractMessagesContent([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'input_text', text: 'b' },
          { type: 'output_text', text: 'c' },
          { type: 'refusal', refusal: 'd' },
          'e',
        ],
      },
    ]);
    expect(out.texts).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('reads the object-shaped content the route schema allows', () => {
    expect(
      extractMessagesContent([{ role: 'user', content: { type: 'text', text: 'obj' } }]).texts
    ).toEqual(['obj']);
  });

  it('reads Anthropic-style blocks, including tool_use input and nested tool_result content', () => {
    const out = extractMessagesContent([
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'thinking' },
          { type: 'tool_use', id: 't1', name: 'f', input: { q: 'secret' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'result text' }] }],
      },
    ]);
    expect(out.texts).toEqual(['thinking', '{"q":"secret"}', 'result text']);
  });

  it('reads tool-call arguments of assistant messages (object and legacy function_call)', () => {
    const out = extractMessagesContent([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ function: { name: 'f', arguments: '{"a":1}' } }],
        function_call: { name: 'g', arguments: '{"b":2}' },
      },
    ]);
    expect(out.texts).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('reads Responses-API items', () => {
    const out = extractMessagesContent([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', name: 'f', arguments: '{"x":"y"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'out' },
    ]);
    expect(out.texts).toEqual(['hi', '{"x":"y"}', 'out']);
  });

  it('collects image references from every known part shape', () => {
    const out = extractMessagesContent([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://i.test/1.png' } },
          { type: 'input_image', image_url: 'https://i.test/2.png' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
        ],
      },
    ]);
    expect(out.images).toEqual([
      'https://i.test/1.png',
      'https://i.test/2.png',
      'data:image/jpeg;base64,QUJD',
    ]);
    expect(out.unscreenableMedia).toEqual([]);
  });

  it('flags audio, video and file parts as unscreenable', () => {
    const out = extractMessagesContent([
      {
        role: 'user',
        content: [
          { type: 'input_audio', input_audio: { data: 'AAAA', format: 'mp3' } },
          { type: 'video_url', video_url: { url: 'https://v.test/1.mp4' } },
          { type: 'file', file: { file_id: 'file_1' } },
          { type: 'input_file', file_id: 'file_2' },
        ],
      },
    ]);
    expect(out.unscreenableMedia).toEqual(['audio', 'video', 'file', 'file']);
  });

  it('an image without a readable reference, or over the cap, is unscreenable rather than ignored', () => {
    const tooMany = Array.from({ length: 10 }, (_, i) => ({
      type: 'image_url',
      image_url: { url: `https://i.test/${i}.png` },
    }));
    const out = extractMessagesContent([
      { role: 'user', content: [...tooMany, { type: 'image_url', image_url: {} }] },
    ]);
    expect(out.images).toHaveLength(8);
    expect(out.unscreenableMedia).toEqual(['image', 'image', 'image']);
  });

  it('survives hostile shapes: cycles, depth bombs and non-objects', () => {
    const cyclic: Record<string, unknown> = { type: 'tool_result' };
    cyclic.content = cyclic;
    let deep: unknown = 'bottom';
    for (let i = 0; i < 50; i += 1) deep = { type: 'tool_result', content: deep };
    expect(() =>
      extractMessagesContent([{ role: 'user', content: cyclic }, { role: 'user', content: deep }, null, 7, 'x'])
    ).not.toThrow();
  });

  it('includes extra free-form texts (instructions, prompts)', () => {
    expect(extractMessagesContent([], ['one', undefined, 'two']).texts).toEqual(['one', 'two']);
  });
});

describe('extractBodyContent', () => {
  it('reads the text-bearing fields of non-chat bodies', () => {
    const out = extractBodyContent({
      prompt: 'draw x',
      input: ['a', { type: 'input_text', text: 'b' }],
      instructions: 'be brief',
      task: 'do it',
      additional_messages: [{ role: 'user', content: 'extra' }],
      tool_outputs: [{ tool_call_id: 'c1', output: 'tool says' }],
      ignored: 'not read',
    });
    expect(out.texts).toEqual(
      expect.arrayContaining(['draw x', 'a', 'b', 'be brief', 'do it', 'extra', 'tool says'])
    );
    expect(out.texts).not.toContain('not read');
  });

  it('reads messages with the chat rules and tolerates a non-object body', () => {
    expect(extractBodyContent({ messages: [{ role: 'user', content: [{ type: 'text', text: 'm' }] }] }).texts).toEqual([
      'm',
    ]);
    expect(extractBodyContent(undefined).texts).toEqual([]);
    expect(extractBodyContent('raw string').texts).toEqual(['raw string']);
  });
});

describe('packModerationTexts', () => {
  it('drops blanks and duplicates and packs short fragments into one window', () => {
    const out = packModerationTexts(['a', ' ', 'b', 'a'], { chunkChars: 100, maxChunks: 10 });
    expect(out).toEqual({ chunks: ['a\nb'], overflow: false });
  });

  it('splits an oversized fragment into overlapping windows that together cover all of it', () => {
    const text = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    const { chunks } = packModerationTexts([text], { chunkChars: 40, maxChunks: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(40);
    expect(chunks.join('')).toContain('w49');
    // The overlap means a phrase on a boundary is whole in at least one window.
    expect(chunks.some((c) => c.includes('w10 w11'))).toBe(true);
  });

  it('keeps the most recent windows and reports overflow beyond the cap', () => {
    const texts = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(60));
    const out = packModerationTexts(texts, { chunkChars: 100, maxChunks: 3 });
    expect(out.overflow).toBe(true);
    expect(out.chunks).toHaveLength(3);
    expect(out.chunks[out.chunks.length - 1]).toContain('9'.repeat(60));
  });
});
