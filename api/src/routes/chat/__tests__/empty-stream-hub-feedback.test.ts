// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Empty-stream hub-feedback guard (2026-09-06 production incident).
 *
 * Root cause: `chat-routes.ts`'s single-model SSE streaming loop recorded a
 * hub SUCCESS for ANY provider stream that completed without throwing —
 * even one that delivered zero content and no tool call. `isRouteHot()`
 * (provider-operability-hub.ts) only compares `lastSuccessAt` to
 * `lastFailureAt`, so that false success kept a degenerate route "hot",
 * and the hot-first candidate reorder in this same file put the SAME
 * broken route back at the front of the fallback chain for every
 * subsequent `model=auto` request.
 *
 * Reproduced live: a route that streamed exactly 2 chunks with no visible
 * content "succeeded" once, then won attempt #1 again for the user's next
 * four requests in a row (a retry of the same plain-text question, then two
 * unrelated image/video-generation prompts) — each one surfacing the same
 * empty/garbled output, because nothing ever told the hub the route was bad.
 *
 * Two layers are pinned here:
 *   1. `hasMeaningfulStreamedOutput` (the extracted pure predicate) — direct
 *      unit tests over the exact signals the streaming loop accumulates.
 *   2. A source-wiring check (matching this file's established convention,
 *      see streaming-function-calling-chain-wiring.test.ts) that the
 *      predicate actually gates the `recordRouteExecution` call, so a
 *      future refactor cannot silently go back to unconditional `true`.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasMeaningfulStreamedOutput } from '../chat-routes';
import { readChatPathSource } from './chat-path-sources';

describe('hasMeaningfulStreamedOutput (pure predicate)', () => {
  it('is false for a stream with no content and no tool calls (the incident shape)', () => {
    expect(hasMeaningfulStreamedOutput(0, false)).toBe(false);
  });

  it('is true when any content was accumulated', () => {
    expect(hasMeaningfulStreamedOutput(1, false)).toBe(true);
    expect(hasMeaningfulStreamedOutput('Step'.length, false)).toBe(true);
  });

  it('is true when a tool call was delivered even with zero content', () => {
    // A well-formed tool-only completion legitimately has empty `content`
    // (see the client-tool-call-passthrough contract) — must not be
    // penalized as "empty" just because no prose was streamed.
    expect(hasMeaningfulStreamedOutput(0, true)).toBe(true);
  });

  it('is true when both content and tool calls are present', () => {
    expect(hasMeaningfulStreamedOutput(42, true)).toBe(true);
  });
});

