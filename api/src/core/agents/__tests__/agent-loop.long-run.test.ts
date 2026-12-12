// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Long agent runs (R3-04): context compaction that never splits a tool call from its result,
 * bounded tool output with an artifact reference, per-step retry of transient model failures,
 * the repetition detector, and a synthetic 300-step run.
 *
 * The model is simulated, on purpose: what is verified is the loop's control flow under a
 * context window, oversized tool results and injected 5xx failures. The numbers this file
 * prints (prefix reuse between consecutive prompts, compactions, retries) are properties of that
 * simulation, not of a provider: the prefix reuse is a proxy for what a prompt cache could hit,
 * not a measured cache hit rate.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '@/utils/logger';
import { toolRegistry } from '@/core/tools/tool-registry';
import type { ToolExecutionContext } from '@/services/advanced-tool-execution-service';
import { runBoundedAgent, type AgentMessage, type AgentModelInvoker } from '../agent-loop';
import { compactedView, createCompactionState, turnGroups } from '../context-compaction';
import { ARTIFACT_MAX_CHARS, boundToolOutput } from '../tool-output-limit';
import { backoffDelayMs, isRetryableModelError, withStepRetry } from '../step-retry';
import { RepetitionDetector, callFingerprint } from '../repetition-detector';
import type { AgentLoopJournal, AgentLoopResume } from '../durable/agent-loop-journal';
import { useLoopMechanicsEnv } from './loop-mechanics-env';

useLoopMechanicsEnv();

const TOOL = 'long_run_test_tool';
const WINDOW_CHARS = 60_000;

const context: ToolExecutionContext = {
  workingDirectory: process.cwd(),
  log: logger.child({ component: 'long-run-test' }),
  organizationId: '00000000-0000-4000-8000-000000000001',
};

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A journal that records nothing: it only switches the loop to the durable limits. */
const nullJournal = (): AgentLoopJournal => ({
  resume: async (nowMs): Promise<AgentLoopResume> => ({ startedAtMs: nowMs, attempt: 1, completedSteps: [] }),
  modelTurn: async () => undefined,
  toolCallStarted: async () => undefined,
  toolCallConfirmed: async () => 'appended',
  stepCompleted: async () => undefined,
  runFinished: async () => undefined,
  leaseLost: () => false,
});

const serialize = (messages: readonly AgentMessage[]): string =>
  messages.map((m) => `${m.role}|${m.toolCallId ?? ''}|${m.content}|${JSON.stringify(m.toolCalls ?? [])}`).join('\n');

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

/** Every tool message answers a call of the assistant message right before its group. */
function assertPairsIntact(view: readonly AgentMessage[]): void {
  const open = new Set<string>();
  for (const message of view) {
    if (message.role === 'assistant') {
      open.clear();
      for (const call of message.toolCalls ?? []) open.add(call.id);
    } else if (message.role === 'tool') {
      expect(open.has(message.toolCallId ?? '')).toBe(true);
      open.delete(message.toolCallId ?? '');
    } else {
      expect(open.size).toBe(0);
    }
  }
}

interface SimulatedRun {
  survived: boolean;
  windowErrors: number;
  retries: number;
  compactedTurns: number;
  prefixReuseAfterStep3: number;
  artifacts: number;
}

