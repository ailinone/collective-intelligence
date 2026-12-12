// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { randomBytes } from 'node:crypto';
import type {
  SandboxBackend,
  SandboxRunResult,
  SandboxTestCase,
  SandboxTestFailure,
  SandboxTestResult,
  SupportedLanguage,
} from './code-sandbox';
import { NODE_PARENT, NODE_RUNNER, PYTHON_PARENT, PYTHON_RUNNER } from './sandbox-harness-sources';

/** Prefix of the single line the harness prints; followed by the run's nonce, a space and the JSON. */
export const VERDICT_MARK = '__SANDBOX_VERDICT__';

/** Stdout and stderr kept from the candidate, each, before the harness cuts and flags them. */
export const HARNESS_CAPTURE_CHARS = 64_000;

/** The function name is interpolated into the Node runner, so it must be a bare identifier. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

export interface SandboxInlineScript {
  runtime: 'python' | 'node';
  script: string;
  /** Per-run secret. Only a verdict line that starts with it is believed. */
  nonce: string;
}

export interface HarnessOptions {
  /** Wall clock of the whole sandbox call; the harness stops the candidate earlier so it can still report. */
  timeoutMs?: number;
  /** Fixed nonce (tests only). Production runs always draw a fresh one. */
  nonce?: string;
}

