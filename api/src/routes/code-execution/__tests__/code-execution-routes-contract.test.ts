// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-23: the /v1/code/execute contract. The response carries what the run
 * printed (the old schema dropped stdout, stderr and the test result), the
 * languages offered are the ones the sandbox can run, and a run that did not
 * happen is an error status, not `200 success:false`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { CodeExecutionResult } from '@/services/code-execution-service';

const mocks = vi.hoisted(() => ({ executeCode: vi.fn() }));

vi.mock('@/middleware/auth-middleware', () => ({ authenticate: async () => {} }));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => {},
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => {},
}));
vi.mock('@/utils/orchestration-context', () => ({ createOrchestrationContext: () => ({}) }));
vi.mock('@/services/code-execution-service', () => ({
  CodeExecutionService: class {
    executeCode = mocks.executeCode;
  },
}));

import { registerCodeExecutionRoutes } from '../code-execution-routes';

let app: FastifyInstance;

async function post(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/v1/code/execute', payload });
}

const COMPLETED: CodeExecutionResult = {
  success: true,
  status: 'completed',
  exitCode: 0,
  stdout: '2\n',
  stderr: '',
  durationMs: 41,
  sandboxBackend: 'e2b',
  sandboxFallbackChain: ['e2b'],
};

describe('POST /v1/code/execute', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env.CODE_EXECUTE_ERROR_STATUS_ENABLED;
    mocks.executeCode.mockResolvedValue(COMPLETED);
    app = Fastify({ logger: false });
    await registerCodeExecutionRoutes(app);
    await app.ready();
  });

  it('returns what the program printed, the exit code and how the run ended (positive control)', async () => {
    const res = await post({ code: 'print(1+1)', language: 'python' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      success: true,
      status: 'completed',
      stdout: '2\n',
      output: '2\n',
      exitCode: 0,
      sandboxBackend: 'e2b',
      executionTime: 41,
    });
  });

  it('returns the test result instead of dropping it', async () => {
    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'failed',
      reason: 'tests_failed',
      testResult: {
        passed: false,
        passedCases: 1,
        totalCases: 2,
        failures: [{ args: [2, 2], expected: 4, received: 5 }],
      },
    });
    const res = await post({ code: 'x', language: 'python', functionName: 'add', tests: [] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      success: false,
      status: 'failed',
      testsPassed: 1,
      testsTotal: 2,
      testResult: { failures: [{ expected: 4, received: 5 }] },
    });
  });

  it('a timeout is an outcome of the code: 200 with status timeout and success false', async () => {
    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'timeout',
      reason: 'timeout',
      exitCode: null,
    });
    const res = await post({ code: 'while True: pass', language: 'python' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: false, status: 'timeout' });
  });

  it('an unavailable sandbox is a 503 with Retry-After, not a failed run', async () => {
    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'unavailable',
      reason: 'sandbox_unavailable',
      error: 'Code execution is temporarily unavailable.',
    });
    const res = await post({ code: 'print(1)', language: 'python' });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json()).toMatchObject({
      success: false,
      status: 'unavailable',
      error: { code: 'sandbox_unavailable' },
    });
  });

  it('a sandbox fault is a 502 and a refused request a 400', async () => {
    mocks.executeCode.mockResolvedValueOnce({
      success: false,
      status: 'error',
      reason: 'execution_failed',
      error: 'Code execution failed.',
    });
    expect((await post({ code: 'print(1)', language: 'python' })).statusCode).toBe(502);

    mocks.executeCode.mockResolvedValueOnce({
      success: false,
      status: 'refused',
      reason: 'source_too_large',
      error: 'The code is larger than the execution limit.',
    });
    const refused = await post({ code: 'print(1)', language: 'python' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatchObject({
      type: 'invalid_request_error',
      code: 'source_too_large',
    });
  });

  it('CODE_EXECUTE_ERROR_STATUS_ENABLED=false restores the previous 200 for unavailable runs', async () => {
    process.env.CODE_EXECUTE_ERROR_STATUS_ENABLED = 'false';
    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'unavailable',
      reason: 'sandbox_unavailable',
      error: 'Code execution is temporarily unavailable.',
    });
    const res = await post({ code: 'print(1)', language: 'python' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ success: false, status: 'unavailable' });
  });

  it.each(['typescript', 'java', 'csharp', 'go', 'rust'])(
    'does not offer %s: the harness cannot run it, so it is a 400 before the service is called',
    async (language) => {
      const res = await post({ code: 'x', language });
      expect(res.statusCode).toBe(400);
      expect(mocks.executeCode).not.toHaveBeenCalled();
    }
  );

  it('does not retry a run: the service is called once even when it fails', async () => {
    mocks.executeCode.mockRejectedValue(new Error('boom'));
    await post({ code: 'print(1)', language: 'python' });
    expect(mocks.executeCode).toHaveBeenCalledTimes(1);
  });
});
