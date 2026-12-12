// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Experiment Integrity Gate — Tests
 *
 * Covers two production bugs found via DB forensics on completed C3
 * experiments (see PR description):
 *
 *  1. `applyPolicyGate` — experiment-integrity-guard's own contract says
 *     the caller must decide success=false when a trajectory violates its
 *     arm's policy (e.g. fallback depth exceeded). That was previously
 *     never implemented: a policy-invalid row was persisted as
 *     success=true with the violation only logged. Reproduced in
 *     production by `collective/dynamic` rows whose fallback chain
 *     resolved to video-generation model IDs (kling, sora, veo) — 195+
 *     rows with success=true, quality_score≈0, and
 *     policyValidation.valid=false all silently counted into aggregate
 *     quality stats.
 *
 *  2. `buildCanarySkipKey` — the canary-skip path built its skip-reason
 *     key by concatenating `canary_skip:${errorClass}:` (single colon)
 *     directly with an armId that uses deriveArmId()'s `mode::strategy`
 *     double-colon scheme, producing keys like
 *     "canary_skip:timeout:collective::collaborative" that read as having
 *     an empty segment. Every other skip-reason producer in this file
 *     uses getModeKey()'s single-colon scheme.
 */

import { describe, it, expect } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import {
  applyPolicyGate,
  buildAttemptRecordsFromSubcalls,
  buildCanarySkipKey,
  getModeKey,
  mapOrchestrationRoleToPolicyRole,
} from '../experiment-runner';
import type { ExperimentExecutionResult, ModeConfig } from '../experiment-types';

describe('applyPolicyGate', () => {
  it('passes through the original success/failureMode when there is no policy violation', () => {
    const result = applyPolicyGate(true, undefined, false);
    expect(result).toEqual({ success: true, failureMode: null });
  });

  it('passes through an existing failureMode when there is no policy violation', () => {
    const result = applyPolicyGate(false, 'timeout', false);
    expect(result).toEqual({ success: false, failureMode: 'timeout' });
  });

  it('forces success=false and failureMode=policy-violation when a violation is detected, even if the orchestrator reported success=true', () => {
    // This is the exact shape of the production bug: the orchestrator's own
    // result said success=true (it got an HTTP 200 and a response), but the
    // integrity guard found the trajectory violated its arm's policy
    // (e.g. fallback_depth_exceeded from a video-model leak).
    const result = applyPolicyGate(true, undefined, true);
    expect(result).toEqual({ success: false, failureMode: 'policy-violation' });
  });

  it('policy-violation failureMode overrides any failureMode the orchestrator itself set', () => {
    const result = applyPolicyGate(false, 'api-error', true);
    expect(result.success).toBe(false);
    expect(result.failureMode).toBe('policy-violation');
  });
});

