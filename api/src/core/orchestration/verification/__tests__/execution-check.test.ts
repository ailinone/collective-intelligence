// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-02: the `execution_tests` answer_check kind and the sandbox runner.
 * Execution only through the CodeSandbox abstraction, network refused,
 * default OFF, every failure a verdict (never a crash, never a false pass).
 */
import { describe, it, expect, vi } from 'vitest';
import type { CodeSandbox, SandboxRunOptions, SandboxTestResult } from '@/runtime/code-sandbox';
import { SandboxBackendUnavailableError } from '@/runtime/code-sandbox';
import {
  createSandboxExecutionRunner,
  extractCandidateCode,
  jsonEqual,
  parseExecutionTestsSpec,
  resolveExecutionLimits,
} from '../execution-check';
import { resolveAnswerChecker, resolveExecutionCheck } from '../answer-check-resolver';

const SPEC = {
  kind: 'execution_tests' as const,
  language: 'python' as const,
  function_name: 'add',
  tests: [
    { args: [1, 2], expected: 3 },
    { args: [0, 0], expected: 0 },
  ],
};

function okResult(passedCases: number, total: number, extra: Partial<SandboxTestResult['details']> = {}): SandboxTestResult {
  return {
    passed: passedCases === total,
    details: { language: 'python', functionName: 'add', passedCases, totalCases: total, failures: [], ...extra },
    metadata: { backend: 'e2b', executionId: 'sbx-1' },
  };
}

function fakeSandbox(impl: CodeSandbox['testFunction']): CodeSandbox & { calls: Array<{ options?: SandboxRunOptions; code: string }> } {
  const calls: Array<{ options?: SandboxRunOptions; code: string }> = [];
  return {
    calls,
    testFunction: vi.fn(async (lang, code, fn, tests, options) => {
      calls.push({ options, code });
      return impl(lang, code, fn, tests, options);
    }),
  };
}

const ON = { COLLECTIVE_EXECUTION_VERIFIER_ENABLED: 'true' } as NodeJS.ProcessEnv;

describe('parseExecutionTestsSpec', () => {
  it('accepts a well-formed spec', () => {
    expect(parseExecutionTestsSpec(SPEC)).toMatchObject({ function_name: 'add', tests: SPEC.tests });
  });

  it('refuses a function name that is not a bare identifier (it is interpolated into the harness)', () => {
    for (const bad of ['add(1)', 'x; import os', 'a b', '', '1abc', 'tests', 'json']) {
      expect(parseExecutionTestsSpec({ ...SPEC, function_name: bad })).toBeNull();
    }
  });

  it('refuses unsupported languages, empty or oversized test lists', () => {
    expect(parseExecutionTestsSpec({ ...SPEC, language: 'bash' })).toBeNull();
    expect(parseExecutionTestsSpec({ ...SPEC, tests: [] })).toBeNull();
    expect(
      parseExecutionTestsSpec({ ...SPEC, tests: Array.from({ length: 65 }, () => ({ args: [], expected: 1 })) })
    ).toBeNull();
    expect(parseExecutionTestsSpec({ ...SPEC, tests: [{ args: 'x', expected: 1 }] })).toBeNull();
    expect(parseExecutionTestsSpec({ ...SPEC, tests: [{ args: [1] }] })).toBeNull();
  });

  it('is not a synchronous text predicate; resolveExecutionCheck validates it', () => {
    expect(resolveAnswerChecker(SPEC)).toBeNull();
    expect(resolveExecutionCheck(SPEC)).toMatchObject({ kind: 'execution_tests' });
    expect(resolveExecutionCheck({ kind: 'string_equals', expected: 'x' })).toBeNull();
    expect(resolveExecutionCheck({ ...SPEC, function_name: 'a;b' })).toBeNull();
  });
});

describe('extractCandidateCode', () => {
  it('takes the fenced block that defines the function', () => {
    const text = 'Here:\n```python\nimport math\n```\nand\n```python\ndef add(a, b):\n    return a + b\n```\nDone.';
    expect(extractCandidateCode(text, 'python', 'add')).toBe('def add(a, b):\n    return a + b');
  });
  it('accepts an unfenced reply that defines the function, and nothing otherwise', () => {
    expect(extractCandidateCode('def add(a, b):\n    return a + b', 'python', 'add')).toContain('def add');
    expect(extractCandidateCode('I cannot do that.', 'python', 'add')).toBe('');
  });
  it('handles javascript declarations', () => {
    expect(extractCandidateCode('```js\nconst add = (a, b) => a + b;\n```', 'javascript', 'add')).toContain('const add');
  });
});

