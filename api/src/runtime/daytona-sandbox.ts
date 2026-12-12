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

interface DaytonaSandboxConfig {
  apiUrl?: string;
  apiKey?: string;
  workspaceImage?: string;
  timeoutMs: number;
}

interface DaytonaExecutionOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * The slice of the official `@daytonaio/sdk` this adapter uses, written against the published
 * type definitions (0.231):
 *  - `new Daytona({ apiKey, apiUrl })`. `apiUrl` is optional (the SDK defaults to the hosted API).
 *  - `daytona.create(params, { timeout })`: `timeout` is in SECONDS and bounds the creation only.
 *    `params.ephemeral: true` makes the sandbox delete itself as soon as it stops, and
 *    `params.autoStopInterval` (minutes) stops one that was leaked.
 *  - `sandbox.process.executeCommand(command, cwd?, env?, timeoutSeconds?)` resolves
 *    `{ exitCode, result, artifacts? }`. `result` is the command output; `artifacts.stdout`
 *    is the stdout alone when the toolbox reports it.
 *  - `sandbox.delete()` destroys the sandbox.
 * The npm package named `daytona-sdk` (no scope) is an unrelated empty placeholder; it is NOT used.
 */
interface DaytonaExecuteResponseLike {
  exitCode?: number;
  result?: string;
  artifacts?: { stdout?: string };
}

interface DaytonaSandboxLike {
  process?: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeoutSeconds?: number
    ): Promise<DaytonaExecuteResponseLike>;
  };
  delete(timeoutSeconds?: number): Promise<unknown>;
}

interface DaytonaClientLike {
  create(
    params?: Record<string, unknown>,
    options?: { timeout?: number }
  ): Promise<DaytonaSandboxLike>;
}

export interface DaytonaModuleLike {
  Daytona?: new (config: { apiKey?: string; apiUrl?: string }) => DaytonaClientLike;
}

export type DaytonaModuleLoader = () => Promise<DaytonaModuleLike>;

const DAYTONA_PACKAGE = '@daytonaio/sdk';

// Loaded on first use, like the E2B adapter: a process that never executes code does not load
// the SDK, and a broken install is one clear per-request error instead of a boot failure.
const defaultLoadDaytonaModule: DaytonaModuleLoader = async () =>
  (await import(DAYTONA_PACKAGE)) as DaytonaModuleLike;

/** A leaked sandbox stops (and, being ephemeral, is deleted) after this many minutes. */
const LEAKED_SANDBOX_AUTO_STOP_MINUTES = 5;

