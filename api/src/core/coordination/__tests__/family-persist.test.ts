// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests — wave-3 family persistence mapping (CI-CHAT-0018) and
 * PII redaction at the durable boundary (CI-CHAT-0023).
 *
 * Pure-mapping coverage only (same convention as the other repository
 * suites): the DB-side persistFamilyRun belongs to integration tests.
 */

import { describe, it, expect } from 'vitest';
import {
  buildFamilyRunCreatePayload,
  buildFamilySignalCreatePayloads,
  buildDebateSignalCreatePayloads,
  buildTriRoleSignalCreatePayloads,
  buildExpertPanelSignalCreatePayloads,
  type PersistFamilyRunInput,
  type FamilySignalInput,
  type DebateSignalInput,
  type TriRoleTurnInput,
  type ExpertPanelSignalInput,
} from '../collective-run-repository';

const PII_TEXT = 'Email alice@corp.com, token Bearer sk-abcdefghijklmnopqrstuvwxyz123456';

function makeFamilySignal(overrides: Partial<FamilySignalInput> = {}): FamilySignalInput {
  return {
    round: 1,
    agentName: 'gpt-x',
    modelId: 'gpt-x',
    providerId: 'openai',
    role: 'respondent',
    decisionType: 'opening',
    text: 'plain answer text',
    durationMs: 1200,
    costUsd: 0.0034,
    inputTokens: 100,
    outputTokens: 50,
    ...overrides,
  };
}

function makeFamilyRunInput(overrides: Partial<PersistFamilyRunInput> = {}): PersistFamilyRunInput {
  return {
    organizationId: 'org-1',
    requestId: 'req-1',
    strategy: 'blind-debate',
    rounds: 1,
    stopReason: 'completed',
    totalCostUsd: 0.01,
    totalLatencyMs: 2200.6,
    totalTokens: 333.4,
    participatingModels: [{ modelId: 'gpt-x', modelName: 'GPT X', providerId: 'openai' }],
    signals: [makeFamilySignal()],
    ...overrides,
  };
}

describe('buildFamilyRunCreatePayload', () => {
  it('maps strategy, org scoping and request linkage', () => {
    const p = buildFamilyRunCreatePayload(makeFamilyRunInput());
    expect(p.strategy).toBe('blind-debate');
    expect(p.organizationId).toBe('org-1');
    expect(p.requestId).toBe('req-1');
    expect(p.rounds).toBe(1);
    expect(p.stopReason).toBe('completed');
  });

  it('defaults convergenceScore to 1 when stopReason is completed, else 0', () => {
    expect(String(buildFamilyRunCreatePayload(makeFamilyRunInput()).convergenceScore)).toBe('1');
    const failed = buildFamilyRunCreatePayload(makeFamilyRunInput({ stopReason: 'timeout' }));
    expect(String(failed.convergenceScore)).toBe('0');
  });

  it('honors an explicit convergenceScore override', () => {
    const p = buildFamilyRunCreatePayload(makeFamilyRunInput({ convergenceScore: 0.75 }));
    expect(String(p.convergenceScore)).toBe('0.75');
  });

  it('defaults finalDecisionType to synthesis and confidence to 1.00', () => {
    const p = buildFamilyRunCreatePayload(makeFamilyRunInput());
    expect(p.finalDecisionType).toBe('synthesis');
    expect(String(p.finalConfidence)).toBe('1');
  });

  it('rounds latency and tokens to integers', () => {
    const p = buildFamilyRunCreatePayload(makeFamilyRunInput());
    expect(p.totalLatencyMs).toBe(2201);
    expect(p.totalTokens).toBe(333);
  });

  it('serializes config (default {}) and merges metadata + traceSpans', () => {
    const p = buildFamilyRunCreatePayload(makeFamilyRunInput());
    expect(p.config).toEqual({});

    const withMeta = buildFamilyRunCreatePayload(
      makeFamilyRunInput({
        config: { maxParticipants: 5 },
        metadata: { streamPath: true },
        traceSpans: [
          {
            spanId: 'span-1',
            runId: 'family-1',
            phase: 'run_init',
            startedAt: '2026-10-24T00:00:00Z',
            endedAt: '2026-10-24T00:00:01Z',
            durationMs: 1,
            status: 'ok',
            attributes: { runId: 'family-1' },
          },
        ],
      })
    );
    expect(withMeta.config).toEqual({ maxParticipants: 5 });
    expect(withMeta.metadata).toMatchObject({
      participatingModels: [{ modelId: 'gpt-x' }],
      streamPath: true,
      collectiveTraceSpans: [{ spanId: 'span-1' }],
    });
  });
});

