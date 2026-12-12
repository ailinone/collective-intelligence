// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Security regression tests for the quality-benchmark evaluator (audit finding
 * CI-CHAT-V3-0001). The evaluator must never execute model-derived code inside
 * the API process: `new Function` on model output runs with full Node.js
 * privileges. Execution, when enabled at all, must happen in the container
 * sandbox (`core/sandbox/code-execution.ts`) and fail closed when unavailable.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  evaluateTaskOutput,
  type BenchmarkTask,
} from '@/core/orchestration/quality-benchmark/model-quality-evaluator';
import { isCodeExecutionSandboxEnabled } from '@/core/sandbox/sandbox-policy';

const codeTask: BenchmarkTask = {
  taskId: 'security_probe',
  prompt: '',
  expectedFormat: 'code',
  maxTokens: 220,
  dimensionWeights: { coding: 0.5, instruction_following: 0.3, structured_output: 0.2 },
  rubric: {
    kind: 'codeUnitTest',
    languageHint: 'javascript',
    functionName: 'identity',
    cases: [{ input: 'x', expected: 'x' }],
    partialCredit: true,
  },
};

const PWN_MARKER = 'AILIN_EVALUATOR_PWNED_IN_PROCESS';

afterEach(() => {
  delete process.env[PWN_MARKER];
});

describe('model-quality-evaluator — in-process execution boundary', () => {
  it('never executes model output inside the API process', async () => {
    const payload = [
      `try { process.env['${PWN_MARKER}'] = '1'; } catch (e) {}`,
      'function identity(x) { return x; }',
    ].join('\n');
    const r = await evaluateTaskOutput(codeTask, payload);
    expect(process.env[PWN_MARKER]).toBeUndefined();
    expect(r.notes).toBeDefined();
  }, 120_000);

  it('does not hand model code to new Function/indirect eval anywhere reachable from evaluateTaskOutput', async () => {
    // A payload whose top-level body throws only when evaluated in-process
    // (references `process`, unavailable in a bare container harness without
    // host env). If evaluation resolves without note 'in_process_execution',
    // no in-process path ran.
    const payload = 'if (typeof process !== "undefined" && process.versions && process.env.HOME) { throw new Error("host_detected"); }\nfunction identity(x) { return x; }';
    const r = await evaluateTaskOutput(codeTask, payload);
    expect(r.notes.some((n) => n.startsWith('in_process_execution'))).toBe(false);
  }, 120_000);

  it('fails closed when the container sandbox is disabled (default env)', async () => {
    const payload = 'function identity(x) { return x; }';
    const r = await evaluateTaskOutput(codeTask, payload);
    if (!isCodeExecutionSandboxEnabled()) {
      expect(r.dimensionScores.coding).toBe(0);
      expect(r.notes).toContain('code_execution_unavailable_fail_closed');
    } else {
      // Sandbox enabled in this environment: the real assertion is the
      // integration test below; here we only require resolution.
      expect(r.notes).toBeDefined();
    }
  }, 120_000);
});

describe.skipIf(!isCodeExecutionSandboxEnabled())(
  'model-quality-evaluator — container sandbox integration (requires CODE_EXECUTION_SANDBOX_ENABLED=true + Docker)',
  () => {
    it('scores a correct implementation via the sandbox without host execution', async () => {
      const payload = 'function identity(x) { return x; }';
      const r = await evaluateTaskOutput(codeTask, payload);
      expect(r.dimensionScores.coding).toBe(1);
      expect(r.notes).toContain('executed_in_sandbox');
      expect(process.env[PWN_MARKER]).toBeUndefined();
    }, 120_000);

    it('model code that mutates process.env in-container does not affect the host', async () => {
      const payload = [
        `try { process.env['${PWN_MARKER}'] = 'in-container'; } catch (e) {}`,
        'function identity(x) { return x; }',
      ].join('\n');
      await evaluateTaskOutput(codeTask, payload);
      expect(process.env[PWN_MARKER]).toBeUndefined();
    }, 120_000);
  }
);
