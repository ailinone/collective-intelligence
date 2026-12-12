// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-02: generate → execute → repair → select. Models and the execution
 * runner are simulated; selection must follow the execution verdicts.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution, OrchestrationContext } from '@/types';
import { makeChatResponse, makeContext, makeModel } from './consensus-strategy.fixtures';
import { VerifiedCodeStrategy } from '../verified-code-strategy';
import type {
  ExecutionRunInput,
  ExecutionRunner,
  ExecutionTestsSpec,
  ExecutionVerdict,
} from '../../verification/execution-check';

const SPEC: ExecutionTestsSpec = {
  kind: 'execution_tests',
  language: 'python',
  function_name: 'add',
  tests: [
    { args: [1, 2], expected: 3 },
    { args: [0, 0], expected: 0 },
    { args: [-1, 1], expected: 0 },
    { args: [10, 5], expected: 15 },
    { args: [2, 2], expected: 4 },
    { args: [7, 0], expected: 7 },
  ],
};

const GOOD = '```python\ndef add(a, b):\n    return a + b\n```';
const BAD = '```python\ndef add(a, b):\n    return a - b\n```';

function pool(n = 3): Model[] {
  return Array.from({ length: n }, (_, i) =>
    makeModel({ id: `m${i}`, provider: `p${i}`, name: `M${i}`, performance: { latencyMs: 1, throughput: 1, quality: 0.9 - i * 0.01, reliability: 0.99 } } as Partial<Model>)
  );
}

/** A runner that "executes" by recognising the two programs above. */
function scriptedRunner(available = true): ExecutionRunner & { runs: ExecutionRunInput[] } {
  const runs: ExecutionRunInput[] = [];
  return {
    runs,
    isAvailable: () => available,
    async run(input): Promise<ExecutionVerdict> {
      runs.push(input);
      if (!available) return { status: 'unavailable', passedCases: 0, totalCases: input.tests.length, failures: [], durationMs: 0 };
      const good = input.code.includes('return a + b');
      const failing = good ? [] : input.tests.filter((t) => (t.args[0] as number) - (t.args[1] as number) !== t.expected);
      return {
        status: good ? 'passed' : 'failed',
        passedCases: input.tests.length - failing.length,
        totalCases: input.tests.length,
        failures: failing.map((t) => ({ args: t.args, expected: t.expected, received: (t.args[0] as number) - (t.args[1] as number) })),
        backend: 'fake',
        durationMs: 1,
      };
    },
  };
}

type Responder = (request: ChatRequest, model: Model, role: string, callIndex: number) => string;

function wire(strategy: VerifiedCodeStrategy, respond: Responder): ChatRequest[] {
  const calls: ChatRequest[] = [];
  const s = strategy as unknown as Record<string, unknown>;
  s.emitObserverEvent = vi.fn();
  s.getAdapterForModel = vi.fn(async (m: Model) => ({ getName: () => m.provider, calculateCost: () => 0 }));
  s.executeModel = vi.fn(async (_a: unknown, model: Model, request: ChatRequest, role: string): Promise<ModelExecution> => {
    calls.push(request);
    return {
      modelId: model.id,
      modelName: model.name,
      role: role as ModelExecution['role'],
      request,
      response: makeChatResponse(respond(request, model, role, calls.length - 1), model.name),
      cost: 0.01,
      durationMs: 1,
      success: true,
    };
  });
  return calls;
}

const REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'Write add(a, b) in Python returning the sum.' }],
};

function ctx(models: Model[], spec?: ExecutionTestsSpec): OrchestrationContext {
  return { ...makeContext(models), ...(spec ? { executionCheck: spec } : {}) } as OrchestrationContext;
}

