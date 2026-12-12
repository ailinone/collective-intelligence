// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Native baseline client: calls a model provider's own API, OUTSIDE the gateway.
 *
 * A comparison "collective vs the best single frontier model" is only worth
 * something if the single model really is that model. Called through the
 * gateway, a baseline arm was answered by whatever the gateway's fallback chain
 * landed on (the July 2026 campaign: 0 of 137 scored rows of four named
 * flagships were answered by them). This client goes straight to the vendor with
 * a fixed endpoint per provider and records what the vendor says answered.
 *
 * Properties the harness relies on:
 *
 *   - no gateway code: this module imports nothing but node:crypto and the pure
 *     identity matcher; it shares no routing, fallback, cache or billing code;
 *   - the HTTP client is injected (`BaselineHttpClient`); the default one wraps
 *     the global `fetch` and is only built when the caller does not pass one, so
 *     tests run with a scripted client and never touch the network;
 *   - API keys come from the environment only (`BASELINE_<PROVIDER>_API_KEY`),
 *     are put in one request header and never stored, logged, or returned;
 *   - endpoints are constants: there is no base-URL option, so a key cannot be
 *     pointed at another host;
 *   - one attempt, no retry, no fallback: an infrastructure failure is a failed
 *     row, never another model's answer;
 *   - the result keeps the model id the vendor reported, the reasoning effort that
 *     was requested, the vendor's usage and the raw body with its SHA-256.
 */

import { createHash } from 'node:crypto';
import { classifyModelIdentity, type ModelIdentity } from './model-identity';

export type BaselineProvider = 'openai' | 'anthropic' | 'google' | 'xai';
export type BaselineReasoningEffort = 'low' | 'medium' | 'high';

export const BASELINE_PROVIDERS: readonly BaselineProvider[] = ['openai', 'anthropic', 'google', 'xai'];

export interface BaselineHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface BaselineHttpResponse {
  status: number;
  bodyText: string;
}

/** Injected transport. A thrown error means "no HTTP response" (network, timeout). */
export interface BaselineHttpClient {
  post(request: BaselineHttpRequest): Promise<BaselineHttpResponse>;
}

export interface BaselineRequest {
  provider: BaselineProvider;
  /** The vendor's own model id, exactly as the vendor's API names it. */
  model: string;
  prompt: string;
  system?: string;
  maxOutputTokens?: number;
  temperature?: number;
  reasoningEffort?: BaselineReasoningEffort;
  timeoutMs?: number;
}

export type BaselineFailureKind =
  | 'missing_key'
  | 'unsupported'
  | 'http'
  | 'network'
  | 'timeout'
  | 'bad_response'
  | 'empty'
  | 'identity_mismatch';

export interface BaselineUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
}

export interface BaselineResult {
  /** True only for a 2xx answer with text, usage and the requested model (or a snapshot of it). */
  ok: boolean;
  provider: BaselineProvider;
  requestedModel: string;
  /** The `model` the vendor reported, verbatim; null when it reported none. */
  servedModel: string | null;
  identity: ModelIdentity;
  /** The effort that was requested (null when none was). */
  reasoningEffort: BaselineReasoningEffort | null;
  text: string;
  finishReason: string | null;
  usage: BaselineUsage;
  latencyMs: number;
  httpStatus: number | null;
  requestedAt: string;
  rawBody: string | null;
  rawBodySha256: string | null;
  failure: { kind: BaselineFailureKind; message: string } | null;
}

