// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring contract for the two audit-24 hot-path reliability fixes on the
 * single/fast streaming branch of POST /v1/chat/completions (chat-routes.ts):
 *
 *   1. Client-disconnect guard on the FAST PATH. The collective branch has had
 *      attachClientDisconnectGuard since ci#751; the fast path — the most-used
 *      billed surface — silently kept consuming the provider stream (and
 *      debiting the wallet) after the client vanished mid-response.
 *
 *   2. Mid-stream failover. The fallback chain used to give up on the first
 *      token (`if (firstChunkSent) throw error`): a provider that died after
 *      streaming half an answer left the client with a truncated stream while
 *      every remaining live candidate sat unused.
 *
 * Why string-grep wiring tests (established repo pattern — see
 * collective-disconnect-abort-wiring.test.ts): the branch sits behind the
 * full auth/governance/wallet preHandler chain of a 4k-line route module, so
 * a functional route test would need the whole app fixture; the regression
 * mode here is silent refactoring of the wiring. The functional halves live
 * in client-disconnect-guard.functional.test.ts (detection) and
 * release-chat-hold.test.ts (hold release).
 */
import { describe, it, expect } from 'vitest';
import { readChatExecutionEnvelopeSource, readChatPathSource } from './chat-path-sources';

const routesSrc = readChatPathSource();
const envelopeSrc = readChatExecutionEnvelopeSource();

const ATTACH = 'attachClientDisconnectGuard(request.raw, reply.raw)';

function indexOfNth(haystack: string, needle: string, n: number): number {
  let at = -1;
  for (let i = 0; i < n; i++) {
    at = haystack.indexOf(needle, at + 1);
    if (at === -1) return -1;
  }
  return at;
}

// The fast-path section starts at its guard attach (the SECOND attach in the
// file — the first belongs to the collective branch) and the collective
// branch's `return` closes it before the fast path begins.
const fastPathStart = indexOfNth(routesSrc, ATTACH, 2);
const fastPathSrc = fastPathStart === -1 ? '' : routesSrc.slice(fastPathStart);