describe('createSandboxExecutionRunner', () => {
  it('is OFF by default: nothing reaches the sandbox', async () => {
    const sandbox = fakeSandbox(async () => okResult(2, 2));
    const runner = createSandboxExecutionRunner({ sandbox, env: {} });
    expect(runner.isAvailable()).toBe(false);
    const v = await runner.run({ language: 'python', code: 'def add(a,b): return a+b', functionName: 'add', tests: SPEC.tests });
    expect(v).toMatchObject({ status: 'unavailable', reason: 'execution_verifier_disabled' });
    expect(sandbox.calls).toHaveLength(0);
  });

  it('always requests network isolation and a clamped timeout', async () => {
    const sandbox = fakeSandbox(async () => okResult(2, 2));
    const runner = createSandboxExecutionRunner({
      sandbox,
      env: { ...ON, COLLECTIVE_EXECUTION_VERIFIER_TIMEOUT_MS: '5000' },
    });
    const v = await runner.run({
      language: 'python',
      code: 'def add(a,b): return a+b',
      functionName: 'add',
      tests: SPEC.tests,
      timeoutMs: 999_999,
    });
    expect(v).toMatchObject({ status: 'passed', passedCases: 2, totalCases: 2, backend: 'e2b' });
    expect(sandbox.calls[0].options).toEqual({ timeoutMs: 5000, network: 'none' });
  });

  it('reports a partial pass as failed, bounding failures and output', async () => {
    const sandbox = fakeSandbox(async () =>
      okResult(1, 2, {
        failures: [{ args: [0, 0], expected: 0, received: 'x'.repeat(5000) }],
        stdout: 'o'.repeat(10_000),
      })
    );
    const runner = createSandboxExecutionRunner({ sandbox, env: { ...ON, COLLECTIVE_EXECUTION_VERIFIER_MAX_OUTPUT_CHARS: '300' } });
    const v = await runner.run({ language: 'python', code: 'def add(a,b): return 0', functionName: 'add', tests: SPEC.tests });
    expect(v.status).toBe('failed');
    expect(v.passedCases).toBe(1);
    expect(String(v.failures[0].received).length).toBeLessThan(500);
    expect(v.stdout!.length).toBeLessThan(400);
    expect(v.outputTruncated).toBe(true);
  });

  it('fails closed to unavailable when no isolated backend exists', async () => {
    const sandbox = fakeSandbox(async () => {
      throw new SandboxBackendUnavailableError('No sandbox backend available.');
    });
    const runner = createSandboxExecutionRunner({ sandbox, env: ON });
    const v = await runner.run({ language: 'python', code: 'def add(a,b): return a+b', functionName: 'add', tests: SPEC.tests });
    expect(v).toMatchObject({ status: 'unavailable', reason: 'no_isolated_sandbox', passedCases: 0 });
  });

  it('refuses empty code, bad identifiers and oversized sources before any run', async () => {
    const sandbox = fakeSandbox(async () => okResult(2, 2));
    const runner = createSandboxExecutionRunner({ sandbox, env: ON });
    expect((await runner.run({ language: 'python', code: '  ', functionName: 'add', tests: SPEC.tests })).status).toBe('refused');
    expect((await runner.run({ language: 'python', code: 'x', functionName: 'a;b', tests: SPEC.tests })).status).toBe('refused');
    const huge = 'x'.repeat(resolveExecutionLimits({}).maxSourceBytes + 1);
    expect((await runner.run({ language: 'python', code: huge, functionName: 'add', tests: SPEC.tests })).reason).toBe('source_too_large');
    expect(sandbox.calls).toHaveLength(0);
  });
});

describe('jsonEqual', () => {
  it('compares JSON values structurally, key order ignored', () => {
    expect(jsonEqual({ a: [1, 2], b: 'x' }, { b: 'x', a: [1, 2] })).toBe(true);
    expect(jsonEqual([1, 2], [2, 1])).toBe(false);
    expect(jsonEqual(1, '1')).toBe(false);
  });
});

describe('R1-23: how the sandbox says a run ended', () => {
  const run = (result: SandboxTestResult) =>
    createSandboxExecutionRunner({
      env: ON,
      sandbox: fakeSandbox(async () => result),
    }).run({
      language: 'python',
      code: 'def add(a, b):\n    return a + b',
      functionName: 'add',
      tests: SPEC.tests,
    });

  it('a wall-clock stop is an error verdict (no statement about the code), never failed and never passed', async () => {
    const verdict = await run(okResult(0, 2, { status: 'timeout', reason: 'timeout' }));
    expect(verdict.status).toBe('error');
    expect(verdict.reason).toBe('timeout');
    expect(verdict.passedCases).toBe(0);
  });

  it('a run with no authenticated verdict is an error verdict with the reason', async () => {
    const verdict = await run(okResult(0, 2, { status: 'error', reason: 'no_verdict' }));
    expect(verdict.status).toBe('error');
    expect(verdict.reason).toBe('no_verdict');
  });

  it('a candidate that really failed stays failed, and a pass stays passed (positive controls)', async () => {
    expect((await run(okResult(1, 2, { status: 'failed' }))).status).toBe('failed');
    expect((await run(okResult(2, 2, { status: 'passed' }))).status).toBe('passed');
  });

  it('carries the truncation mark the harness set on the candidate output', async () => {
    const verdict = await run(okResult(2, 2, { status: 'passed', outputTruncated: true, stdout: 'ok' }));
    expect(verdict.outputTruncated).toBe(true);
  });
});
