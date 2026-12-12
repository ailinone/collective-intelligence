// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring contract for the streaming client-abort counters in chat-routes.ts.
 *
 * Same string-grep rationale as collective-disconnect-abort-wiring.test.ts:
 * the streaming branches sit behind the full auth/governance/wallet chain of a
 * 4k-line route module, so a functional route test would need the whole app
 * fixture. The counters' own behavior is covered functionally in
 * observability/__tests__/ci-metrics.chat-stream-abort.test.ts, and the abort
 * settlement of both paths in chat-execution-paths-parity.test.ts.
 *
 * What is locked here:
 *  1. Both branches (collective + single fast path) record a stream start.
 *  2. Both abort branches settle through the execution envelope, whose
 *     `settleClientAbort` records the abort in the SAME block as the
 *     structured `*_stream_client_abort` event, before the settlement.
 *  3. The metric calls are observability only: nothing between the record and
 *     the settlement touches the wallet directly (no debit, no usage
 *     tracking outside settleChatStream).
 *  4. The strategy label is the RESOLVED execution strategy (bounded enum),
 *     never the raw client-supplied string.
 */
import { describe, it, expect } from 'vitest';
import {
  readChatExecutionEnvelopeSource,
  readChatPathSource,
  readChatRoutesSource,
} from './chat-path-sources';

const routesSrc = readChatRoutesSource();
const envelopeSrc = readChatExecutionEnvelopeSource();
const pathSrc = readChatPathSource();

function blockBetween(src: string, from: RegExp, to: string): string {
  const match = from.exec(src);
  expect(match, `anchor not found: ${from}`).not.toBeNull();
  const start = match!.index;
  const end = src.indexOf(to, start);
  expect(end, `anchor not found after start: ${to}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

const abortBlock = () =>
  blockBetween(envelopeSrc, /async settleClientAbort\(/, '\n  disposeDisconnect(');

describe('chat-routes: streaming client-abort counters', () => {
  it('imports both recorders from the metrics module', () => {
    expect(pathSrc).toMatch(
      /import \{[^}]*recordChatStreamStarted[^}]*\} from '@\/observability\/ci-metrics'/
    );
    expect(envelopeSrc).toMatch(
      /import \{[^}]*recordChatStreamClientAbort[^}]*\} from '@\/observability\/ci-metrics'/
    );
  });

  it('records a stream start once per branch', () => {
    expect(pathSrc.match(/recordChatStreamStarted\(\{ path: 'collective'/g)?.length).toBe(1);
    expect(pathSrc.match(/recordChatStreamStarted\(\{ path: 'single'/g)?.length).toBe(1);
  });

  it('records the abort before the settlement and the structured event of each path', () => {
    const block = abortBlock();
    const record = block.indexOf('recordChatStreamClientAbort({ path,');
    const settle = block.indexOf("await this.settleStream('aborted'");
    expect(record).toBeGreaterThan(-1);
    expect(settle).toBeGreaterThan(record);
    expect(block).toMatch(/const phase = params\.streamedAny \? 'mid_stream' : 'before_first_chunk'/);
    expect(block).toContain("event: 'collective_stream_client_abort'");
    expect(block).toContain("event: 'single_stream_client_abort'");
  });

  it('each path reports whether anything reached the client before the abort', () => {
    expect(pathSrc).toMatch(/settleClientAbort\(\{\s*streamedAny: firstChunkAt,/);
    expect(pathSrc).toMatch(/settleClientAbort\(\{\s*streamedAny: streamedAnyBytes,/);
  });

  // S0-05: an abort is settled (partial debit) through the single settlement
  // path; the behaviour is pinned in services/__tests__/chat-collective-billing.test.ts.
  it('settles every abort through settleChatStream, never a direct wallet write', () => {
    expect(abortBlock()).not.toMatch(/debitChatRequest|settleChatHold|PrepaidWallet/);
    const settleStream = blockBetween(envelopeSrc, /async settleStream\(/, '\n  }\n');
    expect(settleStream).toContain('return settleChatStream({');
    expect(pathSrc.match(/await envelope\.settleClientAbort\(\{/g)).toHaveLength(2);
  });

  it('labels with the resolved execution strategy, never the raw request value', () => {
    const starts = pathSrc.match(/recordChatStreamStarted\(\{[\s\S]*?\}\);/g);
    expect(starts?.length).toBe(2);
    for (const call of starts ?? []) {
      expect(call).toContain('strategy: resolvedExecutionStrategy');
      expect(call).not.toContain('requestedStrategy');
    }
    const aborts = pathSrc.match(/settleClientAbort\(\{[\s\S]*?\}\);/g);
    expect(aborts?.length).toBe(2);
    for (const call of aborts ?? []) {
      expect(call).toContain('metricStrategy: resolvedExecutionStrategy');
    }
    expect(abortBlock()).toContain(
      'recordChatStreamClientAbort({ path, strategy: params.metricStrategy, phase })'
    );
  });
});
