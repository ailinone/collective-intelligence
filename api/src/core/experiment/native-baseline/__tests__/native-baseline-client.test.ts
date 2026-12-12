// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  baselineKeyName,
  createFetchHttpClient,
  createNativeBaselineClient,
  type BaselineHttpClient,
  type BaselineHttpRequest,
  type BaselineRequest,
} from '../native-baseline-client';
import { classifyModelIdentity, providerConfirmsModel } from '../model-identity';

const KEY = 'sk-test-0123456789abcdef';

/** Scripted transport: records every request, answers with the next scripted response. */
function scripted(
  ...responses: Array<{ status: number; body: unknown } | Error>
): BaselineHttpClient & { calls: BaselineHttpRequest[] } {
  const calls: BaselineHttpRequest[] = [];
  let index = 0;
  return {
    calls,
    async post(request) {
      calls.push(request);
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return {
        status: next.status,
        bodyText: typeof next.body === 'string' ? next.body : JSON.stringify(next.body),
      };
    },
  };
}

const env = (provider: string): Record<string, string> => ({
  [baselineKeyName(provider as never)]: KEY,
});

const openaiBody = (model: string, text = 'Canberra', usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }) => ({
  id: 'chatcmpl-1',
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { ...usage, completion_tokens_details: { reasoning_tokens: 3 } },
});

