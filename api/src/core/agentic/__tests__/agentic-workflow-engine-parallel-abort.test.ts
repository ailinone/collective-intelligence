// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression coverage for ci#937: executeParallelStep's bare Promise.all
 * rejected on the first branch failure but left the siblings running
 * server-side — invisible in the run result, and executeStep's retry
 * re-spawned the whole fan-out per attempt on top of the orphans still in
 * flight (audit finding T15, scenario "branch retry/fail", rerun 2026-10-26:
 * a fan-out with one broken model reported `failed` in ~3s while the healthy
 * sibling's real provider call kept running for tens of seconds, times the
 * retry count).
 *
 * AFTER this change, each attempt owns an AbortController: the first branch
 * rejection aborts the in-flight siblings (LLM adapters honor the signal via
 * fetch), the abort is counted in ci_workflow_orphan_branch_total, and the
 * step still fails with the FIRST branch's error.
 *
 * NOTE: the provider registry is NOT vi.mock'd. Concurrent dynamic
 * `import()`s of a mocked module deadlock vitest's module runner (the
 * branches race into `await import('@/providers/provider-registry.js')`
 * inside executeLLMStep). Instead we initialize the REAL registry with zero
 * providers and spy on the two catalog methods the engine uses — the real
 * module's ESM cache makes concurrent dynamic imports resolve safely.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgenticWorkflowEngine, type WorkflowDefinition } from '../agentic-workflow-engine';
import { workflowOrphanBranchTotal } from '@/observability/ci-metrics';
import {
  initializeProviderRegistry,
  setProviderRegistry,
  type ProviderRegistry,
} from '@/providers/provider-registry';

vi.mock('@/database/client', () => ({
  prisma: { $executeRaw: vi.fn().mockResolvedValue(undefined) },
}));

type ChatCall = { model: string; signal: AbortSignal | undefined };

const chatCalls: ChatCall[] = [];
const slowCompletions: string[] = [];

const CATALOG = [
  { id: 'model-fail', name: 'Fail', provider: 'test', performance: { quality: 0.9 } },
  { id: 'model-slow', name: 'Slow', provider: 'test', performance: { quality: 0.9 } },
  { id: 'model-a', name: 'A', provider: 'test', performance: { quality: 0.9 } },
  { id: 'model-b', name: 'B', provider: 'test', performance: { quality: 0.9 } },
];

let registry: ProviderRegistry;

function makeAdapter(modelId: string) {
  return {
    chatCompletion: async (request: { model: string }, options?: { signal?: AbortSignal }) => {
      chatCalls.push({ model: request.model, signal: options?.signal });

      if (request.model === 'model-fail') {
        throw new Error('branch A failed: nonexistent-model-xyz not found');
      }

      if (request.model === 'model-slow') {
        // Mirrors the T15 evidence: the healthy sibling's real provider
        // call takes tens of seconds — far longer than the run survives.
        // Rejects promptly on abort, the way a fetch-backed adapter does.
        return new Promise<{ content: string }>((resolve, reject) => {
          const timer = setTimeout(() => {
            const content = `${request.model}-ok`;
            slowCompletions.push(content);
            resolve({ content });
          }, 10_000);
          options?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('This operation was aborted'));
            },
            { once: true }
          );
        });
      }

      // Fast healthy branches for the success-path contract.
      // safeResponseContent() reads the OpenAI shape (choices[0].message.content).
      return { choices: [{ message: { content: `${request.model}-ok` } }] };
    },
  };
}

function makeParallelWorkflow(
  branches: Array<{ id: string; model: string }>,
  maxRetries = 1
): WorkflowDefinition {
  return {
    id: 'wf_ci937',
    name: 'ci#937 parallel abort',
    description: 'test',
    version: '1.0.0',
    steps: [
      {
        id: 'mixedFanout',
        name: 'parallel',
        type: 'parallel',
        config: {
          maxRetries,
          steps: branches.map((b) => ({
            id: b.id,
            name: b.id,
            type: 'llm_call' as const,
            config: { model: b.model, prompt: 'ping' },
          })),
        },
      },
    ],
  };
}

describe('agentic-workflow-engine executeParallelStep — sibling abort (ci#937)', () => {
  let engine: AgenticWorkflowEngine;
  let orphanInc: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    registry = await initializeProviderRegistry([]);
    setProviderRegistry(registry);
  });

  beforeEach(() => {
    engine = new AgenticWorkflowEngine();
    chatCalls.length = 0;
    slowCompletions.length = 0;
    orphanInc = vi.spyOn(workflowOrphanBranchTotal, 'inc');
    vi.spyOn(registry, 'getAllModels').mockResolvedValue(CATALOG as never);
    vi.spyOn(registry, 'findModel').mockImplementation(async (modelId: string) => {
      if (!CATALOG.some((m) => m.id === modelId)) return null;
      return { model: { id: modelId } as never, adapter: makeAdapter(modelId) as never };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aborts the in-flight healthy sibling when a branch fails, and fails the step with the FIRST branch error', async () => {
    const start = Date.now();

    const result = await engine.execute({
      workflow: makeParallelWorkflow([
        { id: 'a', model: 'model-fail' },
        { id: 'b', model: 'model-slow' },
      ]),
      organizationId: 'org-1',
    });

    // Step failed with branch A's error (deterministic — not whatever
    // rejection Promise.all happened to surface first).
    expect(result.status).toBe('failed');
    expect(result.steps[0].status).toBe('failed');
    expect(result.steps[0].error).toContain('branch A failed');

    // The healthy sibling WAS dispatched and received an abort signal…
    const slowCall = chatCalls.find((c) => c.model === 'model-slow');
    expect(slowCall).toBeDefined();
    expect(slowCall?.signal).toBeInstanceOf(AbortSignal);
    expect(slowCall?.signal?.aborted).toBe(true);

    // …but NEVER completed — the old code let it run to completion orphaned.
    expect(slowCompletions).toHaveLength(0);

    // The abort made the run fail fast instead of waiting out the sibling.
    expect(Date.now() - start).toBeLessThan(9_000);

    // The orphan is counted, not invisible.
    expect(orphanInc).toHaveBeenCalledWith({ step_id: 'mixedFanout' }, 1);
  });

  it('a fully healthy fan-out still returns all branch outputs in order (success contract unchanged)', async () => {
    const result = await engine.execute({
      workflow: makeParallelWorkflow([
        { id: 'a', model: 'model-a' },
        { id: 'b', model: 'model-b' },
      ]),
      organizationId: 'org-1',
    });

    expect(result.status).toBe('completed');
    expect(result.steps[0].status).toBe('success');
    expect(result.steps[0].output).toEqual(['model-a-ok', 'model-b-ok']);
    expect(orphanInc).not.toHaveBeenCalled();
  });

  it('the retry loop re-spawns only after the abort has landed (no double-fan-out on top of orphans)', async () => {
    const result = await engine.execute({
      workflow: makeParallelWorkflow(
        [
          { id: 'a', model: 'model-fail' },
          { id: 'b', model: 'model-slow' },
        ],
        2
      ),
      organizationId: 'org-1',
    });

    // Both attempts dispatched each branch exactly once; the second attempt
    // starts only after the first attempt's sibling aborted and settled.
    expect(chatCalls.filter((c) => c.model === 'model-fail')).toHaveLength(2);
    expect(chatCalls.filter((c) => c.model === 'model-slow')).toHaveLength(2);
    // No sibling ever leaked past its attempt.
    expect(slowCompletions).toHaveLength(0);
    expect(result.steps[0].retries).toBe(2);
  });
});