describe('chat-routes: fast-path client-disconnect guard (audit 24, fix 1)', () => {
  it('attaches a SECOND disconnect guard on the fast path, before the streaming plan is built', () => {
    expect(fastPathStart).toBeGreaterThan(-1);
    // The attach must precede createStreamingPlan (chain build) so a disconnect
    // during candidate resolution already latches before the first attempt.
    const planAt = fastPathSrc.indexOf('planner.createStreamingPlan(');
    expect(planAt).toBeGreaterThan(-1);
    expect(fastPathSrc.indexOf(ATTACH)).toBeLessThan(planAt);
  });

  it('races the abort sentinel into BOTH chunk waits (first-chunk deadline + idle deadline)', () => {
    // First-chunk race: since R2-14 it is raceFirstChunk (first-chunk-hedge.ts),
    // which races the deadline, the abort sentinel and an optional hedge; its
    // own suite proves the abort ends the wait and closes every stream.
    const firstRace = fastPathSrc.match(/raceFirstChunk\(\{[\s\S]{0,600}?abort: abortRace,/);
    expect(firstRace).not.toBeNull();
    // Idle (subsequent-chunk) race.
    const idleRace = fastPathSrc.match(
      /Promise\.race\(\[iterator\.next\(\), idleDeadline, abortRace\]\)/
    );
    expect(idleRace).not.toBeNull();
    // The sentinel is fed by the guard's own signal — one cancellation channel.
    expect(fastPathSrc).toMatch(
      /disconnectGuard\.signal\.addEventListener\('abort', \(\) => abortRaceResolve\?\.\(\), \{ once: true \}\)/
    );
  });

  it('closes the provider stream (iterator return) when the disconnect is noticed mid-stream', () => {
    // Both null-sentinel consumers must tear the upstream call down via
    // closeIterator — the same cancellation mechanism the idle timeout uses.
    const sentinelSites = fastPathSrc.match(/if \(result === null\) \{[\s\S]{0,800}?closeIterator\(\);/g);
    expect(sentinelSites?.length).toBe(2);
  });

  it('skips remaining candidates once the guard has fired', () => {
    expect(fastPathSrc).toMatch(/if \(disconnectGuard\.fired\) \{\s*break;\s*\}\s*let chunkCount = 0;/);
  });

  it('short-circuits ALL success accounting (incl. the wallet debit) on disconnect', () => {
    // The fired-break must sit BETWEEN the chunk loop's end and sendSSEDone —
    // i.e. before the success request-log row, hub write and trackChatUsage.
    const firedBreakAt = fastPathSrc.search(
      /if \(disconnectGuard\.fired\) \{\s*\/\/ The loop above broke on the disconnect/
    );
    expect(firedBreakAt).toBeGreaterThan(-1);
    const sendDoneAt = fastPathSrc.indexOf('sink.done();', firedBreakAt);
    const trackAt = fastPathSrc.indexOf('await envelope.settleSingleStreamCompletion({', firedBreakAt);
    expect(sendDoneAt).toBeGreaterThan(firedBreakAt);
    expect(trackAt).toBeGreaterThan(sendDoneAt);
  });

  it('never records a hub failure for an abort unwinding through the catch', () => {
    // Guard-fired break must be the FIRST statement of the candidate catch,
    // before recordRouteExecution(false) could demote a healthy route.
    const catchIdx = fastPathSrc.search(
      /\} catch \(error: unknown\) \{\s*\/\/ Fast-path disconnect guard: an exception unwinding/
    );
    expect(catchIdx).toBeGreaterThan(-1);
    const hubFailIdx = fastPathSrc.indexOf('recordRouteExecution(', catchIdx);
    const breakIdx = fastPathSrc.indexOf('break;', catchIdx);
    expect(breakIdx).toBeGreaterThan(-1);
    expect(breakIdx).toBeLessThan(hubFailIdx);
  });

  // S0-05: an abort settles the hold for what was delivered (behaviour pinned
  // in services/__tests__/chat-collective-billing.test.ts); this pins only
  // that the fast-path abort routes through that single settlement.
  it('emits the structured abort event and settles the hold through settleChatStream', () => {
    // The envelope (built with the gate's hold id) settles the abort as
    // `aborted` and writes the structured event; the path reports whether
    // anything reached the client.
    expect(envelopeSrc).toMatch(/event: 'single_stream_client_abort'/);
    expect(envelopeSrc).toContain(
      "await this.settleStream('aborted', params.streamedAny, params.strategy)"
    );
    expect(fastPathSrc).toMatch(/new ChatExecutionEnvelope\(\{\s*path: 'single',[\s\S]*?holdId: walletHoldId,/);
    const abortIdx = fastPathSrc.indexOf('await envelope.settleClientAbort({');
    expect(abortIdx).toBeGreaterThan(-1);
    expect(fastPathSrc.slice(abortIdx, abortIdx + 200)).toContain('streamedAny: streamedAnyBytes,');
    // The abort return happens BEFORE the all-providers-failed throw.
    const returnIdx = fastPathSrc.indexOf('sink.end();', abortIdx);
    const failSummaryIdx = fastPathSrc.indexOf('ALL streaming providers failed', abortIdx);
    expect(returnIdx).toBeGreaterThan(-1);
    expect(failSummaryIdx).toBeGreaterThan(returnIdx);
  });

  it('disposes the guard on every exit (success, abort, outer catch)', () => {
    expect(fastPathSrc.match(/disconnectGuard\.dispose\(\)/g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe('chat-routes: mid-stream failover after first token (audit 24, fix 2)', () => {
  it('emits the delimited restart signal: SSE comment + zero-delta AilinErrorMetadata frame', () => {
    expect(fastPathSrc).toContain('streaming-restart attempt=');
    expect(fastPathSrc).toMatch(/reason=midstream_failure/);
    // Machine-readable, non-terminal failure frame — the documented
    // AilinErrorMetadata shape, with an EMPTY delta so classifying clients
    // see a status frame, not assistant text and not a terminal error.
    const frameAt = fastPathSrc.indexOf("code: 'upstream_midstream_failed'");
    expect(frameAt).toBeGreaterThan(-1);
    const frameBlock = fastPathSrc.slice(frameAt - 400, frameAt + 100);
    expect(frameBlock).toMatch(/type: 'error'/);
    expect(frameBlock).toMatch(/delta: \{ content: '' \}/);
  });

  it('fails over to the next candidate after the signal; only the LAST failure rethrows', () => {
    // Anchor on the midstream-unique marker: the empty-stream guard (see
    // empty-stream-hub-feedback.test.ts) emits its own restart comment with
    // reason=empty_stream EARLIER in the file, so the generic prefix no longer
    // uniquely identifies this mechanism.
    const signalIdx = fastPathSrc.indexOf('reason=midstream_failure');
    expect(signalIdx).toBeGreaterThan(-1);
    // The signal is gated on candidates remaining...
    const gateAt = fastPathSrc.lastIndexOf('if (index + 1 < candidates.length) {', signalIdx);
    expect(gateAt).toBeGreaterThan(-1);
    // ...the signal+continue block follows the gate...
    const continueIdx = fastPathSrc.indexOf('continue;', gateAt);
    expect(continueIdx).toBeGreaterThan(-1);
    expect(continueIdx).toBeLessThan(fastPathSrc.length);
    // ...and the historical rethrow survives ONLY for the exhausted chain.
    const throwIdx = fastPathSrc.indexOf('throw error;', gateAt);
    expect(throwIdx).toBeGreaterThan(continueIdx);
  });

  it('restart comments and the regular attempt delimiter coexist (client-side delimitation)', () => {
    expect(fastPathSrc).toContain('streaming-provider attempt=');
    expect(fastPathSrc).toContain('streaming-restart attempt=');
  });
});
