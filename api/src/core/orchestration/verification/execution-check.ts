// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Verification by execution: run a candidate's code against tests in an
 * isolated sandbox and report an objective verdict.
 *
 * The other `answer_check` kinds (answer-check-resolver.ts) are synchronous
 * predicates over an answer's text. For code, the property that matters is
 * whether the code runs and passes its tests, which no text predicate can
 * establish. This module adds:
 *
 *   - `execution_tests`, a serializable `answer_check` kind carrying the
 *     function name, the language and `{args, expected}` test vectors (the
 *     same shape the experiment runner's `codeTest` uses);
 *   - `ExecutionRunner`, the seam the `verified-code` strategy executes
 *     through, with one production implementation that calls the existing
 *     sandbox abstraction (`CodeSandbox` from `@/runtime`: E2B, Daytona or
 *     OpenSandbox behind `MultiBackendSandbox`).
 *
 * WHERE CODE RUNS. Only in a remote sandbox that enforces "no network". The
 * runner always asks for `network: 'none'`; `MultiBackendSandbox` then skips
 * every backend that cannot enforce it, which always includes the local
 * process backend (a child of the API process, on the API host, with the
 * API's network). So client code is never executed in the API process nor on
 * the host, in any environment: with no remote backend configured the
 * verdict is `unavailable` and the strategy answers without claiming any
 * verification. There is no flag that admits the local backend here.
 *
 * GATED. `COLLECTIVE_EXECUTION_VERIFIER_ENABLED=true` arms execution (default
 * OFF, like every surface that runs tenant code: ADR-024 / ADR-026). Off, the
 * runner reports `unavailable` without touching the sandbox.
 *
 * LIMITS (read per call, clamped):
 *   COLLECTIVE_EXECUTION_VERIFIER_TIMEOUT_MS      default 10000, [1000, 60000] per run
 *   COLLECTIVE_EXECUTION_VERIFIER_MAX_OUTPUT_CHARS default 4000,  [256, 64000] stdout/stderr kept
 *   CODE_EXECUTION_MAX_SOURCE_BYTES               shared with ADR-026, candidate size ceiling
 * Memory and CPU are the backend's own limits (E2B template, Daytona image,
 * OPENSANDBOX_MEMORY_LIMIT/CPU_LIMIT); network is refused by construction.
 */

import { logger } from '@/utils/logger';
import type { CodeSandbox, SandboxTestResult } from '@/runtime/code-sandbox';
import { SandboxBackendUnavailableError } from '@/runtime/code-sandbox';
import { resolveMaxCodeExecutionBytes } from '@/core/sandbox/sandbox-policy';

const log = logger.child({ component: 'execution-check' });

export type ExecutionLanguage = 'python' | 'javascript';

export interface ExecutionTestCase {
  readonly args: readonly unknown[];
  readonly expected: unknown;
}

/** Serializable `answer_check` kind: run the candidate against these tests. */
export interface ExecutionTestsSpec {
  readonly kind: 'execution_tests';
  readonly language: ExecutionLanguage;
  /** Name of the function the candidate must define. A plain identifier. */
  readonly function_name: string;
  readonly tests: readonly ExecutionTestCase[];
  /** Per-run wall clock, clamped to the verifier's ceiling. */
  readonly timeout_ms?: number;
}

export const EXECUTION_TESTS_MAX_CASES = 64;
export const EXECUTION_TESTS_MAX_SERIALIZED_CHARS = 64_000;

/**
 * The harness interpolates the function name into the script it runs, so it
 * must be a bare identifier: anything else is refused, never escaped.
 */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(['json', 'tests', 'results', 't', 'received', 'e', 'print', 'console']);

export function isExecutionVerifierEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COLLECTIVE_EXECUTION_VERIFIER_ENABLED === 'true';
}

function clampEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export interface ExecutionLimits {
  readonly timeoutMs: number;
  readonly maxOutputChars: number;
  readonly maxSourceBytes: number;
  readonly network: 'none';
}