describe('VerifiedCodeStrategy', () => {
  it('selects the candidate that passes the tests when the first one fails', async () => {
    const runner = scriptedRunner();
    const strategy = new VerifiedCodeStrategy({ runner, env: {} });
    wire(strategy, (_r, model) => (model.id === 'm0' ? BAD : GOOD));
    const result = await strategy.execute(REQUEST, ctx(pool(), SPEC));

    const content = result.finalResponse.choices[0].message.content as string;
    expect(content).toContain('return a + b');
    const v = result.metadata.execution_verification as Record<string, unknown>;
    expect(v.decision).toBe('verified');
    expect(v.tests_source).toBe('client');
    expect(v.selected).toMatchObject({ model_id: 'm1', round: 0 });
    expect((v.limits as Record<string, unknown>).network).toBe('none');
    const artifacts = result.metadata.consensusArtifacts as { verification: Record<string, unknown> };
    expect(artifacts.verification).toMatchObject({ decision: 'verified', method: 'execution_tests', verifiedModelId: 'm1', source: 'client_tests' });
    expect(runner.runs.every((r) => r.functionName === 'add')).toBe(true);
  });

  it('repairs from the real failures, hiding held-out cases, and selects the repaired candidate', async () => {
    const runner = scriptedRunner();
    const strategy = new VerifiedCodeStrategy({ runner, env: { VERIFIED_CODE_CANDIDATES: '2' } });
    const calls = wire(strategy, (request) => {
      const last = request.messages[request.messages.length - 1];
      return typeof last.content === 'string' && last.content.includes('did not pass') ? GOOD : BAD;
    });
    const result = await strategy.execute(REQUEST, ctx(pool(), SPEC));

    const v = result.metadata.execution_verification as { decision: string; rounds_run: number; held_out_tests: number; selected: { round: number } };
    expect(v.decision).toBe('verified');
    expect(v.rounds_run).toBe(1);
    expect(v.selected.round).toBe(1);
    expect(v.held_out_tests).toBe(2);
    const repairPrompt = calls
      .map((c) => c.messages[c.messages.length - 1].content as string)
      .find((t) => t.includes('did not pass'))!;
    expect(repairPrompt).toContain('<voter_output');
    // Held-out cases are indices 2 and 5: [-1, 1] and [7, 0]; never shown.
    expect(repairPrompt).not.toContain('-1,');
    expect(repairPrompt).toMatch(/further failing case\(s\) are hidden/);
  });

  it('abstains explicitly when no candidate passes', async () => {
    const strategy = new VerifiedCodeStrategy({ runner: scriptedRunner(), env: { VERIFIED_CODE_REPAIR_ROUNDS: '1' } });
    wire(strategy, () => BAD);
    const result = await strategy.execute(REQUEST, ctx(pool(), SPEC));
    const v = result.metadata.execution_verification as Record<string, unknown>;
    expect(v.decision).toBe('abstain');
    expect(v.reason).toBe('no_candidate_passed');
    const artifacts = result.metadata.consensusArtifacts as { verification: Record<string, unknown> };
    expect(artifacts.verification.decision).toBe('abstain');
    expect(artifacts.verification.verifiedModelId).toBeUndefined();
  });

  it('without a usable runner makes one call and claims nothing', async () => {
    const runner = scriptedRunner(false);
    const strategy = new VerifiedCodeStrategy({ runner, env: {} });
    const calls = wire(strategy, () => GOOD);
    const result = await strategy.execute(REQUEST, ctx(pool(), SPEC));
    expect(calls).toHaveLength(1);
    expect(runner.runs).toHaveLength(0);
    expect(result.metadata.execution_verification).toMatchObject({ decision: 'unverified', reason: 'execution_unavailable' });
  });

  it('generates tests, keeps only the cases two models agree on, and verifies with them', async () => {
    const runner = scriptedRunner();
    const strategy = new VerifiedCodeStrategy({ runner, env: {} });
    wire(strategy, (request, _m, role) => {
      if (role === 'decomposer') {
        return JSON.stringify({
          applicable: true,
          language: 'python',
          function_name: 'add',
          tests: [
            { args: [1, 2], expected: 3 },
            { args: [2, 2], expected: 4 },
            { args: [5, 5], expected: 11 }, // wrong: the validator disagrees
            { args: [0, 9], expected: 9 },
          ],
        });
      }
      if (role === 'validator') {
        expect(JSON.stringify(request.messages)).not.toContain('"expected"');
        return '{"expected": [3, 4, 10, 9]}';
      }
      return GOOD;
    });
    const result = await strategy.execute(REQUEST, ctx(pool()));
    const v = result.metadata.execution_verification as Record<string, unknown>;
    expect(v.decision).toBe('verified');
    expect(v.tests_source).toBe('generated');
    expect(v.total_tests).toBe(3);
    expect(v.test_generation).toMatchObject({ proposed: 4, agreed: 3 });
    expect(runner.runs[0].tests).toHaveLength(3);
  });

  it('treats the task as unverified when too few generated cases survive validation', async () => {
    const runner = scriptedRunner();
    const strategy = new VerifiedCodeStrategy({ runner, env: {} });
    wire(strategy, (_r, _m, role) => {
      if (role === 'decomposer') return '{"applicable": true, "function_name": "add", "tests": [{"args": [1, 2], "expected": 3}]}';
      if (role === 'validator') return '{"expected": [3]}';
      return GOOD;
    });
    const result = await strategy.execute(REQUEST, ctx(pool()));
    expect(result.metadata.execution_verification).toMatchObject({ decision: 'unverified', reason: 'no_validated_tests' });
    expect(runner.runs).toHaveLength(0);
  });
});
