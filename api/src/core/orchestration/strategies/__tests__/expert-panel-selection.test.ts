// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Expert Panel — participant selection contract.
 *
 * 1. `selectExperts` never emits the same model id twice: when the pool
 *    is smaller than the requested expert count (3–5), the old
 *    `i % pool` fallback duplicated models, producing duplicate
 *    consultations and colliding (round, agentId) signal identity.
 * 2. `consultExperts` carries the ORIGINAL fan-out position
 *    (`dispatchIndex`) through the success filter, so persisted
 *    `participantIndex` follows the #847 dispatch-order invariant — a
 *    failed expert must not shift later participants' indices.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import { ExpertPanelStrategy } from '../expert-panel-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

type ExpertPanelInternals = {
  selectExperts: (availableModels: Model[], domains: string[]) => Model[];
  consultExperts: (
    request: ChatRequest,
    expertModels: Model[],
    domains: string[],
    context: ReturnType<typeof makeContext>
  ) => Promise<Array<{ domain: string; execution: { modelId: string }; dispatchIndex: number }>>;
};

function internals(): ExpertPanelInternals {
  return new ExpertPanelStrategy() as unknown as ExpertPanelInternals;
}

describe('selectExperts — unique model ids under a small pool', () => {
  it('pool smaller than expertCount: returns ≤ pool experts, all distinct ids', () => {
    const pool = [
      makeModel({ id: 'a', provider: 'p1' }),
      makeModel({ id: 'b', provider: 'p2' }),
      makeModel({ id: 'c', provider: 'p3' }),
    ];
    // 5 domains → expertCount 5 > pool 3 (the old i % pool duplicated a).
    const experts = internals().selectExperts(pool, ['d1', 'd2', 'd3', 'd4', 'd5']);
    expect(experts).toHaveLength(3);
    expect(new Set(experts.map((e) => e.id)).size).toBe(3);
    expect(experts.map((e) => e.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('pool at/above expertCount: provider-diverse selection preserved', () => {
    const pool = [
      makeModel({ id: 'a', provider: 'p1' }),
      makeModel({ id: 'b', provider: 'p2' }),
      makeModel({ id: 'c', provider: 'p3' }),
      makeModel({ id: 'd', provider: 'p4' }),
      makeModel({ id: 'e', provider: 'p1' }),
    ];
    const experts = internals().selectExperts(pool, ['d1', 'd2', 'd3', 'd4', 'd5']);
    expect(experts.map((e) => e.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(new Set(experts.map((e) => e.provider)).size).toBe(4);
  });

  it('empty pool yields an empty panel (no undefined experts)', () => {
    expect(internals().selectExperts([], ['d1'])).toEqual([]);
  });
});

describe('consultExperts — dispatchIndex survives the success filter', () => {
  function consultWithMiddleFailure(): Promise<
    Array<{ domain: string; execution: { modelId: string }; dispatchIndex: number }>
  > {
    const strategy = new ExpertPanelStrategy();
    const s = strategy as unknown as Record<string, unknown>;
    s.log = silentLogger;
    s.selectPromptVariant = () => null;
    s.isReasoningEnabled = () => false;
    s.getAdapterForModel = vi.fn(async () => ({}));

    const models: Model[] = [
      makeModel({ id: 'expert-a', provider: 'p1' }),
      makeModel({ id: 'expert-b', provider: 'p2' }),
      makeModel({ id: 'expert-c', provider: 'p3' }),
    ];
    s.executeModel = vi.fn(async (_adapter: unknown, model: Model): Promise<ModelExecution> => {
      if (model.id === 'expert-b') throw new Error('provider down');
      return {
        modelId: model.id,
        modelName: model.name,
        role: 'specialist' as ModelExecution['role'],
        request: makeRequest(),
        response: makeChatResponse(`assessment from ${model.id}`, model.name),
        cost: 0.001,
        durationMs: 50,
        success: true,
      };
    });

    return (strategy as unknown as ExpertPanelInternals).consultExperts(
      makeRequest(),
      models,
      ['security', 'performance', 'maintainability'],
      makeContext(models)
    );
  }

  it('failed middle expert keeps later participants at their fan-out positions', async () => {
    const out = await consultWithMiddleFailure();
    // Success-filtered positions would compact to [0, 1]; dispatch order
    // keeps expert-c at 2.
    expect(out.map((c) => c.execution.modelId).sort()).toEqual(['expert-a', 'expert-c']);
    expect(out.map((c) => c.dispatchIndex).sort()).toEqual([0, 2]);
  });

  it('domains stay bound to their original dispatch slot', async () => {
    const out = await consultWithMiddleFailure();
    const byId = new Map(out.map((c) => [c.execution.modelId, c]));
    expect(byId.get('expert-a')?.domain).toBe('security');
    expect(byId.get('expert-c')?.domain).toBe('maintainability');
  });
});