export function resolveExecutionLimits(
  env: NodeJS.ProcessEnv = process.env,
  requestedTimeoutMs?: number
): ExecutionLimits {
  const ceiling = clampEnv(env, 'COLLECTIVE_EXECUTION_VERIFIER_TIMEOUT_MS', 10_000, 1_000, 60_000);
  const requested =
    typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.max(1_000, Math.floor(requestedTimeoutMs))
      : ceiling;
  return {
    timeoutMs: Math.min(ceiling, requested),
    maxOutputChars: clampEnv(env, 'COLLECTIVE_EXECUTION_VERIFIER_MAX_OUTPUT_CHARS', 4_000, 256, 64_000),
    maxSourceBytes: resolveMaxCodeExecutionBytes(),
    network: 'none',
  };
}

/**
 * Validate a caller-supplied (or generated) spec. Returns null for anything
 * structurally invalid: an unverifiable task, never a crash and never a pass.
 */
export function parseExecutionTestsSpec(raw: unknown): ExecutionTestsSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const spec = raw as Record<string, unknown>;
  if (spec.kind !== 'execution_tests') return null;
  const language = spec.language;
  if (language !== 'python' && language !== 'javascript') return null;
  const fn = spec.function_name;
  if (typeof fn !== 'string' || !IDENTIFIER.test(fn) || RESERVED.has(fn)) return null;
  const tests = spec.tests;
  if (!Array.isArray(tests) || tests.length === 0 || tests.length > EXECUTION_TESTS_MAX_CASES) return null;
  const normalized: ExecutionTestCase[] = [];
  for (const t of tests) {
    if (!t || typeof t !== 'object') return null;
    const args = (t as Record<string, unknown>).args;
    if (!Array.isArray(args)) return null;
    if (!('expected' in (t as Record<string, unknown>))) return null;
    normalized.push({ args, expected: (t as Record<string, unknown>).expected });
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(normalized);
  } catch {
    return null;
  }
  if (typeof serialized !== 'string' || serialized.length > EXECUTION_TESTS_MAX_SERIALIZED_CHARS) return null;
  // Round-trip so only JSON values (what the harness can carry) remain.
  const roundTripped = JSON.parse(serialized) as ExecutionTestCase[];
  const timeout = spec.timeout_ms;
  return {
    kind: 'execution_tests',
    language,
    function_name: fn,
    tests: roundTripped,
    ...(typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? { timeout_ms: timeout } : {}),
  };
}

export type ExecutionVerdictStatus =
  /** Every test case passed. */
  | 'passed'
  /** The code ran and at least one case failed (or the harness produced no result). */
  | 'failed'
  /** The run itself failed (backend error, no authenticated verdict, wall clock). Not a statement about the code. */
  | 'error'
  /** Nothing was executed: verifier off, or no sandbox able to enforce isolation. */
  | 'unavailable'
  /** Refused before execution (no code found, source over the size ceiling). */
  | 'refused';

export interface ExecutionFailure {
  readonly args: unknown;
  readonly expected: unknown;
  readonly received?: unknown;
  readonly error?: string;
}

export interface ExecutionVerdict {
  readonly status: ExecutionVerdictStatus;
  readonly passedCases: number;
  readonly totalCases: number;
  /** First failures, bounded (args/expected/received/error), for repair and the trace. */
  readonly failures: readonly ExecutionFailure[];
  readonly stdout?: string;
  readonly stderr?: string;
  readonly outputTruncated?: boolean;
  readonly backend?: string;
  readonly executionId?: string;
  readonly durationMs: number;
  /** Machine-readable reason for `error` / `unavailable` / `refused`. */
  readonly reason?: string;
}

export interface ExecutionRunInput {
  readonly language: ExecutionLanguage;
  readonly code: string;
  readonly functionName: string;
  readonly tests: readonly ExecutionTestCase[];
  readonly timeoutMs?: number;
  readonly requestId?: string;
}

export interface ExecutionRunner {
  /** Cheap check, no execution: false when runs would come back `unavailable`. */
  isAvailable(): boolean;
  run(input: ExecutionRunInput): Promise<ExecutionVerdict>;
}

