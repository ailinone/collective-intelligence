// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Code Execution Service
 *
 * Runs client code, either against test cases (`testFunction`) or as a program
 * (`runScript`), and reports HOW the run ended (`status`) apart from whether the
 * code was right. Delegates to the multi-backend sandbox factory (E2B, Daytona, OpenSandbox).
 * The local process backend is development only: it is used only when NODE_ENV
 * is development or test, and an empty chain fails with SandboxBackendUnavailableError.
 */

import { randomUUID } from 'crypto';
import { logger } from '@/utils/logger';
import { getCodeSandbox } from '@/runtime';
import type {
  SupportedLanguage,
  SandboxTestCase,
  SandboxRunOptions,
  SandboxTestResult,
} from '@/runtime/code-sandbox';
import {
  SandboxBackendUnavailableError,
  SandboxLanguageUnsupportedError,
  isExecutableLanguage,
} from '@/runtime/code-sandbox';
import { resolveMaxCodeExecutionBytes } from '@/core/sandbox/sandbox-policy';
import type { OrchestrationContext } from '@/types';
import {
  emitToolExecutionReceipt,
  isToolExecutionReceiptsEnabled,
  type ToolExecutionReceipt,
} from '@/core/execution/tool-execution-receipt';

const log = logger.child({ service: 'code-execution' });

export interface CodeExecutionOptions {
  code: string;
  language: SupportedLanguage;
  functionName?: string;
  tests?: SandboxTestCase[];
  timeoutMs?: number;
  userContext: OrchestrationContext;
  requestId: string;
}

/**
 * How a run ended, kept apart from whether the code was right:
 *  - `passed`: every test case passed;
 *  - `failed`: the code ran and a test failed, or the program ended with a non-zero exit code;
 *  - `completed`: the program ran and exited 0 (no tests were asked for);
 *  - `timeout`: the wall clock ended the run, which says nothing about the answer;
 *  - `error`: the sandbox or the harness gave no authenticated verdict;
 *  - `unavailable`: no sandbox could take the run, nothing was executed;
 *  - `refused`: the request was not executable (language, size, missing function name).
 * Only `passed` and `completed` set `success`. `timeout`, `error` and `unavailable`
 * are not a statement about the code: callers that score must leave them out of
 * the denominator instead of counting them as wrong.
 */
export type CodeExecutionStatus =
  | 'passed'
  | 'failed'
  | 'completed'
  | 'timeout'
  | 'error'
  | 'unavailable'
  | 'refused';

export interface CodeExecutionResult {
  /** Derived from `status` (`passed` or `completed`), never fixed. */
  success: boolean;
  status: CodeExecutionStatus;
  /** Machine-readable cause for every status other than `passed` and `completed`. */
  reason?: string;
  /** Exit code of a program run; null when it did not end by itself. */
  exitCode?: number | null;
  /** True when stdout or stderr was cut at the capture limit. */
  outputTruncated?: boolean;
  /** Wall time of the call, in milliseconds. */
  durationMs?: number;
  result?: unknown;
  error?: string;
  stdout?: string;
  stderr?: string;
  sandboxBackend?: string;
  sandboxFallbackChain?: string[];
  testResult?: {
    passed: boolean;
    passedCases: number;
    totalCases: number;
    failures: Array<{
      args: unknown[];
      expected: unknown;
      received?: unknown;
      error?: string;
    }>;
  };
  modelUsed?: string;
  provider?: string;
  /**
   * DF-T2/OS-T4 (2026-10-23) — signed execution receipt (hashes only, never
   * content). Present only when TOOL_EXECUTION_RECEIPTS=true AND
   * TOOL_RECEIPT_SECRET is set (fail-closed — see
   * core/execution/tool-execution-receipt.ts).
   */
  executionReceipt?: ToolExecutionReceipt;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

/**
 * Network policy of a run. Denied unless `CODE_EXECUTION_NETWORK=default`
 * (ADR-026: client code never gets egress by default), which also restricts the
 * run to the backends that enforce it (E2B, Daytona).
 */
function networkOption(env: NodeJS.ProcessEnv = process.env): SandboxRunOptions['network'] {
  return (env.CODE_EXECUTION_NETWORK ?? '').trim().toLowerCase() === 'default' ? undefined : 'none';
}

function notRun(
  status: 'refused' | 'unavailable' | 'error',
  reason: string,
  error: string
): CodeExecutionResult {
  return { success: false, status, reason, error };
}

function statusFromTestResult(testResult: SandboxTestResult): CodeExecutionStatus {
  switch (testResult.details.status) {
    case 'passed':
    case 'failed':
    case 'timeout':
    case 'error':
      return testResult.details.status;
    default:
      // A backend that predates statuses: only a clean pass counts as one.
      return testResult.passed ? 'passed' : 'failed';
  }
}

export class CodeExecutionService {
  private sandbox = getCodeSandbox();