async function simulate(seed: number, steps: number, failureRate: number, maxOutputChars: number): Promise<SimulatedRun> {
  const random = prng(seed);
  let previous = '';
  let windowErrors = 0;
  const reuse: number[] = [];
  const invoke: AgentModelInvoker = async ({ messages, stepIndex }) => {
    const prompt = serialize(messages);
    if (prompt.length > WINDOW_CHARS) {
      windowErrors += 1;
      throw Object.assign(new Error('context_length_exceeded'), { status: 400 });
    }
    assertPairsIntact(messages);
    if (random() < failureRate) throw Object.assign(new Error('upstream 503 Service Unavailable'), { status: 503 });
    if (stepIndex >= 3 && previous) reuse.push(commonPrefix(previous, prompt) / prompt.length);
    previous = prompt;
    if (stepIndex >= steps - 1) return { content: 'final answer' };
    return {
      toolCalls: [{ id: `c${stepIndex}`, name: TOOL, arguments: { step: stepIndex, size: Math.floor(random() * maxOutputChars) } }],
    };
  };
  const result = await runBoundedAgent({
    messages: [
      { role: 'system', content: 'You are a test agent.' },
      { role: 'user', content: 'Run the long task.' },
    ],
    invoke,
    allowedTools: [TOOL],
    context,
    journal: nullJournal(),
    sleep: async () => undefined,
    compaction: { maxChars: 40_000, lowWaterRatio: 0.6, keepRecentGroups: 2 },
  });
  return {
    survived: result.stopReason === 'success' && result.steps.length === steps,
    windowErrors,
    retries: result.retries,
    compactedTurns: result.compactedTurns,
    prefixReuseAfterStep3: reuse.reduce((sum, value) => sum + value, 0) / Math.max(1, reuse.length),
    artifacts: result.artifacts.length,
  };
}

beforeEach(() => {
  process.env.AGENTIC_AGENTS_ENABLED = 'true';
  process.env.AGENT_DURABLE_MAX_STEPS = '300';
  process.env.AGENT_DURABLE_MAX_DURATION_MS = '600000';
  toolRegistry.register({
    name: TOOL,
    description: 'returns an output of the requested size',
    category: 'general',
    safeForStrategies: true,
    autoRecommendable: false,
    tenantAutoExecute: true,
    riskClasses: ['read_only'],
    handler: async (args, toolCallId) => ({
      tool_call_id: toolCallId,
      success: true,
      output: `step ${String(args.step)}:` + 'x'.repeat(Number(args.size ?? 0)),
    }),
  });
});

afterEach(() => {
  delete process.env.AGENTIC_AGENTS_ENABLED;
  delete process.env.AGENT_DURABLE_MAX_STEPS;
  delete process.env.AGENT_DURABLE_MAX_DURATION_MS;
});