export interface NativeBaselineOptions {
  http?: BaselineHttpClient;
  env?: Record<string, string | undefined>;
  /** Milliseconds clock for latency; default `Date.now`. */
  now?: () => number;
  defaultTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const ERROR_BODY_EXCERPT = 300;

/** Same budgets the gateway documents for its graded effort. */
const EFFORT_THINKING_BUDGET: Record<BaselineReasoningEffort, number> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

const ENDPOINTS = {
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  xai: 'https://api.x.ai/v1/chat/completions',
  googleBase: 'https://generativelanguage.googleapis.com/v1beta/models/',
} as const;

export function baselineKeyName(provider: BaselineProvider): string {
  return `BASELINE_${provider.toUpperCase()}_API_KEY`;
}

/** Real network transport, built only when nobody injected one. */
export function createFetchHttpClient(fetchImpl: typeof fetch = globalThis.fetch): BaselineHttpClient {
  return {
    async post(request) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);
      try {
        const response = await fetchImpl(request.url, {
          method: 'POST',
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
        });
        return { status: response.status, bodyText: await response.text() };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

interface Prepared {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function prepare(request: BaselineRequest, key: string): Prepared | null {
  const maxTokens = request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const effort = request.reasoningEffort;
  switch (request.provider) {
    case 'openai': {
      const messages = [
        ...(request.system ? [{ role: 'system', content: request.system }] : []),
        { role: 'user', content: request.prompt },
      ];
      return {
        url: ENDPOINTS.openai,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: {
          model: request.model,
          messages,
          max_completion_tokens: maxTokens,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(effort ? { reasoning_effort: effort } : {}),
        },
      };
    }
    case 'xai': {
      const messages = [
        ...(request.system ? [{ role: 'system', content: request.system }] : []),
        { role: 'user', content: request.prompt },
      ];
      return {
        url: ENDPOINTS.xai,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: {
          model: request.model,
          messages,
          max_tokens: maxTokens,
          stream: false,
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          // xAI accepts two levels; medium is not one of them, so it maps to the higher.
          ...(effort ? { reasoning_effort: effort === 'low' ? 'low' : 'high' } : {}),
        },
      };
    }
    case 'anthropic': {
      const budget = effort ? EFFORT_THINKING_BUDGET[effort] : undefined;
      return {
        url: ENDPOINTS.anthropic,
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: {
          model: request.model,
          // The API requires max_tokens above the thinking budget.
          max_tokens: budget !== undefined ? Math.max(maxTokens, budget + 1024) : maxTokens,
          messages: [{ role: 'user', content: request.prompt }],
          ...(request.system ? { system: request.system } : {}),
          // Extended thinking forbids a custom temperature.
          ...(request.temperature !== undefined && budget === undefined
            ? { temperature: request.temperature }
            : {}),
          ...(budget !== undefined ? { thinking: { type: 'enabled', budget_tokens: budget } } : {}),
        },
      };
    }
    case 'google': {
      const budget = effort ? EFFORT_THINKING_BUDGET[effort] : undefined;
      return {
        url: `${ENDPOINTS.googleBase}${encodeURIComponent(request.model)}:generateContent`,
        headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        body: {
          contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
          ...(request.system ? { systemInstruction: { parts: [{ text: request.system }] } } : {}),
          generationConfig: {
            maxOutputTokens: maxTokens,
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(budget !== undefined ? { thinkingConfig: { thinkingBudget: budget } } : {}),
          },
        },
      };
    }
    default:
      return null;
  }
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface Parsed {
  text: string;
  servedModel: string | null;
  finishReason: string | null;
  usage: BaselineUsage;
}

function parseBody(provider: BaselineProvider, body: unknown): Parsed | null {
  if (typeof body !== 'object' || body === null) return null;
  const root = body as Record<string, unknown>;
  if (provider === 'openai' || provider === 'xai') {
    const choices = Array.isArray(root.choices) ? root.choices : [];
    const first = (choices[0] ?? {}) as Record<string, unknown>;
    const message = (first.message ?? {}) as Record<string, unknown>;
    const usage = (root.usage ?? {}) as Record<string, unknown>;
    const details = (usage.completion_tokens_details ?? {}) as Record<string, unknown>;
    const input = num(usage.prompt_tokens);
    const output = num(usage.completion_tokens);
    return {
      text: typeof message.content === 'string' ? message.content : '',
      servedModel: typeof root.model === 'string' ? root.model : null,
      finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : null,
      usage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: num(usage.total_tokens) ?? (input !== null && output !== null ? input + output : null),
        reasoningTokens: num(details.reasoning_tokens),
      },
    };
  }
  if (provider === 'anthropic') {
    const blocks = Array.isArray(root.content) ? (root.content as Array<Record<string, unknown>>) : [];
    const usage = (root.usage ?? {}) as Record<string, unknown>;
    const input = num(usage.input_tokens);
    const output = num(usage.output_tokens);
    return {
      text: blocks
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join(''),
      servedModel: typeof root.model === 'string' ? root.model : null,
      finishReason: typeof root.stop_reason === 'string' ? root.stop_reason : null,
      usage: {
        inputTokens: input,
        outputTokens: output,
        totalTokens: input !== null && output !== null ? input + output : null,
        reasoningTokens: null,
      },
    };
  }
  // google
  const candidates = Array.isArray(root.candidates) ? (root.candidates as Array<Record<string, unknown>>) : [];
  const first = candidates[0] ?? {};
  const content = (first.content ?? {}) as Record<string, unknown>;
  const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];
  const usage = (root.usageMetadata ?? {}) as Record<string, unknown>;
  const candidatesTokens = num(usage.candidatesTokenCount);
  const thoughtTokens = num(usage.thoughtsTokenCount);
  return {
    text: parts
      .filter((p) => typeof p.text === 'string' && p.thought !== true)
      .map((p) => p.text as string)
      .join(''),
    servedModel: typeof root.modelVersion === 'string' ? root.modelVersion : null,
    finishReason: typeof first.finishReason === 'string' ? first.finishReason : null,
    usage: {
      inputTokens: num(usage.promptTokenCount),
      // Google bills thinking tokens as output, and reports them apart from the candidates.
      outputTokens:
        candidatesTokens === null && thoughtTokens === null
          ? null
          : (candidatesTokens ?? 0) + (thoughtTokens ?? 0),
      totalTokens: num(usage.totalTokenCount),
      reasoningTokens: num(usage.thoughtsTokenCount),
    },
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function scrub(text: string, secret: string): string {
  return secret.length >= 8 ? text.split(secret).join('[redacted]') : text;
}

export interface NativeBaselineClient {
  call(request: BaselineRequest): Promise<BaselineResult>;
}

export function createNativeBaselineClient(options: NativeBaselineOptions = {}): NativeBaselineClient {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  let http: BaselineHttpClient | undefined = options.http;

  return {
    async call(request) {
      const startedAtMs = now();
      const requestedAt = new Date(startedAtMs).toISOString();
      const base: BaselineResult = {
        ok: false,
        provider: request.provider,
        requestedModel: request.model,
        servedModel: null,
        identity: 'unreported',
        reasoningEffort: request.reasoningEffort ?? null,
        text: '',
        finishReason: null,
        usage: { inputTokens: null, outputTokens: null, totalTokens: null, reasoningTokens: null },
        latencyMs: 0,
        httpStatus: null,
        requestedAt,
        rawBody: null,
        rawBodySha256: null,
        failure: null,
      };
      const fail = (kind: BaselineFailureKind, message: string, extra: Partial<BaselineResult> = {}): BaselineResult => ({
        ...base,
        ...extra,
        latencyMs: now() - startedAtMs,
        failure: { kind, message },
      });

      if (!BASELINE_PROVIDERS.includes(request.provider)) {
        return fail('unsupported', `provider ${String(request.provider)} has no native baseline client`);
      }
      const key = (env[baselineKeyName(request.provider)] ?? '').trim();
      if (!key) {
        return fail('missing_key', `${baselineKeyName(request.provider)} is not set; no call was made`);
      }
      const prepared = prepare(request, key);
      if (!prepared) {
        return fail('unsupported', `provider ${String(request.provider)} has no native baseline client`);
      }

      if (!http) http = createFetchHttpClient();
      let response: BaselineHttpResponse;
      try {
        response = await http.post({
          url: prepared.url,
          headers: prepared.headers,
          body: JSON.stringify(prepared.body),
          timeoutMs: request.timeoutMs ?? defaultTimeoutMs,
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const message = scrub(error instanceof Error ? error.message : String(error), key);
        const timedOut = name === 'AbortError' || name === 'TimeoutError' || /timed? ?out/i.test(message);
        return fail(timedOut ? 'timeout' : 'network', message.slice(0, ERROR_BODY_EXCERPT));
      }

      const rawBody = response.bodyText;
      const rawBodySha256 = sha256(rawBody);
      const withBody = { httpStatus: response.status, rawBody, rawBodySha256 };
      if (response.status < 200 || response.status >= 300) {
        return fail('http', `HTTP ${response.status}: ${scrub(rawBody, key).slice(0, ERROR_BODY_EXCERPT)}`, withBody);
      }
      let json: unknown;
      try {
        json = JSON.parse(rawBody);
      } catch {
        return fail('bad_response', 'the response body is not JSON', withBody);
      }
      const parsed = parseBody(request.provider, json);
      if (!parsed) return fail('bad_response', 'the response body is not an object', withBody);

      const identity = classifyModelIdentity(request.model, parsed.servedModel);
      const completed: BaselineResult = {
        ...base,
        ...withBody,
        servedModel: parsed.servedModel,
        identity,
        text: parsed.text,
        finishReason: parsed.finishReason,
        usage: parsed.usage,
        latencyMs: now() - startedAtMs,
      };
      if (identity === 'mismatch') {
        return {
          ...completed,
          failure: {
            kind: 'identity_mismatch',
            message: `the provider reported '${parsed.servedModel}' for a request for '${request.model}'`,
          },
        };
      }
      if (!parsed.text.trim() || !parsed.usage.totalTokens) {
        return {
          ...completed,
          failure: {
            kind: 'empty',
            message: !parsed.text.trim() ? 'the response carried no text' : 'the response reported no token usage',
          },
        };
      }
      return { ...completed, ok: true };
    },
  };
}
