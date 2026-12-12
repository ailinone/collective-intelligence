// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pure policy/parsing helpers behind `stream_options.include_usage` on the
 * OpenAI-compatible hub (2026-11, audit P0 billing). No adapter, no fetch.
 */
import { describe, expect, it } from 'vitest';
import {
  HUB_STREAM_INCLUDE_USAGE_EXCLUDE_ENV,
  HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV,
  countableUsage,
  isStreamOptionsRejection,
  readHubStreamUsage,
  resolveHubStreamUsagePolicy,
  withIncludeUsageOption,
} from '../hub-stream-usage';

function hubError(status: number | undefined, body: string, message = 'request failed'): Error {
  const error = new Error(message) as Error & {
    status?: number;
    body?: string;
    terminal?: boolean;
  };
  error.status = status;
  error.body = body;
  error.terminal = true;
  return error;
}

describe('resolveHubStreamUsagePolicy', () => {
  it('sends the field only for catalog include_usage when no env override is set', () => {
    const env = {};
    expect(
      resolveHubStreamUsagePolicy({ providerId: 'groq', catalogMode: 'include_usage', env })
    ).toEqual({
      requestIncludeUsage: true,
      source: 'catalog',
    });
    for (const catalogMode of ['native', 'unsupported', undefined] as const) {
      expect(resolveHubStreamUsagePolicy({ providerId: 'groq', catalogMode, env })).toEqual({
        requestIncludeUsage: false,
        source: 'default',
      });
    }
  });

  it('env include list forces the field on (case and whitespace insensitive, * matches every provider)', () => {
    const env = { [HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV]: ' Nebius ,chutes' };
    expect(resolveHubStreamUsagePolicy({ providerId: 'nebius', env })).toEqual({
      requestIncludeUsage: true,
      source: 'env-include',
    });
    expect(
      resolveHubStreamUsagePolicy({ providerId: 'chutes', catalogMode: 'native', env })
    ).toEqual({
      requestIncludeUsage: true,
      source: 'env-include',
    });
    expect(resolveHubStreamUsagePolicy({ providerId: 'novita', env }).requestIncludeUsage).toBe(
      false
    );
    expect(
      resolveHubStreamUsagePolicy({
        providerId: 'novita',
        env: { [HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV]: '*' },
      })
    ).toEqual({ requestIncludeUsage: true, source: 'env-include' });
  });

  it('env exclude list wins over the include list and the catalog', () => {
    const env = {
      [HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV]: 'groq',
      [HUB_STREAM_INCLUDE_USAGE_EXCLUDE_ENV]: 'groq',
    };
    expect(
      resolveHubStreamUsagePolicy({ providerId: 'groq', catalogMode: 'include_usage', env })
    ).toEqual({
      requestIncludeUsage: false,
      source: 'env-exclude',
    });
    expect(
      resolveHubStreamUsagePolicy({
        providerId: 'togetherai',
        catalogMode: 'include_usage',
        env: { [HUB_STREAM_INCLUDE_USAGE_EXCLUDE_ENV]: '*' },
      })
    ).toEqual({ requestIncludeUsage: false, source: 'env-exclude' });
  });
});

describe('withIncludeUsageOption', () => {
  it('adds stream_options only when asked and never overrides one the payload already has', () => {
    const base = { model: 'm', stream: true };
    expect(withIncludeUsageOption(base, false)).toBe(base);
    expect(withIncludeUsageOption(base, true)).toEqual({
      model: 'm',
      stream: true,
      stream_options: { include_usage: true },
    });
    const custom = { model: 'm', stream: true, stream_options: { include_usage: false } };
    expect(withIncludeUsageOption(custom, true)).toBe(custom);
  });
});

describe('isStreamOptionsRejection', () => {
  it('matches a 400/422 whose body or message names stream_options or include_usage', () => {
    expect(
      isStreamOptionsRejection(
        hubError(400, '{"error":{"message":"Unknown parameter: \'stream_options\'"}}')
      )
    ).toBe(true);
    expect(
      isStreamOptionsRejection(hubError(422, '{"detail":[{"loc":["body","stream_options"]}]}'))
    ).toBe(true);
    expect(
      isStreamOptionsRejection(
        hubError(
          400,
          '',
          'hub streaming chat completion failed: HTTP 400 include_usage not allowed'
        )
      )
    ).toBe(true);
  });

  it('ignores other statuses, 400s about something else and non-errors', () => {
    expect(isStreamOptionsRejection(hubError(401, 'stream_options'))).toBe(false);
    expect(isStreamOptionsRejection(hubError(429, 'stream_options'))).toBe(false);
    expect(isStreamOptionsRejection(hubError(500, 'stream_options'))).toBe(false);
    expect(isStreamOptionsRejection(hubError(undefined, 'stream_options'))).toBe(false);
    expect(isStreamOptionsRejection(hubError(400, '{"error":{"message":"model not found"}}'))).toBe(
      false
    );
    expect(isStreamOptionsRejection('stream_options')).toBe(false);
    expect(isStreamOptionsRejection(undefined)).toBe(false);
  });
});

describe('readHubStreamUsage', () => {
  it('reads usage from the chunk, or from x_groq.usage, preferring the chunk', () => {
    const openai = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };
    const groq = { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9, queue_time: 0.01 };
    expect(readHubStreamUsage({ usage: openai })).toBe(openai);
    expect(readHubStreamUsage({ x_groq: { id: 'req_1', usage: groq } })).toBe(groq);
    expect(readHubStreamUsage({ usage: openai, x_groq: { usage: groq } })).toBe(openai);
    expect(readHubStreamUsage({ usage: null, x_groq: { id: 'req_1' } })).toBeUndefined();
    expect(readHubStreamUsage({ choices: [] })).toBeUndefined();
  });
});

describe('countableUsage', () => {
  it('treats absent or all-zero usage as unknown', () => {
    expect(countableUsage(undefined)).toBeUndefined();
    expect(
      countableUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
    ).toBeUndefined();
    const real = { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 };
    expect(countableUsage(real)).toBe(real);
  });
});