const request = (overrides: Partial<BaselineRequest> = {}): BaselineRequest => ({
  provider: 'openai',
  model: 'gpt-5.5-pro',
  prompt: 'What is the capital of Australia?',
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('model identity', () => {
  it.each([
    ['gpt-5.5-pro', 'gpt-5.5-pro', 'exact'],
    ['GPT-5.5-PRO', 'gpt-5.5-pro', 'exact'],
    ['gpt-5.5-pro', 'gpt-5.5-pro-2026-04-23', 'snapshot'],
    ['gpt-5.5-pro-2026-04-23', 'gpt-5.5-pro', 'snapshot'],
    ['claude-fable-5', 'claude-fable-5-20260601', 'snapshot'],
    ['gemini-3.1-pro', 'models/gemini-3.1-pro', 'exact'],
    ['grok-4.3', 'grok-4.3-latest', 'snapshot'],
    ['claude-fable-5', 'Qwen/Qwen3-32B', 'mismatch'],
    ['gpt-5.5-pro', 'gpt-5.5-pro-mini', 'mismatch'],
    ['gpt-5.5-pro-2026-04-23', 'gpt-5.5-pro-2026-08-01', 'mismatch'],
    ['claude-opus-4-8', 'claude-opus-4-7', 'mismatch'],
  ])('%s answered by %s is %s', (requested, reported, expected) => {
    expect(classifyModelIdentity(requested, reported)).toBe(expected);
  });

  it('an absent or blank reported model is unreported, never confirmed', () => {
    expect(classifyModelIdentity('gpt-5', undefined)).toBe('unreported');
    expect(classifyModelIdentity('gpt-5', '  ')).toBe('unreported');
    expect(providerConfirmsModel('gpt-5', null)).toBe(false);
    expect(providerConfirmsModel('gpt-5', 'gpt-5-2026-01-01')).toBe(true);
  });
});

describe('request shaping per provider', () => {
  it('openai: bearer key, chat completions, completion-token cap and the requested effort', async () => {
    const http = scripted({ status: 200, body: openaiBody('gpt-5.5-pro-2026-04-23') });
    const client = createNativeBaselineClient({ http, env: env('openai') });

    await client.call(request({ reasoningEffort: 'high', maxOutputTokens: 4000, system: 'Be brief.' }));

    const [call] = http.calls;
    expect(call.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(call.body);
    expect(body).toMatchObject({ model: 'gpt-5.5-pro', max_completion_tokens: 4000, reasoning_effort: 'high' });
    expect(body.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'What is the capital of Australia?' },
    ]);
    expect(body.temperature).toBeUndefined();
  });

  it('xai: only two effort levels exist, medium maps to the higher', async () => {
    const http = scripted({ status: 200, body: openaiBody('grok-4.3') });
    const client = createNativeBaselineClient({ http, env: env('xai') });

    await client.call(request({ provider: 'xai', model: 'grok-4.3', reasoningEffort: 'medium' }));

    expect(http.calls[0].url).toBe('https://api.x.ai/v1/chat/completions');
    expect(JSON.parse(http.calls[0].body).reasoning_effort).toBe('high');
    await client.call(request({ provider: 'xai', model: 'grok-4.3', reasoningEffort: 'low' }));
    expect(JSON.parse(http.calls[1].body).reasoning_effort).toBe('low');
  });

  it('anthropic: x-api-key header, thinking budget above which max_tokens is raised, no custom temperature while thinking', async () => {
    const http = scripted({
      status: 200,
      body: {
        model: 'claude-fable-5',
        content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'Canberra' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    });
    const client = createNativeBaselineClient({ http, env: env('anthropic') });

    const result = await client.call(
      request({ provider: 'anthropic', model: 'claude-fable-5', reasoningEffort: 'medium', maxOutputTokens: 2048, temperature: 0.2 })
    );

    const call = http.calls[0];
    expect(call.url).toBe('https://api.anthropic.com/v1/messages');
    expect(call.headers['x-api-key']).toBe(KEY);
    expect(call.headers.authorization).toBeUndefined();
    const body = JSON.parse(call.body);
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    expect(body.max_tokens).toBeGreaterThan(4096);
    expect(body.temperature).toBeUndefined();
    expect(result.text).toBe('Canberra');
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 20, totalTokens: 30 });
  });

  it('google: key in the header (not the URL), model in the path, thinking budget in the generation config', async () => {
    const http = scripted({
      status: 200,
      body: {
        modelVersion: 'gemini-3.1-pro',
        candidates: [
          { content: { parts: [{ text: 'hidden', thought: true }, { text: 'Canberra' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 4, totalTokenCount: 15, thoughtsTokenCount: 4 },
      },
    });
    const client = createNativeBaselineClient({ http, env: env('google') });

    const result = await client.call(request({ provider: 'google', model: 'gemini-3.1-pro', reasoningEffort: 'low' }));

    const call = http.calls[0];
    expect(call.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro:generateContent');
    expect(call.url).not.toContain(KEY);
    expect(call.headers['x-goog-api-key']).toBe(KEY);
    expect(JSON.parse(call.body).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(result.text).toBe('Canberra');
    expect(result.servedModel).toBe('gemini-3.1-pro');
    expect(result.usage.reasoningTokens).toBe(4);
  });

  it('no effort requested sends no effort field', async () => {
    const http = scripted({ status: 200, body: openaiBody('gpt-5.5-pro') });
    await createNativeBaselineClient({ http, env: env('openai') }).call(request());
    expect(JSON.parse(http.calls[0].body).reasoning_effort).toBeUndefined();
  });
});

describe('result', () => {
  it('records the model the vendor reported, the effort asked, usage, the raw body and its hash', async () => {
    const body = openaiBody('gpt-5.5-pro-2026-04-23');
    const http = scripted({ status: 200, body });
    let clock = 1_000;
    const client = createNativeBaselineClient({ http, env: env('openai'), now: () => (clock += 250) });

    const result = await client.call(request({ reasoningEffort: 'high' }));

    expect(result.ok).toBe(true);
    expect(result.requestedModel).toBe('gpt-5.5-pro');
    expect(result.servedModel).toBe('gpt-5.5-pro-2026-04-23');
    expect(result.identity).toBe('snapshot');
    expect(result.reasoningEffort).toBe('high');
    expect(result.text).toBe('Canberra');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5, totalTokens: 17, reasoningTokens: 3 });
    expect(result.latencyMs).toBe(250);
    expect(result.httpStatus).toBe(200);
    expect(result.rawBody).toBe(JSON.stringify(body));
    expect(result.rawBodySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.failure).toBeNull();
    expect(new Date(result.requestedAt).toISOString()).toBe(result.requestedAt);
  });

  it('a vendor that answers with another model is a failed row that still carries what it said', async () => {
    const http = scripted({ status: 200, body: openaiBody('Qwen/Qwen3-32B') });
    const result = await createNativeBaselineClient({ http, env: env('openai') }).call(request());

    expect(result.ok).toBe(false);
    expect(result.identity).toBe('mismatch');
    expect(result.servedModel).toBe('Qwen/Qwen3-32B');
    expect(result.failure?.kind).toBe('identity_mismatch');
    expect(result.text).toBe('Canberra');
    expect(result.usage.totalTokens).toBe(17);
  });

  it('a vendor that reports no model is ok but unconfirmed', async () => {
    const body = openaiBody('x') as Record<string, unknown>;
    delete body.model;
    const result = await createNativeBaselineClient({ http: scripted({ status: 200, body }), env: env('openai') }).call(request());
    expect(result.ok).toBe(true);
    expect(result.identity).toBe('unreported');
    expect(providerConfirmsModel(result.requestedModel, result.servedModel)).toBe(false);
  });

  it('zero usage or empty text is not a success', async () => {
    const noUsage = await createNativeBaselineClient({
      http: scripted({ status: 200, body: openaiBody('gpt-5.5-pro', 'Canberra', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }) }),
      env: env('openai'),
    }).call(request());
    expect(noUsage.ok).toBe(false);
    expect(noUsage.failure?.kind).toBe('empty');

    const noText = await createNativeBaselineClient({
      http: scripted({ status: 200, body: openaiBody('gpt-5.5-pro', '   ') }),
      env: env('openai'),
    }).call(request());
    expect(noText.ok).toBe(false);
    expect(noText.failure?.kind).toBe('empty');
  });
});

describe('failures are failed rows, never another model', () => {
  it('a missing key makes no call and names the variable', async () => {
    const http = scripted({ status: 200, body: {} });
    const result = await createNativeBaselineClient({ http, env: {} }).call(request());

    expect(http.calls).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.failure?.kind).toBe('missing_key');
    expect(result.failure?.message).toContain('BASELINE_OPENAI_API_KEY');
  });

  it('a blank key counts as missing, and the gateway provider keys are not read', async () => {
    const http = scripted({ status: 200, body: {} });
    const client = createNativeBaselineClient({ http, env: { BASELINE_OPENAI_API_KEY: '   ', OPENAI_API_KEY: KEY } });
    const result = await client.call(request());
    expect(http.calls).toHaveLength(0);
    expect(result.failure?.kind).toBe('missing_key');
  });

  it('an HTTP error keeps the status and an excerpt, with the key scrubbed', async () => {
    const http = scripted({ status: 401, body: `{"error":"bad key ${KEY}"}` });
    const result = await createNativeBaselineClient({ http, env: env('openai') }).call(request());

    expect(result.ok).toBe(false);
    expect(result.httpStatus).toBe(401);
    expect(result.failure?.kind).toBe('http');
    expect(result.failure?.message).toContain('HTTP 401');
    expect(JSON.stringify(result.failure)).not.toContain(KEY);
  });

  it('there is no retry and no second provider call after a failure', async () => {
    const http = scripted({ status: 503, body: 'overloaded' }, { status: 200, body: openaiBody('gpt-5.5-pro') });
    const result = await createNativeBaselineClient({ http, env: env('openai') }).call(request());
    expect(http.calls).toHaveLength(1);
    expect(result.failure?.kind).toBe('http');
  });

  it('a network error and a timeout are told apart', async () => {
    const network = await createNativeBaselineClient({
      http: scripted(new Error(`connect ECONNREFUSED ${KEY}`)),
      env: env('openai'),
    }).call(request());
    expect(network.failure?.kind).toBe('network');
    expect(network.failure?.message).not.toContain(KEY);

    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const timeout = await createNativeBaselineClient({ http: scripted(abort), env: env('openai') }).call(request());
    expect(timeout.failure?.kind).toBe('timeout');
  });

  it('a body that is not JSON is a bad response that keeps the raw text and its hash', async () => {
    const result = await createNativeBaselineClient({ http: scripted({ status: 200, body: '<html>nope</html>' }), env: env('openai') }).call(request());
    expect(result.failure?.kind).toBe('bad_response');
    expect(result.rawBody).toBe('<html>nope</html>');
    expect(result.rawBodySha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('an unknown provider is unsupported and makes no call', async () => {
    const http = scripted({ status: 200, body: {} });
    const result = await createNativeBaselineClient({ http, env: {} }).call(request({ provider: 'mistral' as never }));
    expect(http.calls).toHaveLength(0);
    expect(result.failure?.kind).toBe('unsupported');
  });
});

describe('isolation', () => {
  it('never touches the global fetch when a transport is injected, and the key never leaves the request header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network is off in tests'));
    const http = scripted({ status: 200, body: openaiBody('gpt-5.5-pro') });

    const result = await createNativeBaselineClient({ http, env: env('openai') }).call(request());

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(http.calls[0].body).not.toContain(KEY);
  });

  it('the default transport is fetch, built only when none is injected, with the request as given', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(openaiBody('gpt-5.5-pro')), { status: 200 }));
    const http = createFetchHttpClient(fetchImpl as unknown as typeof fetch);

    const response = await http.post({ url: 'https://api.openai.com/v1/chat/completions', headers: { a: 'b' }, body: '{}', timeoutMs: 1000 });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init.method).toBe('POST');
  });

  it('endpoints are fixed vendor hosts for every provider', async () => {
    const hosts = new Set<string>();
    for (const provider of ['openai', 'anthropic', 'google', 'xai'] as const) {
      const http = scripted({ status: 200, body: {} });
      await createNativeBaselineClient({ http, env: env(provider) }).call(request({ provider, model: 'm' }));
      hosts.add(new URL(http.calls[0].url).host);
    }
    expect([...hosts].sort()).toEqual([
      'api.anthropic.com',
      'api.openai.com',
      'api.x.ai',
      'generativelanguage.googleapis.com',
    ]);
  });
});
