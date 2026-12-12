// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type {
  CodeSandbox,
  SandboxRunOptions,
  SandboxRunResult,
  SandboxTestCase,
  SandboxTestResult,
  SupportedLanguage,
} from './code-sandbox';
import { SandboxLanguageUnsupportedError } from './code-sandbox';
import {
  buildInlineHarness,
  buildScriptHarness,
  parseHarnessOutput,
  parseScriptOutput,
} from './sandbox-harness';

interface E2BSandboxConfig {
  apiKey?: string;
  template?: string;
  /** Kept for configuration compatibility. The E2B SDK has no region option, so it is not forwarded. */
  region?: string;
  timeoutMs: number;
}

interface E2BExecutionOutput {
  stdout: string;
  stderr: string;
  executionId?: string;
}

/**
 * The slice of `@e2b/code-interpreter` (2.x) this adapter uses, written against
 * the published type definitions:
 *  - `Sandbox.create(opts)` resolves a sandbox (`opts.template`, `opts.apiKey`,
 *    `opts.timeoutMs` is the sandbox lifetime, `opts.requestTimeoutMs` the API call bound).
 *  - `sandbox.runCode(code, { language, timeoutMs })` resolves an `Execution`.
 *    Everything the script prints is in `execution.logs.stdout` / `.stderr` (arrays of raw
 *    chunks). `execution.text` is only the value of the last expression, NOT stdout.
 *  - `execution.error` carries `{ name, value, traceback }` when the code raised.
 *  - `sandbox.kill()` destroys the sandbox.
 */
interface E2BExecutionLike {
  logs?: { stdout?: string[]; stderr?: string[] };
  error?: { name?: string; value?: string; traceback?: string };
}

interface E2BSandboxLike {
  sandboxId?: string;
  runCode(
    code: string,
    opts?: { language?: string; timeoutMs?: number; requestTimeoutMs?: number }
  ): Promise<E2BExecutionLike>;
  kill(): Promise<unknown>;
}

export interface E2BModuleLike {
  Sandbox?: {
    create(opts?: Record<string, unknown>): Promise<E2BSandboxLike>;
  };
}

export type E2BModuleLoader = () => Promise<E2BModuleLike>;

const E2B_PACKAGE = '@e2b/code-interpreter';

// The specifier is held in a variable on purpose: the SDK is loaded on first use, so a process
// that never executes code never pays for it, and a missing or broken install surfaces as one
// clear per-request error instead of failing the boot.
const defaultLoadE2BModule: E2BModuleLoader = async () =>
  (await import(E2B_PACKAGE)) as E2BModuleLike;

/** Extra lifetime granted to a sandbox beyond the run timeout, so a missed kill() still expires. */
const SANDBOX_LIFETIME_MARGIN_MS = 30_000;

export class E2BSandbox implements CodeSandbox {
  private readonly config: E2BSandboxConfig;
  private readonly loadModule: E2BModuleLoader;

  constructor(config: E2BSandboxConfig, loadModule: E2BModuleLoader = defaultLoadE2BModule) {
    this.config = config;
    this.loadModule = loadModule;
  }

  private ensureConfigured(): string {
    if (!this.config.apiKey || this.config.apiKey.trim().length === 0) {
      throw new Error('E2B sandbox is not configured (missing E2B_API_KEY)');
    }
    return this.config.apiKey;
  }

  private async executePythonOnE2B(
    script: string,
    timeoutMs: number,
    network?: 'none'
  ): Promise<E2BExecutionOutput> {
    const apiKey = this.ensureConfigured();
    let module: E2BModuleLike;
    try {
      module = await this.loadModule();
    } catch (error) {
      throw new Error(
        `E2B is configured (E2B_API_KEY present) but ${E2B_PACKAGE} could not be loaded: ${
          error instanceof Error ? error.message : String(error)
        }. It is a dependency of the api package; check that the image was built from the current lockfile.`
      );
    }
    const SandboxClass = module.Sandbox;
    if (!SandboxClass || typeof SandboxClass.create !== 'function') {
      throw new Error('Unable to initialize E2B SDK: Sandbox.create is not available');
    }

    const createOpts: Record<string, unknown> = {
      apiKey,
      timeoutMs: timeoutMs + SANDBOX_LIFETIME_MARGIN_MS,
    };
    if (this.config.template && this.config.template.trim().length > 0) {
      createOpts.template = this.config.template.trim();
    }
    if (network === 'none') {
      // SDK option (e2b >= 2.x): equivalent to denying all egress.
      createOpts.allowInternetAccess = false;
    }

    const sandbox = await SandboxClass.create(createOpts);
    try {
      if (typeof sandbox?.runCode !== 'function') {
        throw new Error('E2B SDK does not expose runCode for code execution');
      }

      const execution = await sandbox.runCode(script, {
        language: 'python',
        timeoutMs,
      });

      const stdout = Array.isArray(execution?.logs?.stdout) ? execution.logs.stdout.join('') : '';
      let stderr = Array.isArray(execution?.logs?.stderr) ? execution.logs.stderr.join('') : '';
      if (execution?.error) {
        // The script raised before it could print its JSON: keep the reason next to the stderr
        // so the caller sees why the harness produced no output.
        const name = execution.error.name ?? 'Error';
        const value = execution.error.value ?? '';
        stderr = `${stderr}${stderr.length > 0 && !stderr.endsWith('\n') ? '\n' : ''}${name}: ${value}`;
      }
      return {
        stdout,
        stderr,
        executionId: typeof sandbox.sandboxId === 'string' ? sandbox.sandboxId : undefined,
      };
    } finally {
      // Best effort: a failed kill must not replace the execution result or error. The sandbox
      // lifetime set above makes a leaked one expire on its own.
      try {
        await sandbox?.kill?.();
      } catch {
        /* swallowed on purpose */
      }
    }
  }

  async testFunction(
    lang: SupportedLanguage,
    userCode: string,
    functionName: string,
    tests: SandboxTestCase[],
    options: SandboxRunOptions = {}
  ): Promise<SandboxTestResult> {
    if (lang !== 'python') {
      throw new SandboxLanguageUnsupportedError('e2b', lang);
    }

    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const harness = buildInlineHarness(lang, userCode, functionName, tests, { timeoutMs });
    const execution = await this.executePythonOnE2B(harness.script, timeoutMs, options.network);
    const result = parseHarnessOutput(
      lang,
      functionName,
      tests,
      execution.stdout,
      execution.stderr,
      'e2b',
      harness.nonce
    );
    result.metadata = {
      backend: 'e2b',
      fallbackChain: ['e2b'],
      executionId: execution.executionId,
    };
    return result;
  }

  async runScript(
    lang: SupportedLanguage,
    code: string,
    options: SandboxRunOptions = {}
  ): Promise<SandboxRunResult> {
    if (lang !== 'python') {
      throw new SandboxLanguageUnsupportedError('e2b', lang);
    }

    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const harness = buildScriptHarness(lang, code, { timeoutMs });
    const execution = await this.executePythonOnE2B(harness.script, timeoutMs, options.network);
    const result = parseScriptOutput(execution.stdout, execution.stderr, 'e2b', harness.nonce);
    result.metadata = {
      backend: 'e2b',
      fallbackChain: ['e2b'],
      executionId: execution.executionId,
    };
    return result;
  }
}
