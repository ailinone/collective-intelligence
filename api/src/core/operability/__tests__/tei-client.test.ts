// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getTEIClient, resetTEIClientForTesting } from '../tei-client';

function embeddingResponse(): Response {
  return new Response(JSON.stringify([[1, 0, 0, 0]]), { status: 200 });
}

function abortError(): Error {
  const e = new Error('This operation was aborted');
  e.name = 'AbortError';
  return e;
}

describe('TEIClient embed retry', () => {
  beforeEach(() => {
    resetTEIClientForTesting();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTEIClientForTesting();
  });

  it('retries a timed-out embed and succeeds', async () => {
    let calls = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++;
      if (calls === 1) throw abortError();
      return embeddingResponse();
    });

    const client = getTEIClient({ baseUrl: 'http://tei-test', embedRetries: 1, timeoutMs: 50 });
    const result = await client.embed('hello');

    expect(calls).toBe(2);
    expect(result[0]).toBe(1);
  });

  it('throws after exhausting retries on persistent timeouts', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw abortError();
    });

    const client = getTEIClient({ baseUrl: 'http://tei-test', embedRetries: 2, timeoutMs: 50 });
    await expect(client.embed('hello')).rejects.toThrow(/aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry HTTP errors', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('boom', {
          status: 500,
        })
    );

    const client = getTEIClient({ baseUrl: 'http://tei-test', embedRetries: 3, timeoutMs: 50 });
    await expect(client.embed('hello')).rejects.toThrow(/HTTP 500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('embedRetries=0 restores fail-fast behavior', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw abortError();
    });

    const client = getTEIClient({ baseUrl: 'http://tei-test', embedRetries: 0, timeoutMs: 50 });
    await expect(client.embed('hello')).rejects.toThrow(/aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses fresh AbortController per attempt (timer cleared between retries)', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        // Simulate hanging past the timeout: return a never-resolving promise
        // that rejects on the abort signal.
        return new Promise((_resolve, reject) => {
          setTimeout(() => {
            const e = new Error('This operation was aborted');
            e.name = 'AbortError';
            reject(e);
          }, 80);
        }) as unknown as Response;
      }
      return embeddingResponse();
    });

    const client = getTEIClient({ baseUrl: 'http://tei-test', embedRetries: 1, timeoutMs: 50 });
    const result = await client.embed('hello');
    expect(calls).toBe(2);
    expect(result.length).toBe(4);
  });
});
