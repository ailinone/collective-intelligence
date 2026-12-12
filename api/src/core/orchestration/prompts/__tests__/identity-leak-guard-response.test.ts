// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Counter } from 'prom-client';
import { register } from 'prom-client';
import type { ChatResponse } from '@/types';
import { applyIdentityLeakGuard } from '../identity-leak-guard-response';

const LEAK = "I'm Claude, built by Anthropic.";
const REDACTED = "I'm [AI model], built by [AI model].";

function makeLog() {
  return { info: vi.fn(), warn: vi.fn() };
}

function response(message: Record<string, unknown>, id = 'resp-1'): ChatResponse {
  return {
    id,
    object: 'chat.completion',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
  } as unknown as ChatResponse;
}

async function counterRows(): Promise<Array<{ labels: Record<string, string>; value: number }>> {
  const metric = register.getSingleMetric('ci_identity_leak_guard_total') as Counter<string>;
  const { values } = await metric.get();
  return values.map((v) => ({ labels: v.labels as Record<string, string>, value: v.value }));
}

function total(rows: Array<{ value: number }>): number {
  return rows.reduce((sum, row) => sum + row.value, 0);
}

describe('applyIdentityLeakGuard', () => {
  beforeEach(() => {
    (register.getSingleMetric('ci_identity_leak_guard_total') as Counter<string>)?.reset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('mode off (the default): inert', () => {
    it.each([undefined, 'off', 'bogus'])(
      'returns the same object and counts nothing (%s)',
      async (mode) => {
        if (mode === undefined) delete process.env.IDENTITY_LEAK_GUARD_MODE;
        else vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', mode);
        const log = makeLog();
        const input = response({ content: LEAK });

        const output = applyIdentityLeakGuard(input, log);

        expect(output).toBe(input);
        expect(output.choices[0].message?.content).toBe(LEAK);
        expect(total(await counterRows())).toBe(0);
        expect(log.info).not.toHaveBeenCalled();
        expect(log.warn).not.toHaveBeenCalled();
      }
    );
  });

  describe('mode shadow: counts and logs, never alters', () => {
    beforeEach(() => {
      vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'shadow');
    });

    it('detects a leak in content, increments the counter, and returns the same object', async () => {
      const log = makeLog();
      const input = response({ content: LEAK });

      const output = applyIdentityLeakGuard(input, log);

      expect(output).toBe(input);
      expect(output.choices[0].message?.content).toBe(LEAK);

      const rows = await counterRows();
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            labels: { path: 'content', tier: 'identity_predicate', mode: 'shadow' },
            value: 1,
          }),
        ])
      );
      expect(log.info).toHaveBeenCalledTimes(1);
      expect(log.warn).not.toHaveBeenCalled();
      const [body] = log.info.mock.calls[0] as [
        { requestId: string; mode: string; detections: unknown[] },
      ];
      expect(body.requestId).toBe('resp-1');
      expect(body.mode).toBe('shadow');
      expect(body.detections).toHaveLength(1);
    });

    it('counts a leak in reasoning_content, in content parts, and in tool call arguments', async () => {
      const input = response({
        content: [
          { type: 'text', text: LEAK },
          { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
        ],
        reasoning_content: 'Sou o Qwen, desenvolvido pela Alibaba Cloud.',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: {
              name: 'say',
              arguments: JSON.stringify({ text: "I'm Claude, built by Anthropic" }),
            },
          },
        ],
      });

      const output = applyIdentityLeakGuard(input, makeLog());
      expect(output).toBe(input);

      const paths = (await counterRows()).map((row) => row.labels.path).sort();
      expect(new Set(paths)).toEqual(new Set(['content_part', 'reasoning', 'tool_call_args']));
      for (const row of await counterRows()) expect(row.labels.mode).toBe('shadow');
    });

    it('counts nothing and returns the same object when there is no leak', async () => {
      const input = response({
        content: 'GPT-4 and Claude are both fine choices. OpenAI was founded in 2015.',
      });
      const log = makeLog();
      expect(applyIdentityLeakGuard(input, log)).toBe(input);
      expect(total(await counterRows())).toBe(0);
      expect(log.info).not.toHaveBeenCalled();
    });

    it('counts one leak once even when the same response passes through twice', async () => {
      const input = response({ content: LEAK });
      // ensureResponseUsage re-spreads the response each time it runs.
      const first = { ...applyIdentityLeakGuard(input, makeLog()), usage: undefined };
      applyIdentityLeakGuard(first as unknown as ChatResponse, makeLog());
      expect(total(await counterRows())).toBe(1);
    });
  });

  describe('mode enforce: redacts', () => {
    beforeEach(() => {
      vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'enforce');
    });

    it('redacts string content, counts it, logs a warning, and does not mutate the input', async () => {
      const log = makeLog();
      const input = response({ content: LEAK });

      const output = applyIdentityLeakGuard(input, log);

      expect(output).not.toBe(input);
      expect(output.choices[0].message?.content).toBe(REDACTED);
      expect(input.choices[0].message?.content).toBe(LEAK);
      expect(output.id).toBe(input.id);
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(log.info).not.toHaveBeenCalled();
      expect(await counterRows()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            labels: { path: 'content', tier: 'identity_predicate', mode: 'enforce' },
            value: 1,
          }),
        ])
      );
    });

    it('redacts text parts of an array content and leaves other parts alone', () => {
      const image = { type: 'image_url', image_url: { url: 'https://example.test/a.png' } };
      const input = response({
        content: [
          { type: 'text', text: LEAK },
          image,
          { type: 'text', text: 'Compare GPT-4 and Claude.' },
        ],
      });

      const output = applyIdentityLeakGuard(input, makeLog());
      const parts = output.choices[0].message?.content as Array<Record<string, unknown>>;

      expect(parts[0]).toEqual({ type: 'text', text: REDACTED });
      expect(parts[1]).toBe(image);
      expect(parts[2]).toEqual({ type: 'text', text: 'Compare GPT-4 and Claude.' });
    });

    it('redacts reasoning_content', () => {
      const input = response({
        content: 'Here is the answer.',
        reasoning_content: 'Sou o Qwen, desenvolvido pela Alibaba Cloud. Vou responder.',
      });
      const output = applyIdentityLeakGuard(input, makeLog());
      const message = output.choices[0].message as { content: string; reasoning_content: string };
      expect(message.reasoning_content).toBe(
        'Sou o [AI model], desenvolvido pela [AI model]. Vou responder.'
      );
      expect(message.content).toBe('Here is the answer.');
    });

    it('only DETECTS tool call arguments: never rewrites them, and counts them', async () => {
      const args = JSON.stringify({ text: "I'm Claude, built by Anthropic", n: 1 });
      const input = response({
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'say', arguments: args } }],
        function_call: { name: 'legacy', arguments: args },
      });

      const output = applyIdentityLeakGuard(input, makeLog());

      expect(output).toBe(input);
      const message = output.choices[0].message as {
        tool_calls: Array<{ function: { arguments: string } }>;
        function_call: { arguments: string };
      };
      expect(message.tool_calls[0].function.arguments).toBe(args);
      expect(message.function_call.arguments).toBe(args);
      const rows = await counterRows();
      expect(rows.every((row) => row.labels.path === 'tool_call_args')).toBe(true);
      expect(total(rows)).toBe(2);
    });

    it('rewrites content but keeps tool call arguments byte-identical in the same message', () => {
      const args = '{"text":"Sou o Qwen, desenvolvido pela Alibaba Cloud."}';
      const input = response({
        content: LEAK,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'say', arguments: args } }],
      });
      const output = applyIdentityLeakGuard(input, makeLog());
      const message = output.choices[0].message as {
        content: string;
        tool_calls: Array<{ function: { arguments: string } }>;
      };
      expect(message.content).toBe(REDACTED);
      expect(message.tool_calls[0].function.arguments).toBe(args);
    });

    it('is idempotent: a second pass over its own output counts nothing more', async () => {
      const once = applyIdentityLeakGuard(response({ content: LEAK }), makeLog());
      applyIdentityLeakGuard({ ...once }, makeLog());
      expect(total(await counterRows())).toBe(1);
    });

    it('guards every choice', () => {
      const input = {
        ...response({ content: LEAK }),
        choices: [
          { index: 0, message: { role: 'assistant', content: LEAK }, finish_reason: 'stop' },
          { index: 1, message: { role: 'assistant', content: 'Fine.' }, finish_reason: 'stop' },
          { index: 2, message: { role: 'assistant', content: LEAK }, finish_reason: 'stop' },
        ],
      } as unknown as ChatResponse;
      const output = applyIdentityLeakGuard(input, makeLog());
      expect(output.choices.map((c) => c.message?.content)).toEqual([REDACTED, 'Fine.', REDACTED]);
    });

    it('leaves responses without usable choices alone', () => {
      const empty = { ...response({ content: LEAK }), choices: [] } as unknown as ChatResponse;
      expect(applyIdentityLeakGuard(empty, makeLog())).toBe(empty);
      const noMessage = {
        ...response({ content: LEAK }),
        choices: [{ index: 0, finish_reason: 'stop' }],
      } as unknown as ChatResponse;
      expect(applyIdentityLeakGuard(noMessage, makeLog())).toBe(noMessage);
    });

    it('fails open: a throwing response never breaks the request', () => {
      const log = makeLog();
      const poisoned = {
        id: 'resp-poison',
        object: 'chat.completion',
        created: 1,
        model: 'm',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            get message(): never {
              throw new Error('boom');
            },
          },
        ],
      } as unknown as ChatResponse;

      expect(applyIdentityLeakGuard(poisoned, log)).toBe(poisoned);
      expect(log.warn).toHaveBeenCalledTimes(1);
    });
  });
});
