// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-23: the verdict of a code run keeps four things apart that used to be one
 * `success: true`: the code was right, the code was wrong, the run hit the wall
 * clock, and no sandbox could take the run. Only the first is a pass.
 *
 * The sandbox is replaced by a fake with the contract of `CodeSandbox`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SandboxRunOptions,
  SandboxRunResult,
  SandboxTestResult,
} from '@/runtime/code-sandbox';
import {
  SandboxBackendUnavailableError,
  SandboxLanguageUnsupportedError,
} from '@/runtime/code-sandbox';

const fake = vi.hoisted(() => ({
  testFunction: vi.fn(),
  runScript: vi.fn(),
  withRunScript: true,
}));

vi.mock('@/runtime', () => ({
  getCodeSandbox: () => ({
    testFunction: (...args: unknown[]) => fake.testFunction(...args),
    ...(fake.withRunScript ? { runScript: (...args: unknown[]) => fake.runScript(...args) } : {}),
  }),
}));

import { CodeExecutionService } from '../code-execution-service';

const CONTEXT = { requestId: 'req-1', organizationId: 'org-1' } as never;

function run(
  service: CodeExecutionService,
  overrides: Partial<Parameters<CodeExecutionService['executeCode']>[0]> = {}
) {
  return service.executeCode({
    code: 'print(1 + 1)',
    language: 'python',
    userContext: CONTEXT,
    requestId: 'req-1',
    ...overrides,
  });
}

function script(partial: Partial<SandboxRunResult>): SandboxRunResult {
  return {
    status: 'completed',
    exitCode: 0,
    stdout: '',
    stderr: '',
    outputTruncated: false,
    metadata: { backend: 'e2b', fallbackChain: ['e2b'] },
    ...partial,
  };
}

function tested(
  status: 'passed' | 'failed' | 'timeout' | 'error',
  extra: Partial<SandboxTestResult['details']> = {}
): SandboxTestResult {
  const passed = status === 'passed';
  return {
    passed,
    details: {
      language: 'python',
      functionName: 'add',
      passedCases: passed ? 2 : 0,
      totalCases: 2,
      failures: [],
      status,
      ...extra,
    },
    metadata: { backend: 'daytona', fallbackChain: ['e2b', 'daytona'] },
  };
}

const TESTS = [
  { args: [1, 2], expected: 3 },
  { args: [2, 2], expected: 4 },
];

