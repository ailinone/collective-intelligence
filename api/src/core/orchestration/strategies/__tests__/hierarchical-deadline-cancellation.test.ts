// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * HierarchicalStrategy — strategy-level deadline CANCELS, it does not abandon.
 *
 * Pins the double-spend fix: when HIERARCHICAL_TIMEOUT_MS fires, the deadline
 * controller must abort the signal threaded through the execution context, so
 * boundModelExecution downstream fast-paths new attempts and kills in-flight
 * HTTP — instead of the old behavior where Promise.race only stopped WAITING
 * while the dispatch loop kept spending. Also pins that a late core rejection
 * (the aborted worker surfacing after the timeout already won) is swallowed,
 * never becoming an unhandledRejection.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatRequest, Model, ModelExecution, OrchestrationContext } from '@/types';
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

const twoModels = () => [
  makeModel({ id: 'hier-a', provider: 'prov-a', name: 'Hier A' }),
  makeModel({ id: 'hier-b', provider: 'prov-b', name: 'Hier B' }),
];

const goodPlan = () =>
  JSON.stringify([
    { id: 't1', task: 'Design the schema', depends_on: [] },
    { id: 't2', task: 'Write the handlers', depends_on: [] },
  ]);

describe('HierarchicalStrategy — deadline cancellation', () => {
  let unhandled: Array<unknown> = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(async () => {
    vi.resetModules();
    process.env.HIERARCHICAL_TIMEOUT_MS = '60';
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    delete process.env.HIERARCHICAL_TIMEOUT_MS;
  });

  async function loadStrategy() {
    const { HierarchicalStrategy } = await import('../hierarchical-strategy');
    const strategy = new HierarchicalStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.withReasoningPrompt = (p: string) => p;
    anyStrat.drainObserverChunks = async () => [];
    anyStrat.formatReasoningForSynthesizer = () => '';
    anyStrat.emitObserverEvent = () => {};
    anyStrat.getEligibleModels = () => twoModels();
    anyStrat.getAdapterForModel = async (model: Model) => ({
      getName: () => model.provider,
      chatCompletion: async () => makeChatResponse('unused', model.name),
      calculateCost: () => 0.001,
    });

    const seenSignals: Array<AbortSignal | undefined> = [];
    anyStrat.executeModelWithRetry = async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string,
      ctx: OrchestrationContext
    ): Promise<ModelExecution> => {
      if (role === 'planner') {
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'planner',
          request,
          response: makeChatResponse(goodPlan(), model.name),
          cost: 0.001,
          durationMs: 1,
          success: true,
        };
      }
      // Workers hang until the deadline aborts their context signal — the
      // exact shape of a slow provider call the old race used to abandon.
      seenSignals.push(ctx.signal);
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) return resolve();
        ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        modelId: model.id,
        modelName: model.name,
        role: 'worker',
        request,
        response: makeChatResponse('', model.name),
        cost: 0,
        durationMs: 1,
        success: false,
        error: 'strategy deadline aborted the call',
      };
    };
    anyStrat.executeModelWithReasoning = anyStrat.executeModelWithRetry;

    return { strategy, seenSignals };
  }

  it('timeout rejects AND aborts the dispatch signal (no abandoned in-flight calls)', async () => {
    const { strategy, seenSignals } = await loadStrategy();
    const run = strategy.execute(makeRequest('Build it'), makeContext(twoModels()));
    await expect(run).rejects.toThrow('Hierarchical timeout after 60ms');
    expect(seenSignals.length).toBeGreaterThan(0);
    expect(seenSignals.every((s) => s?.aborted === true)).toBe(true);
  });

  it('late core rejection after the timeout does not become an unhandledRejection', async () => {
    const { strategy } = await loadStrategy();
    await expect(
      strategy.execute(makeRequest('Build it'), makeContext(twoModels()))
    ).rejects.toThrow('Hierarchical timeout after 60ms');

    // The aborted workers reject their (already-raced-away) core promise.
    // Give the microtask queue a beat, then assert the swallow worked.
    await new Promise((r) => setTimeout(r, 30));
    expect(unhandled).toHaveLength(0);
  });
});
