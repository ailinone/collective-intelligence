// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `confidenceKind` on the ensemble coordinator wire.
 *
 * The teacher proxy (COORD_SERVING_MODE=TEACHER_PROXY) returns a number that is
 * either the teacher LLM's self-report or a fixed default, never a calibrated
 * probability. The field says which, and is additive: a producer older than it
 * omits the key, and a consumer older than it ignores the key.
 */

import promClient from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callEnsembleCoordinator,
  liftEnsembleDecisionToAuditShape,
} from '../ensemble-coordinator-client';
import {
  liftToSnapshot,
  runEnsembleInShadow,
  type ShadowEnsembleSnapshot,
} from '../ensemble-coordinator-shadow';
import { recordShadowMetrics } from '../ensemble-shadow-metrics';
import {
  isAggregatedEnsembleDecision,
  isEnsembleConfidenceKind,
  resolveEnsembleConfidenceKind,
  type AggregatedEnsembleDecision,
  type EnsembleClientConfig,
  type EnsembleDecisionRequest,
} from '../ensemble-coordinator-types';

// Capture the shadow runner's info log; every other logger call is a no-op.
const logInfo = vi.hoisted(() => vi.fn());
vi.mock('@/utils/logger', () => {
  const stub: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'info' ? logInfo : prop === 'child' ? () => stub : () => undefined,
    }
  );
  return { logger: stub };
});

const REQUEST: EnsembleDecisionRequest = {
  strategy: 'debate',
  decisionType: 'moderator-selection',
  context: { requestId: 'rq' },
};

const CONFIG: EnsembleClientConfig = {
  enabled: true,
  endpoint: 'http://coord-serving/v1/ensemble/decide',
  timeoutMs: 1000,
  shadowMode: true,
  fallbackOnError: true,
};

/**
 * Decision exactly as the teacher proxy serializes it (camelCase wire shape of
 * `AggregatedEnsembleDecisionOut` in coord_serving.py), without the new field:
 * what a producer built before `confidenceKind` sends.
 */
function legacyWireDecision(): AggregatedEnsembleDecision {
  return {
    role: 'moderator',
    reason: 'task-type-match',
    scheduler: 'teacher-triage-proxy',
    confidence: 0.85,
    aggregationMethod: 'teacher_proxy_passthrough',
    tierResults: [
      {
        tier: 1,
        votes: [
          {
            modelId: 'teacher-triage-v1',
            scheduler: 'teacher-triage-proxy',
            tier: 1,
            role: 'moderator',
            reason: 'task-type-match',
            confidence: 0.85,
            rationale: 'teacher-proxy:debate:moderator-selection',
            features: {},
          },
        ],
        failedModels: [],
        majorityRole: 'moderator',
        dissentCount: 0,
        averageConfidence: 0.85,
      },
    ],
    voteDistribution: { moderator: 1 },
    totalVotes: 1,
    dissentCount: 0,
    tiersActivated: [1],
    finalTier: 1,
    shortCircuited: true,
  };
}