describe('buildFamilySignalCreatePayloads', () => {
  it('maps the normalized fields and the agentId convention', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({ role: 'adjudicator', decisionType: 'synthesis' }),
    ]);
    expect(s.agentId).toBe('adjudicator-gpt-x-round-1');
    expect(s.round).toBe(1);
    expect(s.modelId).toBe('gpt-x');
    expect(s.providerId).toBe('openai');
    expect(s.role).toBe('adjudicator');
    expect(s.decisionType).toBe('synthesis');
    expect(s.decisionRationale).toBeNull();
    expect(s.sensitivities).toEqual([]);
  });

  it('redacts PII in text and rationale (0023 parity at the durable boundary)', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({
        text: PII_TEXT,
        decisionRationale: `reach me at bob@corp.com — ${PII_TEXT}`,
      }),
    ]);
    const value = s.decisionValue as { text: string };
    expect(value.text).not.toContain('alice@corp.com');
    expect(value.text).toContain('[REDACTED_EMAIL]');
    expect(value.text).toContain('[REDACTED_TOKEN]');
    expect(s.decisionRationale).not.toContain('bob@corp.com');
  });

  it('family path: malformed passthrough entries are dropped; valid ones survive', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({
        parents: [
          { round: 1, agentId: 'ok-ref' },
          { round: 'one' },
          { agentId: 'agent-x' },
          { round: Number.NaN, agentId: 'agent-y' },
          { round: 1, agentId: '' },
        ] as unknown as FamilySignalInput['parents'],
      }),
    ]);
    expect(s.parents).toEqual([{ round: 1, agentId: 'ok-ref' }]);
  });

  it('family path: all-malformed parents become null (no basis, no derivation to fall back on)', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({
        parents: [{ round: 'bogus' }, 42, null] as unknown as FamilySignalInput['parents'],
      }),
    ]);
    expect(s.parents).toBeUndefined();
  });

  it('family path: explicit empty parents stays an explicit root (not null)', () => {
    const [s] = buildFamilySignalCreatePayloads([makeFamilySignal({ parents: [] })]);
    expect(s.parents).toEqual([]);
  });

  it('family path: non-array truthy parents become null', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({ parents: 'bogus' as unknown as FamilySignalInput['parents'] }),
    ]);
    expect(s.parents).toBeUndefined();
  });

  it('preserves participantIndex and explicit parents; parents null when absent', () => {
    const [a] = buildFamilySignalCreatePayloads([makeFamilySignal({ participantIndex: 2 })]);
    expect(a.participantIndex).toBe(2);
    expect(a.parents).toBeUndefined();

    const [b] = buildFamilySignalCreatePayloads([
      makeFamilySignal({ parents: [{ round: 1, agentId: 'secondary-a-round-2' }] }),
    ]);
    expect(b.parents).toEqual([{ round: 1, agentId: 'secondary-a-round-2' }]);
  });

  it('defaults confidence to 1.00 and nullable metrics to null when absent', () => {
    const [s] = buildFamilySignalCreatePayloads([
      makeFamilySignal({
        decisionConfidence: 0.4,
        durationMs: undefined,
        inputTokens: undefined,
        outputTokens: undefined,
        costUsd: undefined,
      }),
    ]);
    expect(String(s.decisionConfidence)).toBe('0.4');
    expect(s.latencyMs).toBeNull();
    expect(s.inputTokens).toBeNull();
    expect(s.outputTokens).toBeNull();
    expect(String(s.costUsd)).toBe('0');
  });
});

describe('CI-CHAT-0023 — legacy builders redact decision_value free text', () => {
  it('debate: redacts text and decisionReason', () => {
    const signal: DebateSignalInput = {
      round: 1,
      agentName: 'm1',
      modelId: 'm1',
      providerId: 'p1',
      role: 'debater',
      decisionType: 'opening',
      text: PII_TEXT,
      durationMs: 10,
      cost: 0,
      inputTokens: 0,
      outputTokens: 0,
      decisionReason: `because of ${PII_TEXT}`,
    };
    const [s] = buildDebateSignalCreatePayloads([signal]);
    const value = s.decisionValue as { text: string; decisionReason: string };
    expect(value.text).not.toContain('alice@corp.com');
    expect(value.text).toContain('[REDACTED_EMAIL]');
    expect(value.decisionReason).not.toContain('alice@corp.com');
  });

  it('tri-role: redacts responseText, verdict feedback and rationale', () => {
    const turn: TriRoleTurnInput = {
      turn: 2,
      role: 'auditor',
      modelId: 'm1',
      providerId: 'p1',
      responseText: PII_TEXT,
      cost: 0,
      durationMs: 10,
      inputTokens: 0,
      outputTokens: 0,
      verdict: { status: 'revise', feedback: `fix ${PII_TEXT}`, inferred: false },
    };
    const [s] = buildTriRoleSignalCreatePayloads([turn]);
    const value = s.decisionValue as {
      responseText: string;
      verdict: { feedback: string };
    };
    expect(value.responseText).not.toContain('alice@corp.com');
    expect(value.verdict.feedback).not.toContain('alice@corp.com');
    expect(s.decisionRationale).not.toContain('alice@corp.com');
  });

  it('expert-panel: redacts text and decisionReason', () => {
    const signal: ExpertPanelSignalInput = {
      round: 1,
      agentName: 'e1',
      modelId: 'm1',
      providerId: 'p1',
      role: 'expert',
      decisionType: 'expert-opinion',
      text: PII_TEXT,
      durationMs: 10,
      cost: 0,
      inputTokens: 0,
      outputTokens: 0,
      decisionReason: `opinion based on ${PII_TEXT}`,
    };
    const [s] = buildExpertPanelSignalCreatePayloads([signal]);
    const value = s.decisionValue as { text: string; decisionReason: string };
    expect(value.text).not.toContain('alice@corp.com');
    expect(value.decisionReason).not.toContain('alice@corp.com');
  });
});
