// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-04: every agent answer carries the verdict of its receipt citations,
 * cross-checked against the tool calls the run really executed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '@/utils/logger';
import { toolRegistry } from '@/core/tools/tool-registry';
import type { ToolExecutionContext } from '@/services/advanced-tool-execution-service';
import { runBoundedAgent, type AgentModelInvoker } from '../agent-loop';
import {
  VERDICT_REQUIREMENT,
  VERDICT_SOURCE,
  delegationStatusToOk,
  parseReceiptCitations,
  type CitationFailure,
  type CitedReceipt,
  type CitedReceiptStatus,
  type ParsedCitation,
} from '@/core/orchestration/receipt-citation-verifier';
import { useLoopMechanicsEnv } from './loop-mechanics-env';

useLoopMechanicsEnv();

const context: ToolExecutionContext = {
  workingDirectory: process.cwd(),
  log: logger.child({ component: 'agent-loop-citations-test' }),
  organizationId: 'org-test',
  userId: 'user-test',
};

const OK_TOOL = 'agent_citation_test_ok';
const FAILING_TOOL = 'agent_citation_test_failing';
const saved = { enabled: process.env.AGENTIC_AGENTS_ENABLED, steps: process.env.AGENT_MAX_STEPS };

beforeEach(() => {
  process.env.AGENTIC_AGENTS_ENABLED = 'true';
  process.env.AGENT_MAX_STEPS = '4';
  for (const [name, success] of [
    [OK_TOOL, true],
    [FAILING_TOOL, false],
  ] as const) {
    toolRegistry.register({
      name,
      description: name,
      category: 'general',
      safeForStrategies: true,
      autoRecommendable: false,
      tenantAutoExecute: true,
      riskClasses: ['read_only'],
      handler: async (_args, toolCallId) =>
        success ? { tool_call_id: toolCallId, success, output: 'done' } : { tool_call_id: toolCallId, success, error: 'no' },
    });
  }
  toolRegistry.markInitialized();
});

afterEach(() => {
  for (const [key, value] of [
    ['AGENTIC_AGENTS_ENABLED', saved.enabled],
    ['AGENT_MAX_STEPS', saved.steps],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Two calls (one succeeds, one fails), then the given final answer. */
function callsThen(answer: string): AgentModelInvoker {
  return async ({ stepIndex }) =>
    stepIndex === 0
      ? {
          toolCalls: [
            { id: 'a', name: OK_TOOL, arguments: {} },
            { id: 'b', name: FAILING_TOOL, arguments: {} },
          ],
        }
      : { content: answer };
}

const run = (answer: string) =>
  runBoundedAgent({ messages: [{ role: 'user', content: 'go' }], invoke: callsThen(answer), allowedTools: [OK_TOOL, FAILING_TOOL], context });

describe('agent loop receipt citations', () => {
  it('a citation of a successful receipt resolves', async () => {
    const r = await run(`I wrote the report [r1 ${OK_TOOL}].`);
    expect(r.stopReason).toBe('success');
    expect(r.citations).toMatchObject({ citationResolved: true, resolved: ['r1'], failed: [], unknown: [] });
  });

  it('citing a failed receipt, a wrong anchor or a receipt that never existed does not resolve', async () => {
    expect((await run('Saved it [r2].')).citations).toMatchObject({ citationResolved: false, failed: [{ id: 'r2' }] });
    expect((await run(`Saved it [r1 ${FAILING_TOOL}].`)).citations.citationResolved).toBe(false);
    expect((await run('Deployed it [r7].')).citations).toMatchObject({ citationResolved: false, unknown: ['r7'] });
  });

  it('action claims with no citation are flagged, a plain answer passes vacuously', async () => {
    expect((await run('I created the file and deployed it.')).citations).toMatchObject({
      citationResolved: false,
      noCitationClaims: true,
    });
    expect((await run('Hello.')).citations).toMatchObject({ citationResolved: true, cited: [] });
  });

  it('the verdict names its source and requirement, and its parts have the documented shapes', async () => {
    const r = await run(`Done [r2 ${FAILING_TOOL}] and [r1].`);
    expect(r.citations.source).toBe(VERDICT_SOURCE);
    expect(r.citations.requirement).toBe(VERDICT_REQUIREMENT);
    const failure: CitationFailure = r.citations.failed[0];
    expect(failure).toEqual({ id: 'r2', reason: 'receipt status=error' });
    const parsed: ParsedCitation[] = parseReceiptCitations(`[r2 ${FAILING_TOOL}] [r1]`);
    expect(parsed).toEqual([{ id: 'r2', anchor: FAILING_TOOL }, { id: 'r1', anchor: null }]);
    const status: CitedReceiptStatus = 'success';
    const receipt: CitedReceipt = { id: 'r1', toolName: OK_TOOL, status };
    expect(receipt.status).toBe('success');
    expect(delegationStatusToOk('completed')).toBe(true);
    expect(delegationStatusToOk('degraded')).toBe(false);
  });

  it('every terminal outcome carries a verdict, the disabled one included', async () => {
    process.env.AGENTIC_AGENTS_ENABLED = 'false';
    const r = await run('x');
    expect(r.stopReason).toBe('disabled');
    expect(r.citations).toBeDefined();
  });
});