function wireResponse(decision: object): Response {
  return new Response(
    JSON.stringify({
      decision,
      latencyBreakdown: { totalMs: 3, tierLatencies: [{ tier: 1, ms: 3 }] },
      requestId: 'rq',
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

async function readCounterValue(name: string, labels: Record<string, string>): Promise<number> {
  const all = await promClient.register.getMetricsAsJSON();
  const found = all.find((m) => m.name === name);
  if (!found) return 0;
  const values =
    (found as { values?: Array<{ labels: Record<string, string>; value: number }> }).values ?? [];
  return values
    .filter((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
    .reduce((acc, v) => acc + v.value, 0);
}

const KIND_METRIC = 'coord_ensemble_shadow_confidence_kind_total';

beforeEach(() => {
  vi.restoreAllMocks();
  logInfo.mockClear();
  promClient.register.resetMetrics();
});

afterEach(() => {
  promClient.register.resetMetrics();
});

describe('confidence kind vocabulary', () => {
  it('is the triage vocabulary plus unknown, nothing else', () => {
    const accepted = [
      'self_reported_llm',
      'heuristic',
      'vote_share',
      'calibrated',
      'unknown',
      'untyped',
      'teacher_proxy',
      'fixed_prior',
    ].filter(isEnsembleConfidenceKind);

    expect(accepted).toEqual([
      'self_reported_llm',
      'heuristic',
      'vote_share',
      'calibrated',
      'unknown',
    ]);
  });

  it.each(['self_reported_llm', 'heuristic', 'vote_share', 'calibrated', 'unknown'])(
    'resolves %s to itself',
    (kind) => {
      expect(resolveEnsembleConfidenceKind(kind)).toBe(kind);
    }
  );

  it.each([
    undefined,
    null,
    0.85,
    true,
    {},
    ['heuristic'],
    '',
    'Heuristic',
    'quantum',
    '__proto__',
    'constructor',
    'toString',
  ])('resolves %j to unknown', (value) => {
    expect(resolveEnsembleConfidenceKind(value)).toBe('unknown');
  });
});

describe('payload from a producer without the field (old producer, new consumer)', () => {
  it('still passes the response type guard', () => {
    expect(isAggregatedEnsembleDecision(legacyWireDecision())).toBe(true);
  });

  it('is accepted by the client and read as unknown, with the number untouched', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(legacyWireDecision()));

    const result = await callEnsembleCoordinator(REQUEST, CONFIG);

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') return;
    expect(result.decision.confidence).toBe(0.85);
    expect(resolveEnsembleConfidenceKind(result.decision.confidenceKind)).toBe('unknown');

    const snapshot = liftToSnapshot(result, undefined);
    expect(snapshot.confidence).toBe(0.85);
    expect(snapshot.confidenceKind).toBe('unknown');
    expect(liftEnsembleDecisionToAuditShape(result.decision).confidenceKind).toBe('unknown');
  });

  it('is persisted as unknown by the shadow runner hook', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(legacyWireDecision()));
    const hook = vi.fn<(s: ShadowEnsembleSnapshot) => void>();

    await runEnsembleInShadow(REQUEST, { config: CONFIG, onShadowResult: hook });

    expect(hook).toHaveBeenCalledOnce();
    expect(hook.mock.calls[0][0].confidenceKind).toBe('unknown');
  });
});

describe('payload from a producer with the field (new producer)', () => {
  it.each(['self_reported_llm', 'heuristic'] as const)(
    'carries %s through client, snapshot and the JSONB shape',
    async (kind) => {
      const wire = { ...legacyWireDecision(), confidenceKind: kind };
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(wire));

      const result = await callEnsembleCoordinator(REQUEST, CONFIG);

      expect(result.kind).toBe('success');
      if (result.kind !== 'success') return;
      expect(result.decision.confidenceKind).toBe(kind);
      expect(result.decision.confidence).toBe(0.85);

      const snapshot = liftToSnapshot(result, undefined);
      expect(snapshot.confidenceKind).toBe(kind);
      // What collective_signals.decision_value.shadowEnsemble stores.
      const persisted: unknown = JSON.parse(JSON.stringify(snapshot));
      expect(persisted).toMatchObject({ confidence: 0.85, confidenceKind: kind });
      expect(liftEnsembleDecisionToAuditShape(result.decision).confidenceKind).toBe(kind);
    }
  );

  it('reads a kind this build does not know as unknown instead of failing the call', async () => {
    const wire = { ...legacyWireDecision(), confidenceKind: 'conformal_v2' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(wire));

    const result = await callEnsembleCoordinator(REQUEST, CONFIG);

    expect(result.kind).toBe('success');
    if (result.kind !== 'success') return;
    expect(liftToSnapshot(result, undefined).confidenceKind).toBe('unknown');
  });

  it('puts the kind on the shadow decision log line', async () => {
    const wire = { ...legacyWireDecision(), confidenceKind: 'heuristic' };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(wire));

    await runEnsembleInShadow(REQUEST, { config: CONFIG });

    const line = logInfo.mock.calls.find(
      ([, message]) => message === 'Ensemble shadow decision recorded'
    );
    expect(line?.[0]).toMatchObject({
      shadowDecision: { confidence: 0.85, confidenceKind: 'heuristic' },
    });
  });

  it('logs unknown for a producer without the field', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(wireResponse(legacyWireDecision()));

    await runEnsembleInShadow(REQUEST, { config: CONFIG });

    const line = logInfo.mock.calls.find(
      ([, message]) => message === 'Ensemble shadow decision recorded'
    );
    expect(line?.[0]).toMatchObject({ shadowDecision: { confidenceKind: 'unknown' } });
  });

  it('does not change what the divergence report compares', () => {
    const heuristic = {
      role: 'moderator',
      scheduler: 'fixed-state-machine',
      reason: 'heuristic-default',
    };
    const typed = liftToSnapshot(
      {
        kind: 'success',
        decision: { ...legacyWireDecision(), confidenceKind: 'heuristic' },
        latencyMs: 1,
      },
      heuristic
    );
    const untyped = liftToSnapshot(
      { kind: 'success', decision: legacyWireDecision(), latencyMs: 1 },
      heuristic
    );

    expect(typed.divergence).toEqual(untyped.divergence);
    expect(typed.role).toBe(untyped.role);
    expect(typed.confidence).toBe(untyped.confidence);
  });
});