describe('context compaction', () => {
  it('groups an assistant turn with every tool result that answers it', () => {
    const messages: AgentMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 't', arguments: {} }, { id: 'b', name: 't', arguments: {} }] },
      { role: 'tool', toolCallId: 'a', content: '[r1 t] 1' },
      { role: 'tool', toolCallId: 'b', content: '[r2 t] 2' },
      { role: 'assistant', content: 'done' },
    ];
    expect(turnGroups(messages, 2).map((g) => g.length)).toEqual([3, 1]);
  });

  it('never splits a tool call from its result and keeps the view stable between compactions', () => {
    const messages: AgentMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
    const state = createCompactionState(2);
    const policy = { maxChars: 5_000, lowWaterRatio: 0.6, keepRecentGroups: 2 };
    let compactions = 0;
    let lastCompacted = 0;
    for (let i = 0; i < 200; i += 1) {
      messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${i}`, name: 't', arguments: {} }] });
      messages.push({ role: 'tool', toolCallId: `c${i}`, name: 't', content: `[r${i + 1} t] ${'y'.repeat(400)}` });
      const view = compactedView(messages, state, policy);
      assertPairsIntact(view);
      expect(serialize(view).length).toBeLessThanOrEqual(policy.maxChars + 600);
      if (state.compactedGroups !== lastCompacted) compactions += 1;
      lastCompacted = state.compactedGroups;
    }
    // About one compaction every few turns, not one per turn.
    expect(compactions).toBeLessThan(60);
    expect(compactedView(messages, state, policy)[2].content).toMatch(/^\[context note\] \d+ earlier turns/);
  });
});

describe('bounded tool output', () => {
  it('keeps head and tail with a reference, and the full output as an artifact', () => {
    const output = 'A'.repeat(5_000) + 'B'.repeat(5_000);
    const bounded = boundToolOutput(output, { maxChars: 1_000, ref: 'artifact:run/r1', toolName: 't' });
    expect(bounded.content.length).toBeLessThanOrEqual(1_000);
    expect(bounded.content.startsWith('A')).toBe(true);
    expect(bounded.content.endsWith('B')).toBe(true);
    expect(bounded.content).toContain('artifact:run/r1');
    expect(bounded.artifact).toMatchObject({ ref: 'artifact:run/r1', length: 10_000, content: output, truncated: false });
    expect(boundToolOutput('short', { maxChars: 1_000, ref: 'x', toolName: 't' })).toEqual({ content: 'short' });
    expect(ARTIFACT_MAX_CHARS).toBe(1_000_000);
  });
});

describe('per-step retry', () => {
  it('retries transient failures only, with capped exponential backoff, never past the deadline', async () => {
    expect(isRetryableModelError(Object.assign(new Error('x'), { status: 503 }))).toBe(true);
    expect(isRetryableModelError(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isRetryableModelError(Object.assign(new Error('x'), { status: 400 }))).toBe(false);
    expect(isRetryableModelError(new Error('Agent run r was cancelled'))).toBe(false);
    expect(isRetryableModelError(new Error('socket hang up'))).toBe(true);
    const policy = { maxAttempts: 8, baseDelayMs: 500, maxDelayMs: 8_000 };
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(policy, n))).toEqual([500, 1000, 2000, 4000, 8000, 8000]);

    let calls = 0;
    const flaky = async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('bad gateway'), { status: 502 });
      return 'ok';
    };
    const sleeps: number[] = [];
    const ok = await withStepRetry(flaky, { policy, deadlineMs: 1e12, now: () => 0, sleep: async (ms) => void sleeps.push(ms) });
    expect(ok).toEqual({ ok: true, value: 'ok', attempts: 3 });
    expect(sleeps).toEqual([500, 1000]);

    const fatal = await withStepRetry(async () => Promise.reject(Object.assign(new Error('bad request'), { status: 400 })), {
      policy,
      deadlineMs: 1e12,
      now: () => 0,
      sleep: async () => undefined,
    });
    expect(fatal).toMatchObject({ ok: false, attempts: 1 });

    const late = await withStepRetry(async () => Promise.reject(Object.assign(new Error('x'), { status: 503 })), {
      policy,
      deadlineMs: 100,
      now: () => 0,
      sleep: async () => undefined,
    });
    expect(late).toMatchObject({ ok: false, attempts: 1 });
  });
});

describe('repetition detector', () => {
  it('fingerprints arguments canonically and refuses past the limit, then stops', () => {
    expect(callFingerprint('t', { a: 1, b: [1, { c: 2, d: 3 }] })).toBe(callFingerprint('t', { b: [1, { d: 3, c: 2 }], a: 1 }));
    const detector = new RepetitionDetector({ maxRepeats: 3, maxRefusals: 3 });
    const verdicts = Array.from({ length: 6 }, () => detector.observe('t', { q: 'same' }));
    expect(verdicts).toEqual(['run', 'run', 'run', 'refuse', 'refuse', 'stop']);
    expect(detector.observe('t', { q: 'other' })).toBe('run');
  });

  it('stops a run whose model repeats one identical call forever', async () => {
    process.env.AGENT_DURABLE_MAX_STEPS = '50';
    let executed = 0;
    toolRegistry.register({
      name: 'long_run_repeat_tool',
      description: 'counts executions',
      category: 'general',
      safeForStrategies: true,
      autoRecommendable: false,
      tenantAutoExecute: true,
      riskClasses: ['read_only'],
      handler: async (_args, toolCallId) => {
        executed += 1;
        return { tool_call_id: toolCallId, success: true, output: 'same' };
      },
    });
    const result = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: async ({ stepIndex }) => ({ toolCalls: [{ id: `r${stepIndex}`, name: 'long_run_repeat_tool', arguments: { q: 1 } }] }),
      allowedTools: ['long_run_repeat_tool'],
      context,
      journal: nullJournal(),
      sleep: async () => undefined,
    });
    expect(result.stopReason).toBe('error');
    expect(result.error).toMatch(/^repetition_detected/);
    expect(executed).toBe(3);
    expect(result.steps).toHaveLength(6);
  });
});

describe('tenant', () => {
  it('refuses every tool call of a run without an organization', async () => {
    const result = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: async ({ stepIndex }) =>
        stepIndex === 0 ? { toolCalls: [{ id: 'x', name: TOOL, arguments: { step: 0, size: 1 } }] } : { content: 'done' },
      allowedTools: [TOOL],
      context: { ...context, organizationId: undefined },
    });
    expect(result.steps[0].toolCalls[0]).toMatchObject({ success: false, refusedReason: expect.stringMatching(/^tenant_context_required/) });
    // Positive control: the same run with a tenant executes the call.
    const withTenant = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: async ({ stepIndex }) =>
        stepIndex === 0 ? { toolCalls: [{ id: 'x', name: TOOL, arguments: { step: 0, size: 1 } }] } : { content: 'done' },
      allowedTools: [TOOL],
      context,
    });
    expect(withTenant.steps[0].toolCalls[0]).toEqual({ name: TOOL, success: true });
  });
});

describe('synthetic 300-step run', () => {
  // Two tool-output profiles: results up to 3,000 characters (typical) and up to 30,000 (each one
  // bounded to 8,000, which makes the view compact every couple of steps).
  it.each([
    ['typical', 3_000],
    ['heavy', 30_000],
  ])('finishes without a context-window error, with 20%% of model calls failing (%s tool output)', async (profile, maxOutput) => {
    const runs: SimulatedRun[] = [];
    for (let seed = 1; seed <= 20; seed += 1) runs.push(await simulate(seed, 300, 0.2, maxOutput));
    const survived = runs.filter((run) => run.survived).length;
    const windowErrors = runs.reduce((sum, run) => sum + run.windowErrors, 0);
    const reuse = runs.map((run) => run.prefixReuseAfterStep3);
    console.info(
      JSON.stringify({
        profile,
        runs: runs.length,
        survived,
        windowErrors,
        retriesPerRun: runs.map((run) => run.retries),
        compactedTurnsPerRun: runs.map((run) => run.compactedTurns),
        minPrefixReuseAfterStep3: Math.min(...reuse).toFixed(3),
        meanPrefixReuseAfterStep3: (reuse.reduce((a, b) => a + b, 0) / reuse.length).toFixed(3),
        artifactsPerRun: runs.map((run) => run.artifacts),
      })
    );
    expect(windowErrors).toBe(0);
    expect(survived).toBe(runs.length);
    expect(runs.every((run) => run.retries > 0 && run.compactedTurns > 0)).toBe(true);
  }, 120_000);

  it('without compaction the same run hits the window (the compaction is what keeps it under)', async () => {
    const random = prng(7);
    let windowErrors = 0;
    const result = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: async ({ messages, stepIndex }) => {
        if (serialize(messages).length > WINDOW_CHARS) {
          windowErrors += 1;
          throw Object.assign(new Error('context_length_exceeded'), { status: 400 });
        }
        return { toolCalls: [{ id: `c${stepIndex}`, name: TOOL, arguments: { step: stepIndex, size: Math.floor(random() * 30_000) } }] };
      },
      allowedTools: [TOOL],
      context,
      journal: nullJournal(),
      sleep: async () => undefined,
      compaction: { maxChars: 10_000_000, lowWaterRatio: 0.6, keepRecentGroups: 2 },
    });
    expect(windowErrors).toBe(1);
    expect(result.stopReason).toBe('error');
  });
});
