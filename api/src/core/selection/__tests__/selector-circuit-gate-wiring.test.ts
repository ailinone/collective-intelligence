// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring contract test for the Camada 1d circuit-breaker gate
 * (2026-10-22 production incident, run 39719550808 / diag4 smokes):
 *
 * While provider aiml was dead (HTTP 403 err_insufficient_credits; circuit
 * `aiml-api` OPEN), the dynamic selector kept nominating its models — triage
 * burned its LLM subcall on a doomed attempt, and the post-fallback dynamic
 * re-selection nominated more dead candidates before landing on a live
 * provider. Measured cost: ~0.7-2s of doomed attempt + re-selection per
 * request on the critical path (5-15x latency degradation).
 *
 * The reactive signals the selector already consulted react too slowly
 * (errorLearning = 7-day window; perf tracker = >=60% failure over 15 min
 * with >=5 samples). The fix wires the SAME zero-I/O runtime snapshot that
 * base-strategy's eligible pool has used since 2026-08-21
 * (`dead-candidate-skip`: operability hub proven-bad states + circuit
 * OPEN/HALF_OPEN snapshot) into the selector's candidate pipeline.
 *
 * Why a string-grep test (mirrors selector-rrf-wiring.test.ts): spinning up
 * the full selector requires Prisma + pg + provider registry + DI — the
 * behaviour of isDeadCandidateProvider itself is covered by
 * api/src/core/orchestration/__tests__/dead-candidate-skip.test.ts. This
 * file's job is to make sure the wiring cannot disappear unnoticed.
 *
 * Four invariants:
 *
 * 1. The selector imports isDeadCandidateProvider from dead-candidate-skip
 *    (dynamic import inside the gate, consistent with the neighbouring
 *    gates' lazy-import pattern).
 * 2. The gate is guarded by the SELECTION_CIRCUIT_GATE env kill-switch
 *    (default ON — opt-out only), same convention as
 *    SELECTION_DEAD_MODEL_GATE / SELECTION_CREDENTIAL_GATE.
 * 3. The gate obeys the POOL_FAILSAFE_MIN never-collapse semantics — a
 *    near-empty result bypasses the gate instead of emptying the pool.
 * 4. The gate filters on (provider, id) — the exact signature
 *    isDeadCandidateProvider exposes.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SELECTOR_PATH = join(__dirname, '..', 'dynamic-model-selector.ts');
const selectorSource = readFileSync(SELECTOR_PATH, 'utf8');

describe('Camada 1d circuit-breaker gate wiring contract', () => {
  it('imports isDeadCandidateProvider from dead-candidate-skip inside the gate', () => {
    expect(selectorSource).toMatch(
      /import\(\s*['"]@\/core\/orchestration\/dead-candidate-skip\.js['"]\s*\)/
    );
    expect(selectorSource).toMatch(/const \{ isDeadCandidateProvider \} = await import/);
  });

  it('is guarded by the SELECTION_CIRCUIT_GATE env kill-switch (default ON)', () => {
    expect(selectorSource).toMatch(
      /process\.env\.SELECTION_CIRCUIT_GATE !== 'false'/
    );
  });

  it('obeys the POOL_FAILSAFE_MIN never-collapse failsafe', () => {
    const gateStart = selectorSource.indexOf('SELECTION_CIRCUIT_GATE');
    const gateEnd = selectorSource.indexOf('#2 Credential gate', gateStart);
    const gateBlock = selectorSource.slice(gateStart, gateEnd);
    expect(gateBlock).toMatch(/circuitAlive\.length >= POOL_FAILSAFE_MIN/);
    expect(gateBlock).toMatch(/bypassing gate/);
  });

  it('filters candidates with the (provider, id) dead-candidate signature', () => {
    const gateStart = selectorSource.indexOf('SELECTION_CIRCUIT_GATE');
    const gateEnd = selectorSource.indexOf('#2 Credential gate', gateStart);
    const gateBlock = selectorSource.slice(gateStart, gateEnd);
    expect(gateBlock).toMatch(
      /isDeadCandidateProvider\(m\.provider, m\.id\)/
    );
  });
});
