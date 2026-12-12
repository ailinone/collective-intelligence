// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Characterization tests for how AnthropicAdapter shapes plain-string chat
 * messages on the wire, and for the staged retirement of the model-name list
 * that used to decide it (`ANTHROPIC_MESSAGE_CONTENT_SHAPE_MODE`).
 *
 * The expectations are written out by hand per scenario (never derived from
 * the code under test). They were also checked against a byte-for-byte dump of
 * the pre-change adapter over a larger matrix (18 model ids x 12 scenarios x 3
 * cache modes, plus the full `chatCompletion` params for each).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import promClient from 'prom-client';
import { AnthropicAdapter } from '@/providers/anthropic/anthropic-adapter';
import {
  getMessageContentShapeMode,
  shouldWrapStringContent,
} from '@/providers/anthropic/message-content-shape';
import type { ChatMessage, ChatRequest } from '@/types';

const ENV = 'ANTHROPIC_MESSAGE_CONTENT_SHAPE_MODE';
const SHADOW_COUNTER = 'ci_anthropic_string_content_shape_shadow_total';

/** Ids the retired list matched: string messages go out as text-block arrays. */
const LISTED_MODELS = [
  'claude-3-5-sonnet',
  'claude-3.5-haiku',
  'claude-3-5-haiku-20241022',
  'claude-3-5-sonnet-20241022',
  'claude-3-sonnet-20240229',
  'claude-3-opus-20240229',
  'claude-3-haiku-20240307',
  'anthropic.claude-3-5-sonnet-20241022-v2:0',
  'CLAUDE-3-OPUS',
];

/** Ids the list never matched: string messages go out as bare strings. */
const UNLISTED_MODELS = [
  'claude-3-7-sonnet-20250219',
  'claude-sonnet-4-5',
  'claude-opus-4-8',
  'claude-haiku-4-5',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'some-unknown-model',
  '',
];

type CacheControl = { type: 'ephemeral'; ttl?: '1h' } | false;
type Converted = { system?: unknown; messages: unknown[] };

function convert(messages: ChatMessage[], model: string, cacheControl: CacheControl = false) {
  const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
  return (
    adapter as unknown as {
      convertMessages(m: ChatMessage[], model: string, c: CacheControl): Converted;
    }
  ).convertMessages(messages, model, cacheControl);
}

const block = (text: string) => ({ type: 'text', text });
/** The two wire shapes of one string message. */
const content = (text: string, wrap: boolean) => (wrap ? [block(text)] : text);

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const PNG_BLOCK = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
};

interface Scenario {
  name: string;
  messages: ChatMessage[];
  cacheControl?: CacheControl;
  expectedSystem: unknown;
  expectedMessages: (wrap: boolean) => unknown[];
}

