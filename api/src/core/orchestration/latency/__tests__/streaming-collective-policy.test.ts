// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-18: a collective may serve automatic streaming only with admitted
 * evidence, inside the first-token ratio and under a client max_cost.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatRequest } from '@/types';
import { resetEvidenceCache } from '../../strategy-evidence-gate';
import { applyStreamingCollectivePolicy, decideStreamingStrategy } from '../streaming-collective-policy';

let dir: string;
const entry = (strategy: string, taskClass: string, synthetic = false) => ({
  strategy,
  taskClass,
  pairs: 400,
  meanRewardDelta: 0.08,
  sdRewardDelta: 0.2,
  source: 'test fixture',
  measuredAt: '2026-11-28',
  synthetic,
});

function evidence(entries: unknown[]): string {
  const file = join(dir, `evidence-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify({ version: 'v1', entries }));
  return file;
}

const request = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({ model: 'auto', stream: true, messages: [{ role: 'user', content }], ...extra });
const translation = 'Traduza para o inglês: o relatório fica pronto amanhã';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'r218-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  for (const key of ['STREAMING_COLLECTIVE_POLICY', 'STRATEGY_EVIDENCE_GATE', 'STRATEGY_EVIDENCE_FILE', 'CONSENSUS_STREAM_MODE', 'STREAMING_COLLECTIVE_MAX_TTFB_RATIO']) delete process.env[key];
  resetEvidenceCache();
});

function admitCascadeFor(taskClass: string, synthetic = false): void {
  process.env.STRATEGY_EVIDENCE_GATE = 'enforce';
  process.env.STRATEGY_EVIDENCE_FILE = evidence([entry('cost-cascade', taskClass, synthetic)]);
}

describe('streaming collective policy', () => {
  it('off (default): single, nothing consulted', () => {
    admitCascadeFor('translation');
    expect(decideStreamingStrategy(request(translation, { max_cost: 1 }))).toMatchObject({ mode: 'off', strategy: 'single' });
  });

  it('enforce with admitted evidence for the class and a max_cost: the cascade replaces auto (positive control)', () => {
    process.env.STREAMING_COLLECTIVE_POLICY = 'enforce';
    admitCascadeFor('translation');
    const req = request(translation, { max_cost: 1 });
    expect(applyStreamingCollectivePolicy(req).strategy).toBe('cost-cascade');
    expect(req.strategy).toBe('cost-cascade');
  });

  it('enforce without evidence, with evidence for another class, or with synthetic evidence: single', () => {
    process.env.STREAMING_COLLECTIVE_POLICY = 'enforce';
    expect(applyStreamingCollectivePolicy(request(translation, { max_cost: 1 })).strategy).toBe('single');
    admitCascadeFor('math');
    expect(applyStreamingCollectivePolicy(request(translation, { max_cost: 1 })).strategy).toBe('single');
    resetEvidenceCache();
    admitCascadeFor('translation', true);
    const req = request(translation, { max_cost: 1 });
    expect(applyStreamingCollectivePolicy(req).strategy).toBe('single');
    expect(req.strategy).toBeUndefined();
  });

  it('without a client max_cost a collective is never chosen', () => {
    process.env.STREAMING_COLLECTIVE_POLICY = 'enforce';
    admitCascadeFor('translation');
    const decision = applyStreamingCollectivePolicy(request(translation));
    expect(decision.strategy).toBe('single');
    expect(decision.reason).toContain('cost budget');
  });

  it('consensus is eligible only when it streams, and only inside the first-token ratio', () => {
    process.env.STREAMING_COLLECTIVE_POLICY = 'enforce';
    process.env.STRATEGY_EVIDENCE_GATE = 'enforce';
    process.env.STRATEGY_EVIDENCE_FILE = evidence([entry('consensus', 'translation')]);
    expect(decideStreamingStrategy(request(translation, { max_cost: 1 })).strategy).toBe('single');
    process.env.CONSENSUS_STREAM_MODE = 'early_exit';
    expect(decideStreamingStrategy(request(translation, { max_cost: 1 })).strategy).toBe('consensus');
    process.env.STREAMING_COLLECTIVE_MAX_TTFB_RATIO = '1.2';
    expect(decideStreamingStrategy(request(translation, { max_cost: 1 })).strategy).toBe('single');
  });

  it('shadow computes the decision but never touches the request; an explicit strategy is left alone', () => {
    process.env.STREAMING_COLLECTIVE_POLICY = 'shadow';
    admitCascadeFor('translation');
    const req = request(translation, { max_cost: 1 });
    expect(applyStreamingCollectivePolicy(req)).toMatchObject({ mode: 'shadow', strategy: 'cost-cascade' });
    expect(req.strategy).toBeUndefined();
    process.env.STREAMING_COLLECTIVE_POLICY = 'enforce';
    const pinned = request(translation, { max_cost: 1, strategy: 'single' });
    applyStreamingCollectivePolicy(pinned);
    expect(pinned.strategy).toBe('single');
  });

  it('the streaming handler applies the policy before it decides the path', () => {
    const src = readFileSync(join(__dirname, '../../../../routes/chat/chat-streaming-handler.ts'), 'utf8');
    const applied = src.indexOf('applyStreamingCollectivePolicy(chatRequest);');
    expect(applied).toBeGreaterThan(-1);
    expect(applied).toBeLessThan(src.indexOf('const requestedStrategy = typeof chatRequest.strategy'));
  });
});
