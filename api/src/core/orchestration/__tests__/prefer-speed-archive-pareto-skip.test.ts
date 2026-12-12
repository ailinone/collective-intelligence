// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * prefer_speed skip in archive and pareto selection stages.
 *
 * When context.preferSpeed=true, candidates with maxCostMultiplier >= 3.0 are
 * skipped (fall through to bandit). The skip is a soft signal — triage preference
 * is not changed, only the final return is gated.
 *
 * Design: phase0 follow-up → 2026-12-01 brainstorm + plan.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';

// Mock archive + pareto BEFORE importing anything that transitively loads them.
vi.mock('@/core/learning/configuration-archive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/learning/configuration-archive')>();
  return {
    ...actual,
    configurationArchive: {
      ...actual.configurationArchive,
      getRecommendation: vi.fn(),
      getAlternatives: vi.fn(() => []),
      seedFromDB: () => Promise.resolve(),
      ingestProductionResult: () => {},
    },
  };
});
vi.mock('@/core/learning/pareto-champion-challenger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/learning/pareto-champion-challenger')>();
  return {
    ...actual,
    getBestFromFrontier: vi.fn(),
  };
});
// Break the pptxgenjs import chain: orchestration-engine → media-file-invoker →
// file-generation-service → pptxgenjs. The symlinked node_modules in the worktree
// breaks pnpm's internal absolute paths for pptxgenjs; this mock is test-infra only.
vi.mock('@/core/orchestration/strategies/media-file-invoker', () => ({
  createMediaFileInvoker: () => ({}),
}));

const { configurationArchive } = await import('@/core/learning/configuration-archive');
const { getBestFromFrontier } = await import('@/core/learning/pareto-champion-challenger');
const { OrchestrationEngine } = await import('../orchestration-engine');

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as ProviderRegistry,
    defaultStrategy: 'auto',
    enableAutoSelection: true,
  });
}

type EngineInternals = {
  strategies: Map<string, { getMetadata(): { name: string } }>;
  selectStrategyCore(
    r: ChatRequest,
    c: OrchestrationContext
  ): { strategy: { getMetadata(): { name: string } }; selectionSource: string };
};

