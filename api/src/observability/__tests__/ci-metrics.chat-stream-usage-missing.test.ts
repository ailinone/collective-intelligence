// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `ci_chat_stream_usage_missing_total` (2026-11): streams that ended without
 * provider-reported usage are recorded and debited at zero tokens. The
 * counter makes that residual visible per path/provider; labels stay bounded
 * (adapter name or 'unknown', never a tenant id).
 */
import { describe, expect, it } from 'vitest';
import {
  chatStreamUsageMissingTotal,
  recordChatStreamUsageMissing,
} from '@/observability/ci-metrics';

type Sample = { labels: Record<string, string | number>; value: number };

async function samples(counter: { get: () => Promise<{ values: Sample[] }> }): Promise<Sample[]> {
  return (await counter.get()).values;
}

function valueFor(all: Sample[], labels: Record<string, string>): number {
  const hit = all.find((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v));
  return hit?.value ?? 0;
}

describe('ci_chat_stream_usage_missing_total', () => {
  it('counts per path and provider', async () => {
    const labels = { path: 'single', provider: 'test-provider-a' };
    const before = valueFor(await samples(chatStreamUsageMissingTotal), labels);

    recordChatStreamUsageMissing({ path: 'single', provider: 'test-provider-a' });
    recordChatStreamUsageMissing({ path: 'single', provider: 'test-provider-a' });
    recordChatStreamUsageMissing({ path: 'collective', provider: 'test-provider-a' });

    const after = await samples(chatStreamUsageMissingTotal);
    expect(valueFor(after, labels)).toBe(before + 2);
    expect(valueFor(after, { path: 'collective', provider: 'test-provider-a' })).toBe(1);
  });

  it("falls back to 'unknown' when the provider is missing or empty", async () => {
    const labels = { path: 'collective', provider: 'unknown' };
    const before = valueFor(await samples(chatStreamUsageMissingTotal), labels);

    recordChatStreamUsageMissing({ path: 'collective' });
    recordChatStreamUsageMissing({ path: 'collective', provider: null });
    recordChatStreamUsageMissing({ path: 'collective', provider: '' });

    expect(valueFor(await samples(chatStreamUsageMissingTotal), labels)).toBe(before + 3);
  });

  it('exposes only bounded labels (no organization/user/request dimension)', () => {
    const names = (chatStreamUsageMissingTotal as unknown as { labelNames: string[] }).labelNames;
    expect([...names].sort()).toEqual(['path', 'provider']);
  });
});