/** Time the harness gives the candidate, leaving room for it to start, report and exit. */
function childTimeoutMs(totalMs: number | undefined): number {
  const total =
    typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs > 0 ? totalMs : 30_000;
  return total <= 3_000 ? Math.max(500, Math.floor(total * 0.6)) : total - 2_000;
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function fill(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce(
    (text, [key, value]) => text.split(`@@${key}@@`).join(value),
    template
  );
}

function buildHarness(
  lang: SupportedLanguage,
  mode: 'tests' | 'script',
  userCode: string,
  functionName: string,
  tests: SandboxTestCase[],
  options: HarnessOptions
): SandboxInlineScript {
  if (lang !== 'python' && lang !== 'javascript' && lang !== 'typescript') {
    throw new Error(`Inline harness not implemented for language: ${lang}`);
  }
  if (mode === 'tests' && !IDENTIFIER.test(functionName)) {
    throw new Error('Invalid function name for the sandbox harness');
  }
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  const childMs = childTimeoutMs(options.timeoutMs);
  const python = lang === 'python';
  const common = {
    NONCE: nonce,
    MODE: mode,
    FN: mode === 'tests' ? functionName : '',
    CAP: String(HARNESS_CAPTURE_CHARS),
    CODE_B64: b64(userCode),
    TESTS_B64: b64(JSON.stringify(mode === 'tests' ? tests : [])),
    RUNNER_B64: b64(python ? PYTHON_RUNNER : NODE_RUNNER),
  };
  const script = python
    ? fill(PYTHON_PARENT, { ...common, TIMEOUT_S: String(childMs / 1000) })
    : fill(NODE_PARENT, { ...common, TIMEOUT_MS: String(childMs) });
  return { runtime: python ? 'python' : 'node', script: script.trim(), nonce };
}

/** Harness that runs `functionName` of the candidate against `tests` and reports a verdict. */
export function buildInlineHarness(
  lang: SupportedLanguage,
  userCode: string,
  functionName: string,
  tests: SandboxTestCase[],
  options: HarnessOptions = {}
): SandboxInlineScript {
  return buildHarness(lang, 'tests', userCode, functionName, tests, options);
}

/** Harness that runs the candidate as a program and reports what it printed and how it ended. */
export function buildScriptHarness(
  lang: SupportedLanguage,
  code: string,
  options: HarnessOptions = {}
): SandboxInlineScript {
  return buildHarness(lang, 'script', code, '', [], options);
}

interface RawVerdict {
  status?: unknown;
  exitCode?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  truncated?: unknown;
  error?: unknown;
  results?: unknown;
}

/**
 * The verdict the harness printed, or null. Only a line that starts with this
 * run's nonce counts, so output the candidate printed (which the harness
 * captures as data, never as a line of its own) cannot stand in for it.
 */
export function extractVerdict(stdout: string, nonce: string | undefined): RawVerdict | null {
  if (!nonce) return null;
  const prefix = `${VERDICT_MARK}${nonce} `;
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith(prefix)) continue;
    try {
      const parsed = JSON.parse(lines[i].slice(prefix.length)) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as RawVerdict) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function metadata(backend: SandboxBackend) {
  return { backend, fallbackChain: [backend] };
}

/**
 * Turn what a sandbox printed into a test result. Three outcomes are kept
 * apart because they mean different things:
 *   - the candidate ran and failed a test, or ended without reporting results
 *     (early exit, crash while loading): `failed`;
 *   - the wall clock ended it: `timeout`;
 *   - no authenticated verdict came back at all: `error`, which is a fault of
 *     the sandbox or the harness and never a statement about the candidate.
 */
export function parseHarnessOutput(
  lang: SupportedLanguage,
  functionName: string,
  tests: SandboxTestCase[],
  stdout: string,
  stderr: string,
  backend: SandboxBackend,
  nonce?: string
): SandboxTestResult {
  const verdict = extractVerdict(stdout, nonce);
  const base = { language: lang, functionName, totalCases: tests.length };

  if (!verdict) {
    return {
      passed: false,
      details: {
        ...base,
        passedCases: 0,
        failures: [],
        stdout,
        stderr,
        status: 'error',
        reason: nonce ? 'no_verdict' : 'unauthenticated_output',
      },
      metadata: metadata(backend),
    };
  }

  const candidateStdout = asText(verdict.stdout);
  const candidateStderr = asText(verdict.stderr);
  const outputTruncated = verdict.truncated === true;
  const withOutput = { stdout: candidateStdout, stderr: candidateStderr, outputTruncated };

  if (verdict.status === 'timeout') {
    return {
      passed: false,
      details: {
        ...base,
        passedCases: 0,
        failures: [],
        ...withOutput,
        status: 'timeout',
        reason: 'timeout',
      },
      metadata: metadata(backend),
    };
  }

  if (verdict.status === 'load_error') {
    return {
      passed: false,
      details: {
        ...base,
        passedCases: 0,
        failures: [
          { args: [], expected: null, error: asText(verdict.error) || 'The code did not load.' },
        ],
        ...withOutput,
        status: 'failed',
        reason: 'load_error',
      },
      metadata: metadata(backend),
    };
  }

  if (verdict.status !== 'completed' || !Array.isArray(verdict.results)) {
    // The candidate's process ended without reporting (early exit, killed): its failure.
    return {
      passed: false,
      details: {
        ...base,
        passedCases: 0,
        failures: [
          {
            args: [],
            expected: null,
            error: 'The code ended before reporting results (early exit or crash).',
          },
        ],
        ...withOutput,
        status: 'failed',
        reason: 'no_results',
      },
      metadata: metadata(backend),
    };
  }

  const results = verdict.results as Array<{ ok?: boolean; received?: unknown; error?: string }>;
  const failures: SandboxTestFailure[] = [];
  let passedCases = 0;
  results.forEach((entry, index) => {
    if (entry?.ok === true) {
      passedCases += 1;
      return;
    }
    failures.push({
      args: tests[index]?.args ?? [],
      expected: tests[index]?.expected,
      received: entry?.received,
      error: entry?.error,
    });
  });
  const passed = tests.length > 0 && failures.length === 0 && results.length === tests.length;
  return {
    passed,
    details: {
      ...base,
      passedCases,
      failures,
      ...withOutput,
      status: passed ? 'passed' : 'failed',
      ...(passed ? {} : { reason: 'tests_failed' }),
    },
    metadata: metadata(backend),
  };
}

/** Turn what a sandbox printed for a script run into a run result. */
export function parseScriptOutput(
  stdout: string,
  stderr: string,
  backend: SandboxBackend,
  nonce?: string
): SandboxRunResult {
  const verdict = extractVerdict(stdout, nonce);
  if (!verdict) {
    return {
      status: 'error',
      exitCode: null,
      stdout,
      stderr,
      outputTruncated: false,
      reason: nonce ? 'no_verdict' : 'unauthenticated_output',
      metadata: metadata(backend),
    };
  }
  const exitCode = typeof verdict.exitCode === 'number' ? verdict.exitCode : null;
  const common = {
    stdout: asText(verdict.stdout),
    stderr: asText(verdict.stderr),
    outputTruncated: verdict.truncated === true,
    metadata: metadata(backend),
  };
  if (verdict.status === 'timeout') {
    return { status: 'timeout', exitCode: null, ...common, reason: 'timeout' };
  }
  if (verdict.status !== 'completed') {
    return { status: 'error', exitCode, ...common, reason: 'harness_error' };
  }
  return { status: 'completed', exitCode, ...common };
}
