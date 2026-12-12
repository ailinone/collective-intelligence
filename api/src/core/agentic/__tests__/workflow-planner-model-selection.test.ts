// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0010 (planner 503) — model selection in `createWorkflowFromTask`.
 *
 * The planning-model pick hard-failed with 'No suitable model for workflow
 * planning' whenever no catalog model had `performance.quality >= 0.85`.
 * The catalog's default-quality regime (zod default 0.8 + small bumps) pins
 * every entry into the 0.80–0.825 band — 66,060/66,060 rows in the real test
 * catalog, max 0.825 — so the 503 was STRUCTURAL: `/v1/workflows/create`
 * could never plan a workflow in any environment.
 *
 * Desired behavior: the 0.85 bar stays preferred, but when empty the planner
 * degrades to the best-quality models in the catalog (deterministic
 * tie-break), walks the pool until `findModel` resolves an operational
 * adapter, and only fails when the catalog is truly empty.
 *
 * Hermetic: only the provider registry (dynamic import inside the method) is
 * mocked; the engine module itself is real.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

// The engine's import chain (base-strategy → observer-service → config →
// redis-client) validates env at module load; the unit vitest config has no
// env setup. Load-only defaults, same values as tests/test-env.ts.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';
  process.env.JWT_SECRET ??= 'unit-test-jwt-secret-default-only';
  process.env.NODE_ENV ??= 'test';
});

const { getAllModelsMock, findModelMock, chatCompletionMock } = vi.hoisted(() => ({
  getAllModelsMock: vi.fn(),
  findModelMock: vi.fn(),
  chatCompletionMock: vi.fn(),
}));

vi.mock('@/providers/provider-registry.js', () => ({
  getProviderRegistry: () => ({
    getAllModels: getAllModelsMock,
    findModel: findModelMock,
  }),
}));

vi.mock('@/database/client', () => ({ prisma: {} }));

// base-strategy imports observer-service, which validates env at module load.
// The planner tests don't touch the observer — stub buildObserverChunk with a
// minimal valid ChatResponse and keep the other exports the engine chain needs.
vi.mock('@/core/orchestration/observer/observer-service', () => ({
  buildObserverChunk: () => ({
    id: 'obs-chunk',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test',
    choices: [{ index: 0, delta: {}, finish_reason: null }],
  }),
  createNoOpObserverFeed: () => ({}),
  invalidateObserverBackend: () => {},
  __resetObserverBackendCacheForTests: () => {},
}));

vi.mock('@/core/tools/tool-registry', () => ({
  toolRegistry: { register: vi.fn(), get: vi.fn(), list: vi.fn(() => []) },
  CHAT_AUTO_EXECUTE_BLOCKED_TOOLS: new Set<string>(),
  isAutoRecommendable: vi.fn(() => false),
}));

import { AgenticWorkflowEngine } from '../agentic-workflow-engine';
import type { Model } from '@/types';

const PLAN_JSON = JSON.stringify({ name: 'Planned Workflow', steps: [] });

function model(id: string, quality: number): Model {
  return {
    id,
    name: id,
    displayName: id,
    provider: 'test-provider',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    capabilities: [],
    pricing: { inputCostPer1M: 0, outputCostPer1M: 0, currency: 'USD' },
    performance: { latencyMs: 100, throughput: 10, quality, reliability: 0.99 },
  } as unknown as Model;
}

function makeAdapter() {
  return { chatCompletion: chatCompletionMock };
}

const CTX = {
  organizationId: 'org-1',
  requestId: 'req-1',
  models: [],
  taskType: 'general',
  contextSize: 0,
} as Parameters<AgenticWorkflowEngine['createWorkflowFromTask']>[0]['context'];

describe('createWorkflowFromTask — planning model selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chatCompletionMock.mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: PLAN_JSON } }],
    });
  });

  it('degrades to best catalog quality when NO model reaches the 0.85 bar (structural 503 case)', async () => {
    // Real catalog shape: everything pinned in the 0.80–0.825 band.
    getAllModelsMock.mockResolvedValue([
      model('b-0.825', 0.825),
      model('a-0.8', 0.8),
      model('c-0.8-dup', 0.8),
    ]);
    findModelMock.mockImplementation(async (id: string) =>
      id === 'b-0.825' ? { model: model('b-0.825', 0.825), adapter: makeAdapter() } : null
    );

    const engine = new AgenticWorkflowEngine();
    const workflow = await engine.createWorkflowFromTask({
      task: 'plan a refactor',
      context: CTX,
    });

    expect(workflow.name).toBe('Planned Workflow');
    expect(findModelMock).toHaveBeenCalledWith('b-0.825'); // highest quality wins
  });

  it('respects the 0.85 bar when a qualifying model exists', async () => {
    getAllModelsMock.mockResolvedValue([
      model('b-0.825', 0.825),
      model('star-0.9', 0.9),
    ]);
    findModelMock.mockImplementation(async (id: string) => ({
      model: model(id, 0.9),
      adapter: makeAdapter(),
    }));

    const engine = new AgenticWorkflowEngine();
    await engine.createWorkflowFromTask({ task: 'x', context: CTX });

    expect(findModelMock).toHaveBeenCalledWith('star-0.9');
  });

  it('walks the pool when the top pick has no operational adapter', async () => {
    getAllModelsMock.mockResolvedValue([
      model('top-0.825', 0.825),
      model('mid-0.81', 0.81),
      model('low-0.8', 0.8),
    ]);
    findModelMock.mockImplementation(async (id: string) =>
      id === 'mid-0.81' ? { model: model('mid-0.81', 0.81), adapter: makeAdapter() } : null
    );

    const engine = new AgenticWorkflowEngine();
    const workflow = await engine.createWorkflowFromTask({ task: 'x', context: CTX });

    expect(workflow.name).toBe('Planned Workflow');
    expect(findModelMock).toHaveBeenCalledWith('top-0.825'); // tried first…
    expect(findModelMock).toHaveBeenCalledWith('mid-0.81'); // …then resolved here
    expect(findModelMock).not.toHaveBeenCalledWith('low-0.8'); // stopped at first hit
  });

  it('fails honestly when every candidate lacks an adapter', async () => {
    getAllModelsMock.mockResolvedValue([model('top-0.825', 0.825), model('low-0.8', 0.8)]);
    findModelMock.mockResolvedValue(null);

    const engine = new AgenticWorkflowEngine();
    await expect(
      engine.createWorkflowFromTask({ task: 'x', context: CTX })
    ).rejects.toThrow(/Planning model not found/);
  });

  it('fails when the catalog is empty (never fabricates a planner)', async () => {
    getAllModelsMock.mockResolvedValue([]);

    const engine = new AgenticWorkflowEngine();
    await expect(
      engine.createWorkflowFromTask({ task: 'x', context: CTX })
    ).rejects.toThrow(/No suitable model/);
  });
});