const SCENARIOS: Scenario[] = [
  {
    name: 'user message without system',
    messages: [{ role: 'user', content: 'hello' }],
    expectedSystem: undefined,
    expectedMessages: (w) => [{ role: 'user', content: content('hello', w) }],
  },
  {
    name: 'single system message',
    messages: [
      { role: 'system', content: 'be helpful' },
      { role: 'user', content: 'hi' },
    ],
    expectedSystem: [block('be helpful')],
    expectedMessages: (w) => [{ role: 'user', content: content('hi', w) }],
  },
  {
    name: 'several system messages are joined in order and never wrapped per model',
    messages: [
      { role: 'system', content: 'first system' },
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'second system' },
      { role: 'system', content: 'third system' },
    ],
    expectedSystem: [block('first system\n\nsecond system\n\nthird system')],
    expectedMessages: (w) => [{ role: 'user', content: content('hello', w) }],
  },
  {
    name: 'system message with content parts',
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'part one' },
          { type: 'text', text: 'part two' },
        ],
      },
      { role: 'user', content: 'q' },
    ],
    expectedSystem: [block('part one\npart two')],
    expectedMessages: (w) => [{ role: 'user', content: content('q', w) }],
  },
  {
    name: 'compaction summary with the standard cache marker',
    messages: [
      { role: 'system', content: 'stable prompt' },
      { role: 'system', content: '[Summary of 4 turns]', isCompactionSummary: true },
      { role: 'user', content: 'now?' },
    ],
    cacheControl: { type: 'ephemeral' },
    expectedSystem: [
      { ...block('stable prompt'), cache_control: { type: 'ephemeral' } },
      block('[Summary of 4 turns]'),
    ],
    expectedMessages: (w) => [{ role: 'user', content: content('now?', w) }],
  },
  {
    name: 'compaction summary with the 1h cache marker',
    messages: [
      { role: 'system', content: 'stable prompt' },
      { role: 'system', content: '[Summary of 4 turns]', isCompactionSummary: true },
      { role: 'user', content: 'now?' },
    ],
    cacheControl: { type: 'ephemeral', ttl: '1h' },
    expectedSystem: [
      { ...block('stable prompt'), cache_control: { type: 'ephemeral', ttl: '1h' } },
      block('[Summary of 4 turns]'),
    ],
    expectedMessages: (w) => [{ role: 'user', content: content('now?', w) }],
  },
  {
    name: 'multi-turn conversation',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ],
    expectedSystem: [block('sys')],
    expectedMessages: (w) => [
      { role: 'user', content: content('a', w) },
      { role: 'assistant', content: content('b', w) },
      { role: 'user', content: content('c', w) },
    ],
  },
  {
    name: 'multimodal content parts are always block arrays, whatever the model',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: PNG } },
          { type: 'video_frame', image_url: { url: PNG } },
          { type: 'audio_transcript', text: 'spoken words' },
        ],
      } as ChatMessage,
    ],
    expectedSystem: undefined,
    expectedMessages: () => [
      {
        role: 'user',
        content: [block('look'), PNG_BLOCK, PNG_BLOCK, block('spoken words')],
      },
    ],
  },
  {
    name: 'string and block-array messages mixed in one conversation',
    messages: [
      { role: 'user', content: 'plain' },
      { role: 'assistant', content: [{ type: 'text', text: 'blocky' }] },
      { role: 'user', content: 'plain again' },
    ],
    expectedSystem: undefined,
    expectedMessages: (w) => [
      { role: 'user', content: content('plain', w) },
      { role: 'assistant', content: [block('blocky')] },
      { role: 'user', content: content('plain again', w) },
    ],
  },
  {
    name: 'empty string content',
    messages: [{ role: 'user', content: '' }],
    expectedSystem: undefined,
    expectedMessages: (w) => [{ role: 'user', content: content('', w) }],
  },
  {
    name: 'missing content is coerced to an empty string',
    messages: [{ role: 'user', content: undefined as unknown as string }],
    expectedSystem: undefined,
    expectedMessages: (w) => [{ role: 'user', content: content('', w) }],
  },
  {
    // A `tool` result whose assistant turn announced no call has nothing to answer
    // (the Messages API would reject a tool_result for it), so it travels as a
    // labelled user message. Results that DO answer a call become tool_result
    // blocks: see anthropic-adapter.tool-use.test.ts.
    name: 'an unanswered-call tool result and a function role are sent as user messages',
    messages: [
      { role: 'user', content: 'call it' },
      { role: 'assistant', content: 'calling' },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 't1' },
      { role: 'function', content: 'fn result', name: 'f' },
    ],
    expectedSystem: undefined,
    expectedMessages: (w) => [
      { role: 'user', content: content('call it', w) },
      { role: 'assistant', content: content('calling', w) },
      { role: 'user', content: content('[Result of tool call t1]\n{"ok":true}', w) },
      { role: 'user', content: content('fn result', w) },
    ],
  },
  {
    name: 'multiline, non-ASCII and escaped text is preserved byte for byte',
    messages: [{ role: 'user', content: 'line1\nline2 ção 😀 "q" \\ b' }],
    expectedSystem: undefined,
    expectedMessages: (w) => [
      { role: 'user', content: content('line1\nline2 ção 😀 "q" \\ b', w) },
    ],
  },
];

let savedMode: string | undefined;

beforeEach(() => {
  savedMode = process.env[ENV];
  delete process.env[ENV];
  (promClient.register.getSingleMetric(SHADOW_COUNTER) as promClient.Counter | undefined)?.reset();
});

afterEach(() => {
  if (savedMode === undefined) delete process.env[ENV];
  else process.env[ENV] = savedMode;
});

describe('getMessageContentShapeMode', () => {
  it('defaults to legacy when the variable is unset', () => {
    expect(getMessageContentShapeMode()).toBe('legacy');
  });

  it.each(['', '  ', 'off', 'banana', 'true', '1'])(
    'falls back to legacy for the unrecognized value %j',
    (value) => {
      process.env[ENV] = value;
      expect(getMessageContentShapeMode()).toBe('legacy');
    }
  );

  it.each([
    ['legacy', 'legacy'],
    ['shadow', 'shadow'],
    ['plain', 'plain'],
    ['  PLAIN ', 'plain'],
    ['Shadow', 'shadow'],
  ])('reads %j as %s', (value, expected) => {
    process.env[ENV] = value;
    expect(getMessageContentShapeMode()).toBe(expected);
  });

  it('is read on every call, not once at load', () => {
    expect(getMessageContentShapeMode()).toBe('legacy');
    process.env[ENV] = 'plain';
    expect(getMessageContentShapeMode()).toBe('plain');
    process.env[ENV] = 'shadow';
    expect(getMessageContentShapeMode()).toBe('shadow');
    delete process.env[ENV];
    expect(getMessageContentShapeMode()).toBe('legacy');
  });
});