const MAX_FAILURES_KEPT = 5;
const MAX_FAILURE_FIELD_CHARS = 400;

function boundValue(value: unknown): unknown {
  let text: string;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (typeof text !== 'string') return value;
  if (text.length <= MAX_FAILURE_FIELD_CHARS) return value;
  return `${text.slice(0, MAX_FAILURE_FIELD_CHARS)}… [truncated]`;
}

function truncateOutput(text: string | undefined, max: number): { text?: string; truncated: boolean } {
  if (typeof text !== 'string' || text.length === 0) return { truncated: false };
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n[… ${text.length - max} more characters truncated …]`, truncated: true };
}

/** Map a sandbox result onto a verdict, bounding everything that is kept. */
export function verdictFromSandboxResult(
  result: SandboxTestResult,
  totalCases: number,
  durationMs: number,
  maxOutputChars: number
): ExecutionVerdict {
  const details = result.details;
  const passedCases = Math.max(0, Math.min(totalCases, Number(details?.passedCases) || 0));
  const allPassed = result.passed === true && totalCases > 0 && passedCases === totalCases;
  // The sandbox says how the run ended. A wall-clock stop or a run that gave no
  // authenticated verdict says nothing about the candidate, so it is an `error`
  // verdict (which callers leave out of any "wrong" count), never `failed`.
  const sandboxStatus = details?.status;
  const notAVerdict = sandboxStatus === 'timeout' || sandboxStatus === 'error';
  const stdout = truncateOutput(details?.stdout, maxOutputChars);
  const stderr = truncateOutput(details?.stderr, maxOutputChars);
  const failures = (Array.isArray(details?.failures) ? details.failures : [])
    .slice(0, MAX_FAILURES_KEPT)
    .map((f) => ({
      args: boundValue(f.args),
      expected: boundValue(f.expected),
      ...(f.received !== undefined ? { received: boundValue(f.received) } : {}),
      ...(f.error ? { error: String(boundValue(f.error)) } : {}),
    }));
  return {
    status: notAVerdict ? 'error' : allPassed ? 'passed' : 'failed',
    passedCases: notAVerdict ? 0 : allPassed ? totalCases : passedCases,
    totalCases,
    failures,
    ...(notAVerdict ? { reason: details?.reason ?? sandboxStatus } : {}),
    ...(stdout.text ? { stdout: stdout.text } : {}),
    ...(stderr.text ? { stderr: stderr.text } : {}),
    ...(stdout.truncated || stderr.truncated || details?.outputTruncated
      ? { outputTruncated: true }
      : {}),
    ...(result.metadata?.backend ? { backend: result.metadata.backend } : {}),
    ...(result.metadata?.executionId ? { executionId: result.metadata.executionId } : {}),
    durationMs,
  };
}

function notRun(status: 'unavailable' | 'refused' | 'error', reason: string, totalCases: number): ExecutionVerdict {
  return { status, passedCases: 0, totalCases, failures: [], durationMs: 0, reason };
}

export interface SandboxExecutionRunnerOptions {
  /** Defaults to the process-wide sandbox (`getCodeSandbox()`), resolved lazily. */
  sandbox?: CodeSandbox;
  env?: NodeJS.ProcessEnv;
}

/**
 * The production runner: the shared sandbox abstraction, isolation required.
 * The sandbox enforces the wall clock; a host-side race adds a margin so a
 * backend that never answers cannot hold the request forever.
 */
export function createSandboxExecutionRunner(options: SandboxExecutionRunnerOptions = {}): ExecutionRunner {
  const env = options.env ?? process.env;
  let sandbox: CodeSandbox | undefined = options.sandbox;
  const resolveSandbox = async (): Promise<CodeSandbox> => {
    if (sandbox) return sandbox;
    const { getCodeSandbox } = await import('@/runtime');
    sandbox = getCodeSandbox();
    return sandbox;
  };

  return {
    isAvailable: () => isExecutionVerifierEnabled(env),
    async run(input: ExecutionRunInput): Promise<ExecutionVerdict> {
      const total = input.tests.length;
      if (!isExecutionVerifierEnabled(env)) return notRun('unavailable', 'execution_verifier_disabled', total);
      if (!IDENTIFIER.test(input.functionName) || RESERVED.has(input.functionName)) {
        return notRun('refused', 'invalid_function_name', total);
      }
      if (typeof input.code !== 'string' || input.code.trim().length === 0) {
        return notRun('refused', 'no_code', total);
      }
      const limits = resolveExecutionLimits(env, input.timeoutMs);
      if (Buffer.byteLength(input.code, 'utf8') > limits.maxSourceBytes) {
        return notRun('refused', 'source_too_large', total);
      }
      const started = Date.now();
      let timer: NodeJS.Timeout | undefined;
      try {
        const box = await resolveSandbox();
        const run = box.testFunction(input.language, input.code, input.functionName, [...input.tests].map((t) => ({
          args: [...t.args],
          expected: t.expected,
        })), { timeoutMs: limits.timeoutMs, network: limits.network });
        const guard = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('execution_wall_clock_exceeded')),
            limits.timeoutMs + 15_000
          );
        });
        const result = await Promise.race([run, guard]);
        return verdictFromSandboxResult(result, total, Date.now() - started, limits.maxOutputChars);
      } catch (error) {
        if (error instanceof SandboxBackendUnavailableError) {
          log.warn(
            { requestId: input.requestId, event: 'execution_verifier_unavailable' },
            'No sandbox able to run isolated code; verification skipped'
          );
          return notRun('unavailable', 'no_isolated_sandbox', total);
        }
        const message = error instanceof Error ? error.message : String(error);
        log.warn({ requestId: input.requestId, error: message }, 'Execution verifier run failed');
        return {
          ...notRun('error', message.slice(0, 200), total),
          durationMs: Date.now() - started,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

// ── Candidate code extraction ─────────────────────────────────────────────

const FENCE = /```([A-Za-z0-9_+-]*)[^\n]*\n([\s\S]*?)```/g;
const LANGUAGE_TAGS: Record<ExecutionLanguage, readonly string[]> = {
  python: ['python', 'py', 'python3'],
  javascript: ['javascript', 'js', 'node', 'mjs', 'cjs'],
};

function definesFunction(code: string, language: ExecutionLanguage, fn: string): boolean {
  const name = fn.replace(/[$]/g, '\\$');
  const pattern =
    language === 'python'
      ? new RegExp(`(^|\\n)\\s*(async\\s+)?def\\s+${name}\\s*\\(`)
      : new RegExp(`(function\\s+${name}\\s*\\(|(const|let|var)\\s+${name}\\s*=)`);
  return pattern.test(code);
}

/**
 * The code a candidate answer proposes: the fenced block that defines the
 * function (preferring blocks tagged with the language), else the longest
 * block, else the whole reply when it has no fences. Empty string when the
 * reply has nothing that could define the function.
 */
export function extractCandidateCode(text: string, language: ExecutionLanguage, functionName: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const blocks: Array<{ tag: string; code: string }> = [];
  for (const match of text.matchAll(FENCE)) {
    blocks.push({ tag: (match[1] || '').toLowerCase(), code: match[2] });
  }
  if (blocks.length === 0) return definesFunction(text, language, functionName) ? text.trim() : '';
  const tagged = blocks.filter((b) => b.tag === '' || LANGUAGE_TAGS[language].includes(b.tag));
  const pool = tagged.length > 0 ? tagged : blocks;
  const defining = pool.filter((b) => definesFunction(b.code, language, functionName));
  if (defining.length > 0) return defining[defining.length - 1].code.trim();
  const longest = pool.reduce((a, b) => (b.code.length > a.code.length ? b : a));
  return definesFunction(longest.code, language, functionName) ? longest.code.trim() : '';
}

/** Deep JSON equality, used to validate generated tests across two models. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  try {
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