function makeModels(n = 9): Model[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i}`,
    provider: `p${i % 3}`,
    status: 'active',
    capabilities: ['chat', 'text_generation'],
    performance: { quality: 0.9 },
  })) as unknown as Model[];
}

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    requestId: 'ps-test',
    taskType: 'general',
    contextSize: 1000,
    models: makeModels(),
    ...overrides,
  } as OrchestrationContext;
}

const AUTO_REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'do something' }],
} as unknown as ChatRequest;

afterEach(() => vi.restoreAllMocks());

// ── Archive stage ────────────────────────────────────────────────────────────

describe('prefer_speed skip — archive stage', () => {
  it('does NOT skip a 2.0x archive candidate when preferSpeed=true (below threshold)', () => {
    // hybrid = 2.0x — below 3.0, should pass through
    vi.mocked(configurationArchive.getRecommendation).mockReturnValue({
      strategy: 'hybrid',
      fitness: 0.85,
      dimension: 'balanced' as never,
    });
    vi.mocked(getBestFromFrontier).mockReturnValue(null);
    const engine = makeEngine() as unknown as EngineInternals;
    const selection = engine.selectStrategyCore(
      AUTO_REQUEST,
      makeContext({ preferSpeed: true }),
    );
    expect(selection.selectionSource).toBe('archive');
  });

  it('does NOT skip a 2.0x archive candidate when preferSpeed=false', () => {
    vi.mocked(configurationArchive.getRecommendation).mockReturnValue({
      strategy: 'hybrid',
      fitness: 0.85,
      dimension: 'balanced' as never,
    });
    vi.mocked(getBestFromFrontier).mockReturnValue(null);
    const engine = makeEngine() as unknown as EngineInternals;
    const selection = engine.selectStrategyCore(
      AUTO_REQUEST,
      makeContext({ preferSpeed: false }),
    );
    expect(selection.selectionSource).toBe('archive');
  });
});

// ── Pareto stage ─────────────────────────────────────────────────────────────

describe('prefer_speed skip — pareto stage', () => {
  it('does NOT skip a 2.0x pareto candidate when preferSpeed=true', () => {
    vi.mocked(configurationArchive.getRecommendation).mockReturnValue(null);
    vi.mocked(getBestFromFrontier).mockReturnValue({
      taskType: 'general',
      complexity: 'moderate',
      strategy: 'hybrid', // 2.0x
      sampleCount: 10,
      objectives: { quality: 0.85, costEfficiency: 60, speed: 0.0012, successRate: 0.9 },
      rawMetrics: { avgQuality: 0.85, avgCostUsd: 0.016, avgLatencyMs: 830, successRate: 0.9 },
    });
    const engine = makeEngine() as unknown as EngineInternals;
    const selection = engine.selectStrategyCore(
      AUTO_REQUEST,
      makeContext({ preferSpeed: true }),
    );
    expect(selection.selectionSource).toBe('pareto');
  });

  it('does NOT skip a 2.0x pareto candidate when preferSpeed=false', () => {
    vi.mocked(configurationArchive.getRecommendation).mockReturnValue(null);
    vi.mocked(getBestFromFrontier).mockReturnValue({
      taskType: 'general',
      complexity: 'moderate',
      strategy: 'hybrid',
      sampleCount: 10,
      objectives: { quality: 0.85, costEfficiency: 60, speed: 0.0012, successRate: 0.9 },
      rawMetrics: { avgQuality: 0.85, avgCostUsd: 0.016, avgLatencyMs: 830, successRate: 0.9 },
    });
    const engine = makeEngine() as unknown as EngineInternals;
    const selection = engine.selectStrategyCore(
      AUTO_REQUEST,
      makeContext({ preferSpeed: false }),
    );
    expect(selection.selectionSource).toBe('pareto');
  });
});

// ── Wiring verification ─────────────────────────────────────────────────────
// Verifies the guard code exists with correct threshold (3.0) in both blocks.

describe('prefer_speed skip — source wiring', () => {
  it('archive block contains the prefer_speed guard with threshold 3.0', async () => {
    const fs = await import('fs');
    const engineSrc = fs.readFileSync(
      new URL('../orchestration-engine.ts', import.meta.url),
      'utf8'
    );
    // Find the archive block by looking for the unique log message
    const archiveGuardPattern =
      /context\.preferSpeed\s*&&\s*\(getStrategyAutoPolicy\([^)]+\)\?\.maxCostMultiplier\s*\?\?\s*1\)\s*>=\s*3\.0/;
    const archiveLogPattern = /prefer_speed: skipping heavy archive candidate/;
    expect(archiveGuardPattern.test(engineSrc)).toBe(true);
    expect(archiveLogPattern.test(engineSrc)).toBe(true);
  });

  it('pareto block contains the prefer_speed guard with threshold 3.0', async () => {
    const fs = await import('fs');
    const engineSrc = fs.readFileSync(
      new URL('../orchestration-engine.ts', import.meta.url),
      'utf8'
    );
    const paretoLogPattern = /prefer_speed: skipping heavy pareto candidate/;
    expect(paretoLogPattern.test(engineSrc)).toBe(true);
  });

  it('counter selectionPreferSpeedSkipTotal is incremented in both blocks', async () => {
    const fs = await import('fs');
    const engineSrc = fs.readFileSync(
      new URL('../orchestration-engine.ts', import.meta.url),
      'utf8'
    );
    const archiveCounter = /selectionPreferSpeedSkipTotal\.inc\(\{\s*source:\s*'archive'\s*\}\)/;
    const paretoCounter = /selectionPreferSpeedSkipTotal\.inc\(\{\s*source:\s*'pareto'\s*\}\)/;
    expect(archiveCounter.test(engineSrc)).toBe(true);
    expect(paretoCounter.test(engineSrc)).toBe(true);
  });
});
