// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `ci_chat_stream_started_total` / `ci_chat_stream_client_abort_total`.
 *
 * The no-debit-on-disconnect policy (ci#751) could not be measured: the abort
 * was only a log line and container logs die with every deploy. These counters
 * pin the contract the dashboards and alerts will rely on: which labels exist,
 * that phases are kept apart, and that the raw request value or a tenant id
 * never becomes a label (cardinality).
 */
import { describe, expect, it } from 'vitest';
import {
  chatStreamClientAbortTotal,
  chatStreamStartedTotal,
  recordChatStreamClientAbort,
  recordChatStreamStarted,
} from '@/observability/ci-metrics';

type Sample = { labels: Record<string, string | number>; value: number };

async function samples(counter: { get: () => Promise<{ values: Sample[] }> }): Promise<Sample[]> {
  return (await counter.get()).values;
}

function valueFor(all: Sample[], labels: Record<string, string>): number {
  const hit = all.find((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v));
  return hit?.value ?? 0;
}

describe('ci_chat_stream_started_total', () => {
  it('counts per path and strategy', async () => {
    const labels = { path: 'collective', strategy: 'test-started-a' };
    const before = valueFor(await samples(chatStreamStartedTotal), labels);

    recordChatStreamStarted({ path: 'collective', strategy: 'test-started-a' });
    recordChatStreamStarted({ path: 'collective', strategy: 'test-started-a' });
    recordChatStreamStarted({ path: 'single', strategy: 'test-started-a' });

    const after = await samples(chatStreamStartedTotal);
    expect(valueFor(after, labels)).toBe(before + 2);
    expect(valueFor(after, { path: 'single', strategy: 'test-started-a' })).toBe(1);
  });

  it("falls back to 'auto' when the strategy is missing or empty", async () => {
    const labels = { path: 'single', strategy: 'auto' };
    const before = valueFor(await samples(chatStreamStartedTotal), labels);

    recordChatStreamStarted({ path: 'single' });
    recordChatStreamStarted({ path: 'single', strategy: null });
    recordChatStreamStarted({ path: 'single', strategy: '' });

    expect(valueFor(await samples(chatStreamStartedTotal), labels)).toBe(before + 3);
  });
});

describe('ci_chat_stream_client_abort_total', () => {
  it('keeps mid_stream and before_first_chunk as separate series', async () => {
    const base = { path: 'single', strategy: 'test-abort-a' };
    const beforeMid = valueFor(await samples(chatStreamClientAbortTotal), {
      ...base,
      phase: 'mid_stream',
    });
    const beforeEarly = valueFor(await samples(chatStreamClientAbortTotal), {
      ...base,
      phase: 'before_first_chunk',
    });

    recordChatStreamClientAbort({ ...base, path: 'single', phase: 'mid_stream' });
    recordChatStreamClientAbort({ ...base, path: 'single', phase: 'mid_stream' });
    recordChatStreamClientAbort({ ...base, path: 'single', phase: 'before_first_chunk' });

    const after = await samples(chatStreamClientAbortTotal);
    expect(valueFor(after, { ...base, phase: 'mid_stream' })).toBe(beforeMid + 2);
    expect(valueFor(after, { ...base, phase: 'before_first_chunk' })).toBe(beforeEarly + 1);
  });

  it('does not move the started counter (the two are independent series)', async () => {
    const startedBefore = valueFor(await samples(chatStreamStartedTotal), {
      path: 'collective',
      strategy: 'test-abort-b',
    });

    recordChatStreamClientAbort({
      path: 'collective',
      strategy: 'test-abort-b',
      phase: 'mid_stream',
    });

    expect(
      valueFor(await samples(chatStreamStartedTotal), {
        path: 'collective',
        strategy: 'test-abort-b',
      })
    ).toBe(startedBefore);
  });

  it('only ever carries path, strategy and phase (no tenant or user label)', async () => {
    recordChatStreamClientAbort({
      path: 'collective',
      strategy: 'test-abort-c',
      phase: 'mid_stream',
    });
    recordChatStreamStarted({ path: 'collective', strategy: 'test-abort-c' });

    for (const s of await samples(chatStreamClientAbortTotal)) {
      expect(Object.keys(s.labels).sort()).toEqual(['path', 'phase', 'strategy']);
    }
    for (const s of await samples(chatStreamStartedTotal)) {
      expect(Object.keys(s.labels).sort()).toEqual(['path', 'strategy']);
    }
  });
});
