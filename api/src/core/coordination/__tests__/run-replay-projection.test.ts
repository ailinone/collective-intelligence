// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0018 (read-side) — contract of projectRunReplayFrames.
 *
 * The replay route feeds these frames straight to the SSE body the chat's
 * trace proxy parses, so the frames must stay: observer-chunk shaped,
 * metadata-only (empty delta content), ordered, seq-contiguous, and
 * hideModels-gated on model identity.
 */
import { describe, it, expect } from 'vitest';
import { projectRunReplayFrames } from '../run-replay-projection';
import type { CollectiveRunRecord, CollectiveSignalRecord } from '../collective-run-repository';

function makeRun(overrides: Partial<CollectiveRunRecord> = {}): CollectiveRunRecord {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    organizationId: 'org-1',
    requestId: 'req-abc',
    strategy: 'war-room',
    rounds: 2,
    stopReason: 'converged',
    convergenceScore: 0.91,
    decisionFlipRate: 0.1,
    dissent: 0.05,
    totalCostUsd: 0.02,
    totalLatencyMs: 4200,
    totalTokens: 3100,
    finalDecisionType: 'consensus',
    finalConfidence: 0.88,
    metadata: {},
    config: {},
    createdAt: new Date('2026-10-27T00:00:00Z'),
    ...overrides,
  };
}

function makeSignal(overrides: Partial<CollectiveSignalRecord> = {}): CollectiveSignalRecord {
  return {
    id: 'sig-1',
    runId: '11111111-1111-1111-1111-111111111111',
    round: 1,
    agentId: 'agent-a',
    modelId: 'prov-x/m-1',
    providerId: 'prov-x',
    role: 'solver',
    decisionType: 'agree',
    decisionValue: { note: 'internal value — must never surface' },
    decisionConfidence: 0.92,
    decisionRationale: 'internal rationale — must never surface',
    sensitivities: {},
    latencyMs: 800,
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.001,
    createdAt: new Date('2026-10-27T00:01:00Z'),
    ...overrides,
  };
}

function parseFrames(frames: string[]): Array<Record<string, unknown>> {
  return frames.map((f) => {
    expect(f).toMatch(/^data: /);
    expect(f.endsWith('\n\n')).toBe(true);
    return JSON.parse(f.replace(/^data: /, '').trim()) as Record<string, unknown>;
  });
}

describe('projectRunReplayFrames', () => {
  it('emits one observer frame per signal + one summary frame, in order', () => {
    const signals = [
      makeSignal({ id: 's1', round: 1 }),
      makeSignal({ id: 's2', round: 1, modelId: 'prov-x/m-2' }),
      makeSignal({ id: 's3', round: 2 }),
    ];
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), signals, {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: true,
      })
    );
    expect(parsed).toHaveLength(4);
    const meta = (c: Record<string, unknown>) => c.ailin_metadata as Record<string, unknown>;
    expect(meta(parsed[0]).type).toBe('observer');
    expect(meta(parsed[0]).event).toBe('model_response');
    expect(meta(parsed[1]).event).toBe('model_response');
    expect(meta(parsed[2]).event).toBe('model_response');
    expect(meta(parsed[3]).event).toBe('run_completed');
  });

  it('assigns contiguous seq starting at startSeq and the run_id on every frame', () => {
    const signals = [makeSignal(), makeSignal({ id: 's2' })];
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), signals, {
        runId: 'req-abc',
        startSeq: 7,
        hideModels: true,
      })
    );
    const seqs = parsed.map((c) => (c.ailin_metadata as Record<string, unknown>).seq);
    expect(seqs).toEqual([7, 8, 9]);
    for (const c of parsed) {
      expect((c.ailin_metadata as Record<string, unknown>).run_id).toBe('req-abc');
    }
  });

  it('frames are metadata-only: delta content empty, decision value/rationale never surface', () => {
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), [makeSignal()], {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: false,
      })
    );
    const body = JSON.stringify(parsed);
    expect(body).not.toContain('internal value');
    expect(body).not.toContain('internal rationale');
    const choices = parsed[0].choices as Array<{ delta: { content: string } }>;
    expect(choices[0].delta.content).toBe('');
  });

  it('gates model_id on hideModels, like toPublicNarration', () => {
    const withModels = parseFrames(
      projectRunReplayFrames(makeRun(), [makeSignal()], {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: false,
      })
    );
    expect((withModels[0].ailin_metadata as Record<string, unknown>).model_id).toBe('prov-x/m-1');

    const hidden = parseFrames(
      projectRunReplayFrames(makeRun(), [makeSignal()], {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: true,
      })
    );
    expect(hidden[0].ailin_metadata as Record<string, unknown>).not.toHaveProperty('model_id');
  });

  it('summary frame carries strategy_used / model_count / aggregation for the proxy summary', () => {
    const signals = [
      makeSignal({ modelId: 'prov-x/m-1' }),
      makeSignal({ id: 's2', modelId: 'prov-x/m-2' }),
    ];
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), signals, {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: true,
      })
    );
    const meta = parsed[parsed.length - 1].ailin_metadata as Record<string, unknown>;
    expect(meta.strategy_used).toBe('war-room');
    expect(meta.model_count).toBe(2);
    expect(meta.aggregation).toBe('consensus');
    expect(String(meta.narration)).toContain('war-room');
  });

  it('empty signals still emits the summary frame', () => {
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), [], { runId: 'req-abc', startSeq: 1, hideModels: true })
    );
    expect(parsed).toHaveLength(1);
    expect((parsed[0].ailin_metadata as Record<string, unknown>).event).toBe('run_completed');
  });

  it('labels participants within a round and carries branch_id for DAG consumers', () => {
    const signals = [
      makeSignal({ id: 's1', round: 1, role: 'solver' }),
      makeSignal({ id: 's2', round: 1, role: 'critic' }),
    ];
    const parsed = parseFrames(
      projectRunReplayFrames(makeRun(), signals, {
        runId: 'req-abc',
        startSeq: 1,
        hideModels: true,
      })
    );
    const m0 = parsed[0].ailin_metadata as Record<string, unknown>;
    const m1 = parsed[1].ailin_metadata as Record<string, unknown>;
    expect(m0.participant_index).toBe(0);
    expect(m0.branch_id).toBe('1-0');
    expect(String(m0.narration)).toContain('(solver)');
    expect(m1.participant_index).toBe(1);
    expect(m1.branch_id).toBe('1-1');
    expect(String(m1.narration)).toContain('(critic)');
  });
});