function toSeconds(timeoutMs: number): number {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

export class DaytonaSandbox implements CodeSandbox {
  private readonly config: DaytonaSandboxConfig;
  private readonly loadModule: DaytonaModuleLoader;

  constructor(
    config: DaytonaSandboxConfig,
    loadModule: DaytonaModuleLoader = defaultLoadDaytonaModule
  ) {
    this.config = config;
    this.loadModule = loadModule;
  }

  private ensureConfigured(): { apiUrl?: string; apiKey: string; workspaceImage?: string } {
    if (!this.config.apiKey || this.config.apiKey.trim().length === 0) {
      throw new Error('Daytona sandbox is not configured (missing DAYTONA_API_KEY)');
    }
    return {
      apiUrl: this.config.apiUrl,
      apiKey: this.config.apiKey,
      workspaceImage: this.config.workspaceImage,
    };
  }

  private buildCommand(lang: SupportedLanguage, script: string): string {
    if (lang === 'python') {
      return `python3 - <<'PY'\n${script}\nPY`;
    }
    if (lang === 'javascript' || lang === 'typescript') {
      return `node - <<'NODE'\n${script}\nNODE`;
    }
    throw new SandboxLanguageUnsupportedError('daytona', lang);
  }

  private async executeCommand(
    lang: SupportedLanguage,
    command: string,
    timeoutMs: number,
    network?: 'none'
  ): Promise<DaytonaExecutionOutput> {
    const { apiUrl, apiKey, workspaceImage } = this.ensureConfigured();
    let module: DaytonaModuleLike;
    try {
      module = await this.loadModule();
    } catch (error) {
      throw new Error(
        `Daytona is configured (DAYTONA_API_KEY present) but ${DAYTONA_PACKAGE} could not be loaded: ${
          error instanceof Error ? error.message : String(error)
        }. It is a dependency of the api package; check that the image was built from the current lockfile.`
      );
    }
    const DaytonaCtor = module.Daytona;
    if (typeof DaytonaCtor !== 'function') {
      throw new Error('Unable to initialize Daytona SDK: the Daytona client is not available');
    }

    const client = new DaytonaCtor({
      apiKey,
      ...(apiUrl && apiUrl.trim().length > 0 ? { apiUrl: apiUrl.trim() } : {}),
    });

    const params: Record<string, unknown> = {
      ephemeral: true,
      autoStopInterval: LEAKED_SANDBOX_AUTO_STOP_MINUTES,
    };
    if (network === 'none') {
      // SDK create param: block every outbound connection of the sandbox.
      params.networkBlockAll = true;
    }
    if (workspaceImage && workspaceImage.trim().length > 0) {
      params.image = workspaceImage.trim();
    } else if (lang === 'python' || lang === 'javascript' || lang === 'typescript') {
      params.language = lang;
    }

    const sandbox = await client.create(params, { timeout: toSeconds(timeoutMs) });

    try {
      const processApi = sandbox?.process;
      if (!processApi || typeof processApi.executeCommand !== 'function') {
        throw new Error('Daytona sandbox process API does not expose command execution');
      }

      const raw = await processApi.executeCommand(
        command,
        undefined,
        undefined,
        toSeconds(timeoutMs)
      );

      const result = typeof raw?.result === 'string' ? raw.result : '';
      // Prefer stdout alone, so a warning written to stderr cannot corrupt the JSON the harness
      // prints; fall back to the combined output when the toolbox does not report it.
      const stdout =
        typeof raw?.artifacts?.stdout === 'string' && raw.artifacts.stdout.length > 0
          ? raw.artifacts.stdout
          : result;
      const exitCode = typeof raw?.exitCode === 'number' ? raw.exitCode : 0;

      // The toolbox returns one merged stream: on a failing command it is the error text.
      return { stdout, stderr: exitCode !== 0 ? result : '', exitCode };
    } finally {
      // Best effort: a failed delete must not replace the result or the error. `ephemeral` and
      // the auto-stop interval clean up whatever is left.
      try {
        await sandbox?.delete?.();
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
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    // Language is checked before a sandbox is provisioned.
    this.buildCommand(lang, '');
    const harness = buildInlineHarness(lang, userCode, functionName, tests, { timeoutMs });
    const output = await this.executeCommand(
      lang,
      this.buildCommand(lang, harness.script),
      timeoutMs,
      options.network
    );
    // The harness exits 0 whenever it reports. A command that failed without
    // a verdict is a fault of the sandbox or of the harness, never of the code.
    const result = parseHarnessOutput(
      lang,
      functionName,
      tests,
      output.stdout,
      output.stderr,
      'daytona',
      harness.nonce
    );
    if (result.details.status === 'error' && output.exitCode !== 0) {
      result.details.reason = `command_exit_${output.exitCode}`;
    }
    return result;
  }

  async runScript(
    lang: SupportedLanguage,
    code: string,
    options: SandboxRunOptions = {}
  ): Promise<SandboxRunResult> {
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    this.buildCommand(lang, '');
    const harness = buildScriptHarness(lang, code, { timeoutMs });
    const output = await this.executeCommand(
      lang,
      this.buildCommand(lang, harness.script),
      timeoutMs,
      options.network
    );
    const result = parseScriptOutput(output.stdout, output.stderr, 'daytona', harness.nonce);
    if (result.status === 'error' && output.exitCode !== 0) {
      result.reason = `command_exit_${output.exitCode}`;
    }
    return result;
  }
}
