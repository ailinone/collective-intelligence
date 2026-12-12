// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

export type SupportedLanguage = 'javascript' | 'typescript' | 'python' | 'java' | 'csharp' | 'go';

/**
 * Languages the sandbox harness can actually run on at least one backend. The
 * wider `SupportedLanguage` union is kept for existing type references, but a
 * request in any other language never reaches a sandbox: it is refused up front
 * instead of failing inside one. (E2B runs Python; Daytona and OpenSandbox run
 * Python and JavaScript.)
 */
export const EXECUTABLE_LANGUAGES = ['python', 'javascript'] as const;
export type ExecutableLanguage = (typeof EXECUTABLE_LANGUAGES)[number];

export function isExecutableLanguage(value: unknown): value is ExecutableLanguage {
  return typeof value === 'string' && (EXECUTABLE_LANGUAGES as readonly string[]).includes(value);
}

export type SandboxBackend = 'e2b' | 'daytona' | 'local' | 'opensandbox';

export interface SandboxTestCase {
  args: unknown[]; // argumentos para a função

  expected: unknown; // valor esperado
}

export interface SandboxRunOptions {
  timeoutMs?: number;
  /**
   * `'none'`: the run must have no network access. Only backends that enforce
   * it at the sandbox level are used (E2B with internet access disabled,
   * Daytona with all network blocked); the others, the local process backend
   * always among them, are skipped, and when none is left the call fails
   * closed with `SandboxBackendUnavailableError`. Unset keeps each backend's
   * own default (unchanged behaviour for existing callers).
   */
  network?: 'none';
}

/** Backends whose adapter enforces `network: 'none'` at the sandbox level. */
export const NETWORK_ISOLATING_BACKENDS: ReadonlySet<SandboxBackend> = new Set<SandboxBackend>([
  'e2b',
  'daytona',
]);

export interface SandboxTestFailure {
  args: unknown[];

  expected: unknown;

  received?: unknown;

  error?: string;
}

/**
 * What happened to a run, kept apart from whether the code was right:
 *  - `passed` / `failed`: the code ran to the end and the tests said so;
 *  - `timeout`: the wall clock ended the run, which says nothing about the answer;
 *  - `error`: the harness gave no authenticated verdict (the sandbox or the
 *    harness itself failed), which is NOT a statement about the code.
 */
export type SandboxRunStatus = 'passed' | 'failed' | 'timeout' | 'error';

export interface SandboxTestResult {
  passed: boolean;

  details: {
    language: SupportedLanguage;

    functionName: string;

    passedCases: number;

    totalCases: number;

    failures: SandboxTestFailure[];

    stdout?: string;

    stderr?: string;

    /** See `SandboxRunStatus`. Absent only on results from backends that predate it. */
    status?: SandboxRunStatus;

    /** Machine-readable cause for `failed`, `timeout` and `error`. */
    reason?: string;

    /** True when stdout or stderr was cut to the capture limit. */
    outputTruncated?: boolean;
  };

  metadata?: {
    backend: SandboxBackend;
    fallbackChain?: SandboxBackend[];
    backendVersion?: string;
    executionId?: string;
  };
}

/** Result of running a program as it is (no test harness): what it printed and how it ended. */
export interface SandboxRunResult {
  /** `completed`: the process ended on its own (check `exitCode`); `timeout`: the wall clock killed it; `error`: no authenticated verdict. */
  status: 'completed' | 'timeout' | 'error';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputTruncated: boolean;
  /** Machine-readable cause for `timeout` and `error`. */
  reason?: string;
  metadata?: {
    backend: SandboxBackend;
    fallbackChain?: SandboxBackend[];
    executionId?: string;
  };
}

/**
 * Raised when no sandbox backend can run a request: the chain is empty, or
 * every backend in it failed, or the only backend left is one that must never
 * run in this environment (`local` in production). Fail closed by
 * construction: callers must surface it and never substitute a host process.
 * `code` is the stable, machine-readable discriminator (the message is for
 * humans and may change).
 *
 * `message` is what a tenant may end up reading: `CodeExecutionService` copies
 * it into the `/v1/code/execute` response. Keep it generic. Operator guidance
 * (env var names, vendor choices, raw per-backend errors) goes in `detail`,
 * which is NOT enumerable, so it never leaks through JSON serialisation or a
 * spread of the error, and is logged server side by whoever throws.
 */
export class SandboxBackendUnavailableError extends Error {
  readonly code = 'sandbox_backend_unavailable' as const;
  declare readonly detail: string | undefined;

  constructor(message: string, detail?: string) {
    super(message);
    this.name = 'SandboxBackendUnavailableError';
    Object.defineProperty(this, 'detail', { value: detail, enumerable: false });
  }
}

/**
 * A backend cannot run this language (for example E2B runs Python only). It is
 * a property of the request, not a failure of the backend, so the fallback chain
 * moves on without counting it against the backend's circuit breaker.
 */
export class SandboxLanguageUnsupportedError extends Error {
  readonly code = 'sandbox_language_unsupported' as const;

  constructor(
    readonly backend: SandboxBackend,
    readonly language: string
  ) {
    super(`The ${backend} sandbox does not run ${language}.`);
    this.name = 'SandboxLanguageUnsupportedError';
  }
}

/**
 * True when the process runs with `NODE_ENV=production`. Case-insensitive and
 * whitespace-tolerant (`"Production "` is production). This is the single
 * definition shared by the sandbox factory and by `LocalProcessSandbox`, so the
 * two guards cannot drift apart.
 *
 * This is NOT the guard for the local process backend: that one is
 * `isLocalSandboxAdmitted` below, which fails closed on every value other
 * than an explicit development or test runtime.
 */
export function isProductionRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

/** NODE_ENV values that explicitly declare a non-production runtime. */
const LOCAL_SANDBOX_RUNTIMES: ReadonlySet<string> = new Set(['development', 'test']);

/**
 * SECURITY (S0-08): whether the local process backend (untrusted code as a
 * child of the API process: same container, same uid, open network) may be
 * used. Shared by the sandbox factory and `LocalProcessSandbox`, so the two
 * guards cannot drift apart.
 *
 * Fails closed: only an explicit `NODE_ENV` of `development` or `test` (case
 * and surrounding whitespace ignored) admits it. Unset, empty, `production`,
 * `prod`, `staging` or any typo is treated as production. Setting
 * `NODE_ENV=development` is the explicit developer opt-in; there is no other.
 */
export function isLocalSandboxAdmitted(env: NodeJS.ProcessEnv = process.env): boolean {
  return LOCAL_SANDBOX_RUNTIMES.has((env.NODE_ENV || '').trim().toLowerCase());
}

export interface CodeSandbox {
  testFunction(
    lang: SupportedLanguage,

    userCode: string,

    functionName: string,

    tests: SandboxTestCase[],

    options?: SandboxRunOptions
  ): Promise<SandboxTestResult>;

  /**
   * Run a program as it is and report what it printed and how it ended. Same
   * isolation rules as `testFunction`. Optional so that doubles written before
   * it existed still satisfy the interface; a caller treats its absence as
   * "free execution unavailable".
   */
  runScript?(
    lang: SupportedLanguage,
    code: string,
    options?: SandboxRunOptions
  ): Promise<SandboxRunResult>;
}