describe(KIND_METRIC, () => {
  // `confidenceKind` is a plain string here so a test can feed a value the
  // closed vocabulary does not contain, as a newer producer would.
  const success = (confidenceKind?: string): ShadowEnsembleSnapshot => ({
    kind: 'success',
    role: 'moderator',
    confidence: 0.85,
    divergence: null,
    latencyMs: 5,
    ...(confidenceKind === undefined
      ? {}
      : { confidenceKind: confidenceKind as ShadowEnsembleSnapshot['confidenceKind'] }),
  });

  it('counts successful calls by kind', async () => {
    recordShadowMetrics('debate', 'moderator-selection', success('heuristic'));
    recordShadowMetrics('debate', 'moderator-selection', success('heuristic'));
    recordShadowMetrics('debate', 'moderator-selection', success('self_reported_llm'));

    const labels = { strategy: 'debate', decisionType: 'moderator-selection' };
    expect(await readCounterValue(KIND_METRIC, { ...labels, confidenceKind: 'heuristic' })).toBe(2);
    expect(
      await readCounterValue(KIND_METRIC, { ...labels, confidenceKind: 'self_reported_llm' })
    ).toBe(1);
  });

  it('counts a snapshot without the field as unknown', async () => {
    recordShadowMetrics('debate', 'moderator-selection', success());

    expect(await readCounterValue(KIND_METRIC, { confidenceKind: 'unknown' })).toBe(1);
  });

  it('cannot grow its label set past the closed vocabulary', async () => {
    recordShadowMetrics('debate', 'moderator-selection', success('conformal_v2'));
    recordShadowMetrics('debate', 'moderator-selection', success('another-new-kind'));

    expect(await readCounterValue(KIND_METRIC, { confidenceKind: 'unknown' })).toBe(2);
    const all = await promClient.register.getMetricsAsJSON();
    const found = all.find((m) => m.name === KIND_METRIC);
    const series = (found as { values?: Array<{ labels: object }> } | undefined)?.values ?? [];
    expect(series).toHaveLength(1);
  });

  it('does not count timeout, error or disabled snapshots', async () => {
    recordShadowMetrics('debate', 'moderator-selection', {
      kind: 'timeout',
      divergence: null,
      latencyMs: 5000,
    });
    recordShadowMetrics('debate', 'moderator-selection', {
      kind: 'error',
      divergence: null,
      latencyMs: 1,
      errorMessage: 'refused',
    });
    recordShadowMetrics('debate', 'moderator-selection', {
      kind: 'disabled',
      divergence: null,
      latencyMs: 0,
    });

    expect(await readCounterValue(KIND_METRIC, {})).toBe(0);
  });
});