describe('default mode (flag unset) keeps the exact payload of the previous adapter', () => {
  describe.each(LISTED_MODELS)('id %j (matched by the retired list)', (model) => {
    it.each(SCENARIOS)('$name', (s) => {
      const out = convert(structuredClone(s.messages), model, s.cacheControl);
      expect(out.system).toEqual(s.expectedSystem);
      expect(out.messages).toEqual(s.expectedMessages(true));
    });
  });

  describe.each(UNLISTED_MODELS)('id %j (never matched)', (model) => {
    it.each(SCENARIOS)('$name', (s) => {
      const out = convert(structuredClone(s.messages), model, s.cacheControl);
      expect(out.system).toEqual(s.expectedSystem);
      expect(out.messages).toEqual(s.expectedMessages(false));
    });
  });

  it('serializes to the same JSON the wire gets (string vs one-element array)', () => {
    const msgs: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    expect(JSON.stringify(convert(msgs, 'claude-3-opus-20240229').messages)).toBe(
      '[{"role":"user","content":[{"type":"text","text":"hello"}]}]'
    );
    expect(JSON.stringify(convert(msgs, 'claude-opus-4-8').messages)).toBe(
      '[{"role":"user","content":"hello"}]'
    );
  });
});

describe('plain mode sends bare strings for every model', () => {
  beforeEach(() => {
    process.env[ENV] = 'plain';
  });

  describe.each([...LISTED_MODELS, ...UNLISTED_MODELS])('id %j', (model) => {
    it.each(SCENARIOS)('$name', (s) => {
      const out = convert(structuredClone(s.messages), model, s.cacheControl);
      expect(out.system).toEqual(s.expectedSystem);
      expect(out.messages).toEqual(s.expectedMessages(false));
    });
  });

  it('turns a previously wrapped id into exactly what the default sends for an unlisted id', () => {
    for (const s of SCENARIOS) {
      process.env[ENV] = 'plain';
      const plainListed = convert(structuredClone(s.messages), 'claude-3-5-sonnet', s.cacheControl);
      delete process.env[ENV];
      const legacyUnlisted = convert(
        structuredClone(s.messages),
        'claude-opus-4-8',
        s.cacheControl
      );
      expect(plainListed).toEqual(legacyUnlisted);
    }
  });

  it('is picked up on the very next call by a long-lived adapter', () => {
    const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
    const run = () =>
      (
        adapter as unknown as {
          convertMessages(m: ChatMessage[], model: string, c: CacheControl): Converted;
        }
      ).convertMessages([{ role: 'user', content: 'hi' }], 'claude-3-5-sonnet', false).messages;

    delete process.env[ENV];
    expect(run()).toEqual([{ role: 'user', content: [block('hi')] }]);
    process.env[ENV] = 'plain';
    expect(run()).toEqual([{ role: 'user', content: 'hi' }]);
    delete process.env[ENV];
    expect(run()).toEqual([{ role: 'user', content: [block('hi')] }]);
  });
});

describe('shadow mode', () => {
  beforeEach(() => {
    process.env[ENV] = 'shadow';
  });

  async function count(outcome: 'differs' | 'same'): Promise<number> {
    const metric = promClient.register.getSingleMetric(SHADOW_COUNTER) as
      promClient.Counter | undefined;
    if (!metric) return 0;
    const { values } = await metric.get();
    return values.find((v) => v.labels.outcome === outcome)?.value ?? 0;
  }

  describe.each([...LISTED_MODELS, ...UNLISTED_MODELS])('id %j', (model) => {
    it.each(SCENARIOS)('$name sends the legacy payload', (s) => {
      const wrap = LISTED_MODELS.includes(model);
      const out = convert(structuredClone(s.messages), model, s.cacheControl);
      expect(out.system).toEqual(s.expectedSystem);
      expect(out.messages).toEqual(s.expectedMessages(wrap));
    });
  });

  it('counts "differs" for a listed id carrying a string message', async () => {
    convert([{ role: 'user', content: 'hi' }], 'claude-3-5-sonnet');
    expect(await count('differs')).toBe(1);
    expect(await count('same')).toBe(0);
  });

  it('counts one request once however many string messages it carries', async () => {
    convert(
      [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c' },
      ],
      'claude-3-opus-20240229'
    );
    expect(await count('differs')).toBe(1);
  });

  it('counts "same" for an unlisted id', async () => {
    convert([{ role: 'user', content: 'hi' }], 'claude-opus-4-8');
    expect(await count('same')).toBe(1);
    expect(await count('differs')).toBe(0);
  });

  it('counts "same" for a listed id whose messages are all content-part arrays', async () => {
    convert(
      [{ role: 'user', content: [{ type: 'text', text: 'only blocks' }] }],
      'claude-3-5-sonnet'
    );
    expect(await count('same')).toBe(1);
    expect(await count('differs')).toBe(0);
  });

  it('counts "same" for a listed id with only system messages (nothing to reshape)', async () => {
    convert([{ role: 'system', content: 'sys' }], 'claude-3-5-sonnet');
    expect(await count('same')).toBe(1);
    expect(await count('differs')).toBe(0);
  });

  it('records nothing in legacy or plain mode', async () => {
    delete process.env[ENV];
    convert([{ role: 'user', content: 'hi' }], 'claude-3-5-sonnet');
    process.env[ENV] = 'plain';
    convert([{ role: 'user', content: 'hi' }], 'claude-3-5-sonnet');
    expect(await count('differs')).toBe(0);
    expect(await count('same')).toBe(0);
  });

  it('only ever emits the two closed label values', async () => {
    convert([{ role: 'user', content: 'hi' }], 'claude-3-5-sonnet');
    convert([{ role: 'user', content: 'hi' }], 'claude-opus-4-8');
    const metric = promClient.register.getSingleMetric(SHADOW_COUNTER) as promClient.Counter;
    const { values } = await metric.get();
    expect(values.map((v) => v.labels.outcome).sort()).toEqual(['differs', 'same']);
  });
});

