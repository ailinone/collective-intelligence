// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-1 (A10c deep-dive) — streaming learning-tail WIRING (source scan).
 *
 * Pure source-level assertions — no engine import (importing the engine module
 * drags a transitive CJS `undici@8` require that crashes on Node 20
 * (`webidl.util.markAsUncloneable is not a function`); see
 * stream-final-chunk-metadata.test.ts, which fails to load in the SAME local
 * environment while green in CI). This file pins the structural contract:
 *
 *   (a) executeStream fires finalizeLearningTail exactly once, in the finally,
 *       only on normal completion or terminal error, behind the feature flag
 *       (default ON);
 *   (b) the idempotency guard exists and fronts the whole tail;
 *   execute()'s non-streaming path calls the same tail unchanged.
 *
 * Functional behavior (double-run no-op, D-9 skips, synthetic result) lives in
 * streaming-learning-tail.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirnameLocal = dirname(fileURLToPath(import.meta.url));
const engineSource = readFileSync(
  join(__dirnameLocal, '..', 'orchestration-engine.ts'),
  'utf8'
);

const streamStart = engineSource.indexOf('async *executeStream(');
const streamEnd = engineSource.indexOf('private buildStreamedLearningResult(');
const streamBody = engineSource.slice(streamStart, streamEnd);

describe('(a) executeStream fires the learning tail — wiring', () => {
  it('executeStream exists in the source slice under test', () => {
    expect(streamStart).toBeGreaterThan(-1);
    expect(streamEnd).toBeGreaterThan(streamStart);
  });

  it('the tail is invoked from executeStream, exactly once, inside the finally', () => {
    // Feature flag, default ON — this is the central fix.
    expect(streamBody).toContain("process.env.CFM_LEARNING_STREAMING_UPDATES !== 'false'");
    // Exactly ONE invocation inside executeStream — no double-fire path.
    const invocations = streamBody.match(/finalizeLearningTail\(requestId,/g) ?? [];
    expect(invocations.length).toBe(1);
    // And it lives AFTER the finally keyword (deadline/abort cleanup runs
    // first; only real conclusions fire the tail).
    const finallyIdx = streamBody.indexOf('} finally {');
    const tailIdx = streamBody.indexOf('finalizeLearningTail(requestId,');
    expect(finallyIdx).toBeGreaterThan(-1);
    expect(tailIdx).toBeGreaterThan(finallyIdx);
  });

  it('fires only on normal completion or terminal error — never on consumer abort', () => {
    // The gate: an aborted consumer reaches the finally with NEITHER flag set.
    expect(streamBody).toContain(
      '(streamCompletedNormally || streamTerminalError !== undefined)'
    );
    // Normal completion is marked at the end of the try body (and on the
    // media-planner early-return branch).
    const marks = streamBody.match(/streamCompletedNormally = true;/g) ?? [];
    expect(marks.length).toBeGreaterThanOrEqual(2);
    // The terminal-error catch records and RETHROWS (client handling owns it).
    expect(streamBody).toContain('streamTerminalError = streamFatalErr;');
    expect(streamBody).toContain('throw streamFatalErr;');
  });

  it('execute() still runs the same tail (behavior unchanged there)', () => {
    // Two total call sites in the engine: __finalize (execute) + executeStream.
    const all = engineSource.match(/this\.finalizeLearningTail\(requestId,/g) ?? [];
    expect(all.length).toBe(2);
  });

  it('streamed outcomes are scored by the SAME policy-aware scorer before the tail', () => {
    expect(streamBody).toContain('scoreStreamedResultForLearning');
  });
});

describe('(b) idempotency guard fronts the whole tail', () => {
  it('finalizeLearningTail claims the runId before doing anything else', () => {
    const methodStart = engineSource.indexOf('private async finalizeLearningTail(');
    expect(methodStart).toBeGreaterThan(-1);
    // Window spans the whole extracted tail (~11 KB) up to the next method.
    const methodEnd = engineSource.indexOf('private tryClaimLearningTail(', methodStart);
    const methodBody = engineSource.slice(methodStart, methodEnd);
    const claimIdx = methodBody.indexOf('this.tryClaimLearningTail(runId)');
    expect(claimIdx).toBeGreaterThan(-1);
    // The claim runs BEFORE any learning write (applyLearningUpdates /
    // recordOutcome) inside the method body.
    const applyIdx = methodBody.indexOf('this.applyLearningUpdates(');
    const outcomeIdx = methodBody.indexOf('recordOutcome(');
    expect(applyIdx).toBeGreaterThan(claimIdx);
    expect(outcomeIdx).toBeGreaterThan(claimIdx);
  });

  it('the claim guard is exactly-once with bounded memory', () => {
    expect(engineSource).toContain('private tryClaimLearningTail(runId: string): boolean');
    expect(engineSource).toContain('learningTailFinalizedRuns.has(runId)');
    expect(engineSource).toContain('LEARNING_TAIL_GUARD_MAX_ENTRIES');
  });
});