  /**
   * DF-T2/OS-T4 (2026-10-23): public entry now wraps the (unchanged)
   * execution below with a signed ToolExecutionReceipt when
   * TOOL_EXECUTION_RECEIPTS is on. Flag OFF (default) ⇒ direct delegation,
   * zero added work. tenantId/runId follow the current propagation:
   * OrchestrationContext.organizationId / .requestId. exitCode is null here
   * because the multi-backend sandbox reports pass/fail + stdout/stderr, not
   * a process exit code; the container-sandbox path
   * (core/sandbox/code-execution.ts) reports REAL exit codes.
   */
  async executeCode(options: CodeExecutionOptions): Promise<CodeExecutionResult> {
    if (!isToolExecutionReceiptsEnabled()) return this.executeCodeInner(options);

    const startedAt = Date.now();
    const result = await this.executeCodeInner(options);
    const { receipt } = emitToolExecutionReceipt({
      executionId: randomUUID(),
      tenantId: options.userContext.organizationId,
      runId: options.userContext.requestId,
      toolName: 'code_interpreter',
      // Dynamic: whichever sandbox-factory backend actually ran (e2b/daytona/local).
      sandboxRuntime: result.sandboxBackend ?? 'unknown',
      input: {
        code: options.code,
        language: options.language,
        functionName: options.functionName,
        tests: options.tests,
      },
      output: {
        success: result.success,
        status: result.status,
        result: result.result,
        stdout: result.stdout,
        stderr: result.stderr,
        testResult: result.testResult,
      },
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      resources: { elapsedMs: Date.now() - startedAt },
    });
    if (receipt) {
      result.executionReceipt = receipt;
      log.info({ toolExecutionReceipt: receipt }, 'Code execution receipt issued');
    }
    return result;
  }

  private async executeCodeInner(options: CodeExecutionOptions): Promise<CodeExecutionResult> {
    const { code, language, functionName, tests, timeoutMs, requestId } = options;
    const started = Date.now();
    const hasTests = Array.isArray(tests) && tests.length > 0;

    log.info(
      { requestId, language, hasTests, hasFunctionName: !!functionName },
      'Code execution started'
    );

    if (!isExecutableLanguage(language)) {
      return notRun(
        'refused',
        'unsupported_language',
        `Language '${String(language)}' cannot be executed. Supported: python, javascript.`
      );
    }
    if (typeof code !== 'string' || code.trim().length === 0) {
      return notRun('refused', 'no_code', 'No code to execute.');
    }
    if (Buffer.byteLength(code, 'utf8') > resolveMaxCodeExecutionBytes()) {
      return notRun('refused', 'source_too_large', 'The code is larger than the execution limit.');
    }
    if (hasTests && (!functionName || !IDENTIFIER.test(functionName))) {
      return notRun(
        'refused',
        'invalid_function_name',
        'Tests need functionName, a plain identifier naming the function to call.'
      );
    }

    const runOptions: SandboxRunOptions = {
      ...(timeoutMs ? { timeoutMs } : {}),
      network: networkOption(),
    };

    try {
      if (hasTests && functionName) {
        const testResult = await this.sandbox.testFunction(
          language,
          code,
          functionName,
          tests,
          runOptions
        );
        const status = statusFromTestResult(testResult);
        return {
          success: status === 'passed',
          status,
          ...(testResult.details.reason ? { reason: testResult.details.reason } : {}),
          ...(testResult.details.outputTruncated ? { outputTruncated: true } : {}),
          durationMs: Date.now() - started,
          sandboxBackend: testResult.metadata?.backend,
          sandboxFallbackChain: testResult.metadata?.fallbackChain,
          testResult: {
            passed: status === 'passed',
            passedCases: testResult.details.passedCases,
            totalCases: testResult.details.totalCases,
            failures: testResult.details.failures.map((f) => ({
              args: f.args,
              expected: f.expected,
              received: f.received,
              error: f.error,
            })),
          },
          stdout: testResult.details.stdout,
          stderr: testResult.details.stderr,
        };
      }

      // No tests: run the program as written and report what it printed and
      // how it ended. `functionName` has nothing to call without tests.
      if (typeof this.sandbox.runScript !== 'function') {
        return notRun('unavailable', 'free_execution_unavailable', 'Code execution is temporarily unavailable.');
      }
      const run = await this.sandbox.runScript(language, code, runOptions);
      const exited = run.status === 'completed';
      const status: CodeExecutionStatus = exited
        ? run.exitCode === 0
          ? 'completed'
          : 'failed'
        : run.status;
      return {
        success: status === 'completed',
        status,
        ...(exited && run.exitCode !== 0 ? { reason: 'non_zero_exit' } : {}),
        ...(!exited && run.reason ? { reason: run.reason } : {}),
        exitCode: run.exitCode,
        ...(run.outputTruncated ? { outputTruncated: true } : {}),
        durationMs: Date.now() - started,
        sandboxBackend: run.metadata?.backend,
        sandboxFallbackChain: run.metadata?.fallbackChain,
        stdout: run.stdout,
        stderr: run.stderr,
      };
    } catch (error: unknown) {
      if (error instanceof SandboxLanguageUnsupportedError) {
        return notRun(
          'refused',
          'unsupported_language',
          `Language '${language}' cannot be executed by the configured sandboxes.`
        );
      }
      if (error instanceof SandboxBackendUnavailableError) {
        // `message` is written for tenants; the operator detail is already in the server log.
        log.error({ requestId, reason: error.code }, 'Code execution unavailable');
        return notRun('unavailable', 'sandbox_unavailable', error.message);
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      log.error({ requestId, error: message }, 'Code execution failed');
      return notRun('error', 'execution_failed', 'Code execution failed.');
    }
  }
}