describe('shouldWrapStringContent', () => {
  const strings = [{ content: 'x' }];

  it.each(['claude-3-5', 'claude-3.5', 'claude-3-sonnet', 'claude-3-opus', 'claude-3-haiku'])(
    'matches the id fragment %s anywhere in the id, case-insensitively',
    (fragment) => {
      expect(shouldWrapStringContent(`vendor/${fragment.toUpperCase()}-20250101`, strings)).toBe(
        true
      );
    }
  );

  it('does not match ids outside the retired list', () => {
    expect(shouldWrapStringContent('claude-3-7-sonnet-20250219', strings)).toBe(false);
    expect(shouldWrapStringContent('claude-sonnet-4-5', strings)).toBe(false);
  });
});

describe('chatCompletion params (what reaches the SDK)', () => {
  type CreateArgs = { model: string; system?: unknown; messages: unknown[]; [k: string]: unknown };

  const OK_RESPONSE = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  };

  function buildAdapter() {
    const calls: CreateArgs[] = [];
    const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
    const stub = {
      messages: {
        create: async (args: CreateArgs) => {
          calls.push(args);
          return OK_RESPONSE;
        },
      },
    };
    (adapter as unknown as { client: unknown }).client = stub;
    (adapter as unknown as { clientPool: unknown[] }).clientPool = [stub];
    (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
    (adapter as unknown as { normalizeModelName(m: string): Promise<string> }).normalizeModelName =
      async (m: string) => m;
    return { adapter, calls };
  }

  const request = (model: string): ChatRequest =>
    ({
      model,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'yo' },
        { role: 'user', content: 'again' },
      ],
    }) as ChatRequest;

  it('default mode: listed id gets text blocks, unlisted id gets bare strings', async () => {
    const { adapter, calls } = buildAdapter();
    await adapter.chatCompletion(request('claude-3-5-sonnet'));
    await adapter.chatCompletion(request('claude-opus-4-8'));

    expect(calls[0].messages).toEqual([
      { role: 'user', content: [block('hi')] },
      { role: 'assistant', content: [block('yo')] },
      { role: 'user', content: [block('again')] },
    ]);
    expect(calls[1].messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'yo' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('the system field is a block array for every id and every mode (it never depended on the model)', async () => {
    const { adapter, calls } = buildAdapter();
    for (const mode of [undefined, 'shadow', 'plain']) {
      if (mode) process.env[ENV] = mode;
      else delete process.env[ENV];
      await adapter.chatCompletion(request('claude-3-5-sonnet'));
      await adapter.chatCompletion(request('claude-opus-4-8'));
    }
    expect(calls).toHaveLength(6);
    for (const call of calls) {
      expect(call.system).toEqual([block('sys')]);
    }
  });

  it('plain mode: listed id gets the same params as an unlisted id apart from the model', async () => {
    process.env[ENV] = 'plain';
    const { adapter, calls } = buildAdapter();
    await adapter.chatCompletion(request('claude-3-opus-20240229'));
    await adapter.chatCompletion(request('claude-opus-4-8'));

    const { model: _a, ...listed } = calls[0];
    const { model: _b, ...unlisted } = calls[1];
    expect(listed).toEqual(unlisted);
  });
});