describe('CodeExecutionService verdicts', () => {
  beforeEach(() => {
    fake.testFunction.mockReset();
    fake.runScript.mockReset();
    fake.withRunScript = true;
    delete process.env.CODE_EXECUTION_NETWORK;
  });
  afterEach(() => {
    delete process.env.CODE_EXECUTION_NETWORK;
  });

  describe('free execution', () => {
    it('print(1+1) returns 2, a success derived from a completed run with exit code 0', async () => {
      fake.runScript.mockResolvedValue(script({ stdout: '2\n' }));
      const result = await run(new CodeExecutionService());
      expect(result).toMatchObject({
        success: true,
        status: 'completed',
        stdout: '2\n',
        exitCode: 0,
        sandboxBackend: 'e2b',
      });
      expect(fake.runScript).toHaveBeenCalledTimes(1);
      expect(fake.testFunction).not.toHaveBeenCalled();
    });

    it('a program that exits non-zero is a failure with its exit code and stderr, not a success', async () => {
      fake.runScript.mockResolvedValue(
        script({ exitCode: 1, stderr: 'Traceback ... ValueError: bad' })
      );
      const result = await run(new CodeExecutionService(), { code: 'raise ValueError("bad")' });
      expect(result).toMatchObject({
        success: false,
        status: 'failed',
        reason: 'non_zero_exit',
        exitCode: 1,
      });
      expect(result.stderr).toMatch(/ValueError/);
    });

    it('a run that hit the wall clock is a timeout, with no exit code and no success', async () => {
      fake.runScript.mockResolvedValue(
        script({ status: 'timeout', exitCode: null, reason: 'timeout' })
      );
      const result = await run(new CodeExecutionService(), { code: 'while True: pass' });
      expect(result).toMatchObject({ success: false, status: 'timeout', reason: 'timeout' });
      expect(result.exitCode).toBeNull();
    });

    it('a run with no authenticated verdict is an error, not a failed program', async () => {
      fake.runScript.mockResolvedValue(
        script({ status: 'error', exitCode: null, reason: 'no_verdict' })
      );
      const result = await run(new CodeExecutionService());
      expect(result).toMatchObject({ success: false, status: 'error', reason: 'no_verdict' });
    });

    it('marks output that was cut', async () => {
      fake.runScript.mockResolvedValue(script({ stdout: 'x'.repeat(10), outputTruncated: true }));
      const result = await run(new CodeExecutionService());
      expect(result.outputTruncated).toBe(true);
      expect(result.success).toBe(true);
    });

    it('functionName without tests runs the program: nothing is called, nothing is reported as verified', async () => {
      fake.runScript.mockResolvedValue(script({ stdout: '' }));
      const result = await run(new CodeExecutionService(), { functionName: 'add' });
      expect(fake.testFunction).not.toHaveBeenCalled();
      expect(result.testResult).toBeUndefined();
      expect(result.status).toBe('completed');
    });

    it('without free execution support in the sandbox it is unavailable, not a failure', async () => {
      fake.withRunScript = false;
      const result = await run(new CodeExecutionService());
      expect(result).toMatchObject({ success: false, status: 'unavailable' });
    });
  });

  describe('infrastructure is not a verdict on the code', () => {
    it('no backend able to take the run is `unavailable` (nothing was executed)', async () => {
      fake.runScript.mockRejectedValue(
        new SandboxBackendUnavailableError('No sandbox backend available. Code execution is temporarily unavailable.', 'detail for the operator')
      );
      const result = await run(new CodeExecutionService());
      expect(result).toMatchObject({
        success: false,
        status: 'unavailable',
        reason: 'sandbox_unavailable',
      });
      expect(result.error).not.toMatch(/operator/);
    });

    it('the same holds for a test run', async () => {
      fake.testFunction.mockRejectedValue(new SandboxBackendUnavailableError('down'));
      const result = await run(new CodeExecutionService(), {
        code: 'def add(a, b): return a + b',
        functionName: 'add',
        tests: TESTS,
      });
      expect(result.status).toBe('unavailable');
      expect(result.success).toBe(false);
      expect(result.testResult).toBeUndefined();
    });

    it('an unexpected exception is an `error` with a generic message, never the raw text', async () => {
      fake.runScript.mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:443 token=abc'));
      const result = await run(new CodeExecutionService());
      expect(result.status).toBe('error');
      expect(result.error).toBe('Code execution failed.');
    });

    it('a language no backend can run is refused, not reported as an outage', async () => {
      fake.runScript.mockRejectedValue(new SandboxLanguageUnsupportedError('e2b', 'javascript'));
      const result = await run(new CodeExecutionService(), { language: 'javascript' });
      expect(result).toMatchObject({ status: 'refused', reason: 'unsupported_language' });
    });
  });

  describe('test runs', () => {
    const request = {
      code: 'def add(a, b): return a + b',
      functionName: 'add',
      tests: TESTS,
    };

    it('passed is the only success', async () => {
      fake.testFunction.mockResolvedValue(tested('passed'));
      const result = await run(new CodeExecutionService(), request);
      expect(result).toMatchObject({
        success: true,
        status: 'passed',
        testResult: { passed: true, passedCases: 2, totalCases: 2 },
        sandboxBackend: 'daytona',
      });
    });

    it('failed keeps the failing cases and is not a success', async () => {
      fake.testFunction.mockResolvedValue(
        tested('failed', {
          passedCases: 1,
          failures: [{ args: [2, 2], expected: 4, received: 5 }],
          reason: 'tests_failed',
        })
      );
      const result = await run(new CodeExecutionService(), request);
      expect(result).toMatchObject({ success: false, status: 'failed', reason: 'tests_failed' });
      expect(result.testResult?.failures[0]).toMatchObject({ expected: 4, received: 5 });
    });

    it.each(['timeout', 'error'] as const)(
      '%s is passed through as that status, never as failed or passed',
      async (status) => {
        fake.testFunction.mockResolvedValue(tested(status, { reason: status }));
        const result = await run(new CodeExecutionService(), request);
        expect(result.status).toBe(status);
        expect(result.success).toBe(false);
      }
    );

    it('a backend result without a status (older backend) counts as a pass only when it passed', async () => {
      const legacy = tested('passed');
      delete legacy.details.status;
      fake.testFunction.mockResolvedValue(legacy);
      expect((await run(new CodeExecutionService(), request)).status).toBe('passed');
      const legacyFailed = tested('failed');
      delete legacyFailed.details.status;
      fake.testFunction.mockResolvedValue(legacyFailed);
      expect((await run(new CodeExecutionService(), request)).status).toBe('failed');
    });

    it('tests without a usable function name are refused before any sandbox call', async () => {
      for (const functionName of [undefined, '', 'add; process.exit()', '1abc']) {
        const result = await run(new CodeExecutionService(), { ...request, functionName });
        expect(result).toMatchObject({ status: 'refused', reason: 'invalid_function_name' });
      }
      expect(fake.testFunction).not.toHaveBeenCalled();
    });
  });

  describe('refusals and limits', () => {
    it.each(['typescript', 'java', 'csharp', 'go'] as const)(
      'refuses %s: the harness cannot run it',
      async (language) => {
        const result = await run(new CodeExecutionService(), { language });
        expect(result).toMatchObject({ status: 'refused', reason: 'unsupported_language' });
        expect(fake.runScript).not.toHaveBeenCalled();
      }
    );

    it('refuses empty code and code above the size limit', async () => {
      expect((await run(new CodeExecutionService(), { code: '   ' })).reason).toBe('no_code');
      const big = 'x'.repeat(2_000_001);
      expect((await run(new CodeExecutionService(), { code: big })).reason).toBe('source_too_large');
      expect(fake.runScript).not.toHaveBeenCalled();
    });

    it('asks for no network by default, and only CODE_EXECUTION_NETWORK=default lifts it', async () => {
      fake.runScript.mockResolvedValue(script({}));
      await run(new CodeExecutionService());
      expect((fake.runScript.mock.calls[0][2] as SandboxRunOptions).network).toBe('none');

      process.env.CODE_EXECUTION_NETWORK = 'default';
      await run(new CodeExecutionService());
      expect((fake.runScript.mock.calls[1][2] as SandboxRunOptions).network).toBeUndefined();
    });

    it('passes the requested timeout to the sandbox', async () => {
      fake.runScript.mockResolvedValue(script({}));
      await run(new CodeExecutionService(), { timeoutMs: 7_000 });
      expect((fake.runScript.mock.calls[0][2] as SandboxRunOptions).timeoutMs).toBe(7_000);
    });
  });
});
