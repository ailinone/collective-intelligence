// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * chat-routes wiring for `ci_chat_stream_usage_missing_total` (2026-11).
 *
 * Source-level pin (same style as chat-stream-abort-metrics-wiring.test.ts):
 * the recorder must be imported and called on BOTH streaming paths, after the
 * stream finished and before the debit/cost attribution that reads the usage,
 * so a provider that still omits usage shows up in the counter instead of
 * silently billing zero.
 */
import { describe, expect, it } from 'vitest';
import { readChatPathSource } from './chat-path-sources';

const routesSrc = readChatPathSource();

describe('chat-routes: streaming usage-missing counter', () => {
  it('imports the recorder from the metrics module', () => {
    expect(routesSrc).toMatch(
      /import \{[^}]*recordChatStreamUsageMissing[^}]*\} from '@\/observability\/ci-metrics'/
    );
  });

  it('records the collective path once, right before the completion settlement', () => {
    const calls = routesSrc.match(/recordChatStreamUsageMissing\(\{ path: 'collective'/g) ?? [];
    expect(calls).toHaveLength(1);
    const at = routesSrc.indexOf("recordChatStreamUsageMissing({ path: 'collective'");
    const settleAt = routesSrc.indexOf("envelope.settleStream('completed'", at);
    expect(settleAt).toBeGreaterThan(at);
    expect(settleAt - at).toBeLessThan(700);
    expect(routesSrc.slice(at - 200, at)).toContain('if (!streamUsage)');
  });

  it('records the single path once, by adapter name, right before the stream cost estimate', () => {
    const calls = routesSrc.match(/recordChatStreamUsageMissing\(\{ path: 'single'/g) ?? [];
    expect(calls).toHaveLength(1);
    const at = routesSrc.indexOf("recordChatStreamUsageMissing({ path: 'single'");
    expect(routesSrc.slice(at, at + 120)).toContain('provider: candidate.adapter.getName()');
    const costAt = routesSrc.indexOf('const streamCostUsd = streamCostAttribution', at);
    expect(costAt).toBeGreaterThan(at);
    expect(costAt - at).toBeLessThan(300);
    expect(routesSrc.slice(at - 200, at)).toContain(
      'if (!(promptTokens > 0 || completionTokens > 0))'
    );
  });
});