describe('policy gating is fidelity-gated in persistExecution (real-attempt gate)', () => {
  // Historical context: the ExecutionRecord persistExecution once fed the
  // integrity guard was synthetic (providerId:'unknown' + index-based
  // roles), which made the guard fire false positives
  // (degraded_answer_mode on every single-model row; index-labelled experts
  // as "fallbacks") and, once applyPolicyGate was wired in, VOID every
  // execution (an entire 6396-arm HumanEval run was lost this way). Gating
  // is now enabled ONLY when attempts are built from real subcalls carrying
  // the runtime provider (buildAttemptRecordsFromSubcalls → highFidelity);
  // the synthetic fallback path stays observability-only. These pins hold
  // that shape: the gate assignment must exist exactly once, guarded by the
  // fidelity check, and the synthetic path must never set it true.
  it('gates success ONLY on the high-fidelity (real-provider) attempt path', async () => {
    const src = await fs.readFile(path.resolve(__dirname, '../experiment-runner.ts'), 'utf8');
    const gateAssignments = src.match(/policyViolationDetected = !integrity\.valid;/g) ?? [];
    expect(gateAssignments).toHaveLength(1);

    const fidelityGuardIdx = src.indexOf('if (built.highFidelity)');
    const gateIdx = src.indexOf('policyViolationDetected = !integrity.valid;');
    expect(fidelityGuardIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeGreaterThan(fidelityGuardIdx);

    // The synthetic fallback record construction is retained (never gates):
    expect(src).toContain("providerId: 'unknown'");
    expect(src).not.toMatch(/policyViolationDetected\s*=\s*true/);
  });
});

describe('buildAttemptRecordsFromSubcalls', () => {
  const base = {
    experimentId: 'exp',
    taskIndex: 0,
    repetition: 1,
    executionMode: 'single-model' as const,
    strategy: 'single',
    model: 'm',
    taskType: 'reasoning',
    complexity: 'high',
    domain: 'tech',
    prompt: 'p',
    qualityScore: 0.8,
    costUsd: 0.01,
    latencyMs: 1000,
    totalTokens: 500,
    success: true,
    modelsUsed: ['m'],
    judgeScore: 0.8,
    judgeRubric: 'r',
    faithfulnessScore: null,
    instructionFollowingScore: null,
    failureMode: null,
    phase: 'frozen' as const,
    responseSummary: 'm',
    ablationDisabled: [],
    ablationCondition: null,
    scoringPolicy: 'benchmark',
    judgeUsed: true,
    heuristicScoreRaw: null,
  };

  function resultWith(
    subcalls: ExperimentExecutionResult['subcalls']
  ): ExperimentExecutionResult {
    return { ...base, subcalls };
  }

  it('builds HIGH-FIDELITY records when every subcall carries a real runtime provider', () => {
    const built = buildAttemptRecordsFromSubcalls(
      resultWith([
        {
          model_id: 'qwen/qwen3.6-plus',
          model_name: 'qwen3.6-plus',
          provider: 'abacus',
          role: 'primary',
          cost_usd: 0.01,
          latency_ms: 800,
          success: true,
          error: null,
          tokens: null,
        },
      ])
    );
    expect(built.highFidelity).toBe(true);
    expect(built.attempts).toHaveLength(1);
    expect(built.attempts[0]).toMatchObject({
      providerId: 'abacus',
      roleInStrategy: 'primary',
      status: 'succeeded',
      selectionReason: 'semantic_top_ranked',
    });
  });

  it('is NOT high-fidelity when any subcall lacks a real provider (null/absent/unknown)', () => {
    for (const provider of [null, undefined, '', 'unknown']) {
      const built = buildAttemptRecordsFromSubcalls(
        resultWith([
          {
            model_id: 'm',
            model_name: 'm',
            provider: provider as string | null | undefined,
            role: 'primary',
            cost_usd: 0,
            latency_ms: 100,
            success: true,
            error: null,
            tokens: null,
          },
        ])
      );
      expect(built.highFidelity).toBe(false);
    }
  });

  it('is NOT high-fidelity for executions without subcalls (single-model fallback path)', () => {
    const built = buildAttemptRecordsFromSubcalls(resultWith(undefined));
    expect(built.attempts).toHaveLength(0);
    expect(built.highFidelity).toBe(false);
  });

  it('maps failed subcalls to status failed and fallback roles to fallback_after_error', () => {
    const built = buildAttemptRecordsFromSubcalls(
      resultWith([
        {
          model_id: 'm1',
          model_name: 'm1',
          provider: 'vivgrid',
          role: 'secondary',
          cost_usd: 0,
          latency_ms: 120,
          success: false,
          error: 'auth_failed',
          tokens: null,
        },
      ])
    );
    expect(built.highFidelity).toBe(true);
    expect(built.attempts[0]).toMatchObject({
      roleInStrategy: 'fallback',
      status: 'failed',
      selectionReason: 'fallback_after_error',
    });
  });
});

describe('mapOrchestrationRoleToPolicyRole', () => {
  it('maps known orchestration roles to their policy taxonomy', () => {
    expect(mapOrchestrationRoleToPolicyRole('primary')).toBe('primary');
    expect(mapOrchestrationRoleToPolicyRole('secondary')).toBe('fallback');
    expect(mapOrchestrationRoleToPolicyRole('validator')).toBe('judge');
    expect(mapOrchestrationRoleToPolicyRole('quality-checker')).toBe('judge');
    expect(mapOrchestrationRoleToPolicyRole('arbitrator')).toBe('judge');
    expect(mapOrchestrationRoleToPolicyRole('reviewer')).toBe('critic');
    expect(mapOrchestrationRoleToPolicyRole('coordinator')).toBe('aggregator');
    expect(mapOrchestrationRoleToPolicyRole('synthesizer')).toBe('aggregator');
  });

  it('maps unknown/ad-hoc triage roles to a strategy role, NEVER to fallback', () => {
    // A wrong 'fallback' label manufactures false fallback_depth_exceeded
    // violations (the false-positive class that voided a 6396-arm HumanEval
    // run); unknown roles must land on an inert strategy role instead.
    for (const role of ['voter', 'security_auditor', 'ux_expert', '', 'something-new']) {
      expect(mapOrchestrationRoleToPolicyRole(role)).not.toBe('fallback');
      expect(mapOrchestrationRoleToPolicyRole(role)).toBe('expert');
    }
  });
});

describe('getModeKey', () => {
  it('uses a single colon for collective mode', () => {
    const mode: ModeConfig = {
      mode: 'collective',
      strategy: 'collaborative',
      displayName: 'x',
    } as ModeConfig;
    expect(getModeKey(mode)).toBe('collective:collaborative');
  });

  it('uses a single colon for single-model mode', () => {
    const mode: ModeConfig = {
      mode: 'single-model',
      modelId: 'groq/compound',
      displayName: 'x',
    } as ModeConfig;
    expect(getModeKey(mode)).toBe('single-model:groq/compound');
  });
});

describe('buildCanarySkipKey', () => {
  it('uses getModeKey single-colon scheme instead of the armId double-colon scheme', () => {
    const mode: ModeConfig = {
      mode: 'collective',
      strategy: 'collaborative',
      displayName: 'x',
    } as ModeConfig;
    // deriveArmId() would produce 'collective::collaborative' for this mode
    // (double colon by design — see policy-arm-resolver.ts). Simulating
    // that here without importing the real resolver, since the point of
    // this test is the key-building logic, not arm resolution itself.
    const armIdToMode = new Map([['collective::collaborative', mode]]);

    const key = buildCanarySkipKey('timeout', 'collective::collaborative', armIdToMode);

    // Regression guard: this must NOT be
    // "canary_skip:timeout:collective::collaborative" (the double-colon bug).
    expect(key).toBe('canary_skip:timeout:collective:collaborative');
    expect(key).not.toContain('::');
  });

  it('falls back to the raw armId when no matching mode is found', () => {
    const key = buildCanarySkipKey('timeout', 'some-unresolved-arm', new Map());
    expect(key).toBe('canary_skip:timeout:some-unresolved-arm');
  });

  it('produces a key consistent with arm_budget_exceeded style keys for the same mode', () => {
    const mode: ModeConfig = {
      mode: 'single-model',
      modelId: 'xai/grok-4-1-fast-reasoning',
      displayName: 'x',
    } as ModeConfig;
    const armIdToMode = new Map([['single-model::xai/grok-4-1-fast-reasoning', mode]]);

    const canaryKey = buildCanarySkipKey(
      'timeout',
      'single-model::xai/grok-4-1-fast-reasoning',
      armIdToMode
    );
    const budgetExceededStyleKey = `arm_budget_exceeded:${getModeKey(mode)}`;

    // Both should share the same "single-model:<modelId>" suffix scheme.
    expect(canaryKey).toBe('canary_skip:timeout:single-model:xai/grok-4-1-fast-reasoning');
    expect(budgetExceededStyleKey).toBe(
      'arm_budget_exceeded:single-model:xai/grok-4-1-fast-reasoning'
    );
  });
});
