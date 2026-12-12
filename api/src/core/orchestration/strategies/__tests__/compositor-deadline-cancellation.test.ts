// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CompositorStrategy — strategy-level deadline CANCELS nested stage strategies.
 *
 * The compositor's deadline must propagate INTO nested strategies via the
 * execution context (their executeModelWithRetry → boundModelExecution chain
 * reads context.signal), so a hanging stage's provider calls are aborted at
 * the deadline instead of running to completion in the background (and being
 * billed) while the timeout error already surfaced to the caller.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatRequest, OrchestrationContext, OrchestrationResult } from '@/types';
import { makeChatResponse, makeContext, makeRequest } from './consensus-strategy.fixtures';

const engineState = vi.hoisted(() => ({
  impl: null as null | {
    execute: (request: ChatRequest, context: OrchestrationContext) => Promise<OrchestrationResult>;
  },
}));

// Path resolves from THIS test file: __tests__/../../ = src/core/orchestration/
vi.mock('../../orchestration-engine', () => ({
  getOrchestrationEngine: () => ({
    getStrategy: (name: string) =>
      name === 'consensus' && engineState.impl ? { ...engineState.impl, getMetadata: () => ({ id: name, name }) } : null,
  }),
}));

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

describe('CompositorStrategy — deadline cancellation', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.COMPOSITOR_TIMEOUT_MS = '60';
  });

  afterEach(() => {
    delete process.env.COMPOSITOR_TIMEOUT_MS;
    engineState.impl = null;
  });

  async function loadStrategy() {
    const { CompositorStrategy } = await import('../compositor-strategy');
    const strategy = new CompositorStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.emitObserverEvent = () => {};
    return strategy;
  }

  const pipelineRequest = (): ChatRequest =>
    ({ ...makeRequest('Compose this'), strategyPipeline: ['consensus'] }) as ChatRequest;

  it('timeout rejects AND aborts the nested stage context signal', async () => {
    const seen: Array<AbortSignal | undefined> = [];
    engineState.impl = {
      execute: async (_request: ChatRequest, context: OrchestrationContext) => {
        seen.push(context.signal);
        await new Promise<void>((resolve) => {
          if (context.signal?.aborted) return resolve();
          context.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new Error('stage cancelled by strategy deadline');
      },
    };

    const strategy = await loadStrategy();
    await expect(strategy.execute(pipelineRequest(), makeContext([]))).rejects.toThrow(
      'Compositor timeout after 60ms'
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s?.aborted === true)).toBe(true);
  });

  it('completes normally when the nested stage finishes before the deadline', async () => {
    engineState.impl = {
      execute: async (request: ChatRequest) => ({
        finalResponse: makeChatResponse('stage output', 'M consensus'),
        strategyUsed: 'consensus',
        modelsUsed: [],
        totalCost: 0.5,
        totalDuration: 5,
        toolArtifacts: [],
        metadata: {},
      }),
    };

    const strategy = await loadStrategy();
    const result = await strategy.execute(pipelineRequest(), makeContext([]));
    expect(result.strategyUsed).toBe('compositor');
    expect(result.finalResponse.choices[0].message.content).toBe('stage output');
  });
});