describe('empty-stream hub-feedback wiring contract (chat-routes.ts)', () => {
  const routesSource = readChatPathSource();

  it('accumulates content length and tool-call presence across every streamed chunk', () => {
    expect(routesSource).toMatch(/let totalContentLength = 0;/);
    expect(routesSource).toMatch(/let sawToolCalls = false;/);
    expect(routesSource).toMatch(
      /for \(const streamedChoice of chunk\.choices \?\? \[\]\)/
    );
  });

  it('gates the post-stream recordRouteExecution call on hasMeaningfulStreamedOutput, not a hardcoded true', () => {
    expect(routesSource).toMatch(
      /const hadMeaningfulOutput = hasMeaningfulStreamedOutput\(totalContentLength, sawToolCalls\);/
    );
    // The old unconditional-success call must be gone, not just shadowed —
    // recordRouteExecution's third argument now has to be the computed
    // variable, never the literal `true`.
    expect(routesSource).not.toMatch(
      /getProviderOperabilityHub\(\)\.recordRouteExecution\(\s*candidate\.adapter\.getName\(\),\s*candidate\.model\.id,\s*true\s*\)/
    );
    expect(routesSource).toMatch(
      /getProviderOperabilityHub\(\)\.recordRouteExecution\(\s*candidate\.adapter\.getName\(\),\s*candidate\.model\.id,\s*hadMeaningfulOutput,/
    );
  });

  it('records a diagnosable failure reason instead of silently degrading', () => {
    expect(routesSource).toMatch(/empty streaming output \(no content, no tool calls\)/);
    expect(routesSource).toMatch(
      /Streaming completed with no content and no tool calls — recording as a hub failure/
    );
  });
});

describe('empty-stream failover + terminal signal (2026-10-31 incident, chat f32329b6)', () => {
  // The empty branch lives inside the fast-path candidate loop. Slice the
  // fast path from its SECOND disconnect-guard attach (first is collective —
  // same convention as fastpath-disconnect-midstream-failover-wiring.test.ts).
  const routesSource = readChatPathSource();
  const ATTACH = 'attachClientDisconnectGuard(request.raw, reply.raw)';
  let fastPathSrc = '';
  {
    let at = -1;
    for (let i = 0; i < 2; i += 1) at = routesSource.indexOf(ATTACH, at + 1);
    fastPathSrc = at === -1 ? '' : routesSource.slice(at);
  }

  it('evaluates hadMeaningfulOutput BEFORE sendSSEDone — [DONE] must not precede the guard', () => {
    const guardAt = fastPathSrc.indexOf(
      'const hadMeaningfulOutput = hasMeaningfulStreamedOutput(totalContentLength, sawToolCalls);'
    );
    expect(guardAt).toBeGreaterThan(-1);
    // FIRST sendSSEDone in the fast-path slice: today it sits at ~3613, BEFORE
    // the guard's old position — so this fails pre-change and passes only once
    // the guard is relocated above it. (An abort-path sendSSEDone also exists
    // later in the file; searching from guardAt would make this vacuous.)
    const sendDoneAt = fastPathSrc.indexOf('sink.done();');
    expect(sendDoneAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(sendDoneAt);
  });

  it('restarts to the next candidate with the midstream signal pair (reason=empty_stream)', () => {
    const emptyCommentAt = fastPathSrc.indexOf('reason=empty_stream');
    expect(emptyCommentAt).toBeGreaterThan(-1);
    // SSE comment... (source template interpolations put the prefix ~150+
    // chars before the marker — the slice must span that distance)
    const commentBlock = fastPathSrc.slice(emptyCommentAt - 200, emptyCommentAt + 40);
    expect(commentBlock).toMatch(/streaming-restart attempt=/);
    // ...plus the zero-delta AilinErrorMetadata frame...
    const metaAt = fastPathSrc.indexOf("code: 'empty_stream'", emptyCommentAt);
    expect(metaAt).toBeGreaterThan(-1);
    const metaBlock = fastPathSrc.slice(metaAt - 400, metaAt + 100);
    expect(metaBlock).toMatch(/type: 'error'/);
    expect(metaBlock).toMatch(/delta: \{ content: '' \}/);
    // ...gated on candidates remaining, advancing via continue.
    const gateAt = fastPathSrc.lastIndexOf('if (index + 1 < candidates.length) {', emptyCommentAt);
    expect(gateAt).toBeGreaterThan(-1);
    const continueIdx = fastPathSrc.indexOf('continue;', gateAt);
    expect(continueIdx).toBeGreaterThan(-1);
    expect(continueIdx).toBeLessThan(fastPathSrc.indexOf('sink.done();', gateAt));
  });

  it('terminal path: no-choices frame with top-level error code empty_stream, then [DONE]', () => {
    // ailin_chat middleware keys its error branch on `if not choices` +
    // data.get('error') — a choices-bearing sendSSEError frame is dropped.
    // The frame must be written raw (NOT via sendSSEError) for that shape.
    const frameAt = fastPathSrc.indexOf('All providers returned empty responses');
    expect(frameAt).toBeGreaterThan(-1);
    const frameBlock = fastPathSrc.slice(frameAt - 600, frameAt + 300);
    expect(frameBlock).toMatch(/object: 'chat\.completion'/);
    expect(frameBlock).toMatch(/code: 'empty_stream'/);
    expect(frameBlock).toMatch(/type: 'upstream_stream_error'/);
    expect(frameBlock).not.toMatch(/choices:/);
    // [DONE] terminates AFTER the error frame.
    const doneIdx = fastPathSrc.indexOf('sink.done();', frameAt);
    expect(doneIdx).toBeGreaterThan(-1);
    expect(doneIdx).toBeLessThan(fastPathSrc.length);
  });

  it('terminal path releases the wallet hold BEFORE ending the response (no TTL-dangling hold)', () => {
    const frameAt = fastPathSrc.indexOf('All providers returned empty responses');
    // The envelope holds the gate's hold id (holdId: walletHoldId at its
    // construction) and releases exactly that reservation.
    const releaseAt = fastPathSrc.lastIndexOf('await envelope.releaseHold();', frameAt);
    expect(releaseAt).toBeGreaterThan(-1);
    expect(fastPathSrc.slice(0, releaseAt)).toMatch(
      /new ChatExecutionEnvelope\(\{\s*path: 'single',[\s\S]*?holdId: walletHoldId,/
    );
    // Release precedes the terminal frame write and the response end.
    const writeAt = fastPathSrc.indexOf('sink.rawFrame(', releaseAt);
    const endAt = fastPathSrc.indexOf('sink.end();', releaseAt);
    expect(writeAt).toBeGreaterThan(releaseAt);
    expect(endAt).toBeGreaterThan(writeAt);
  });

  it('terminal path audits an anonymous run as failed empty_stream', () => {
    const frameAt = fastPathSrc.indexOf('All providers returned empty responses');
    const auditAt = fastPathSrc.indexOf('envelope.recordAnonymousAudit(', frameAt);
    expect(auditAt).toBeGreaterThan(-1);
    const auditBlock = fastPathSrc.slice(auditAt, auditAt + 700);
    expect(auditBlock).toMatch(/status: 'error'/);
    expect(auditBlock).toMatch(/errorCode: 'empty_stream'/);
  });

  it('disposes the guard on the new terminal exit', () => {
    const frameAt = fastPathSrc.indexOf('All providers returned empty responses');
    const endAt = fastPathSrc.indexOf('sink.end();', frameAt);
    const disposeAt = fastPathSrc.lastIndexOf('disconnectGuard.dispose()', endAt);
    expect(disposeAt).toBeGreaterThan(fastPathSrc.indexOf('All providers returned empty responses'));
  });
});
