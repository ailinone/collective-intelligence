// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28: the agent loop keeps the tool-call transcript valid.
 *
 * The loop used to record only the assistant's TEXT, so the `tool` messages it
 * appended answered calls the transcript did not show (every provider rejects
 * that), and an assistant turn that was only calls left no trace at all. It also
 * ran a tool with `{}` when the model's arguments were not a JSON object.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '@/utils/logger';
import { toolRegistry } from '@/core/tools/tool-registry';
import type { ToolExecutionContext } from '@/services/advanced-tool-execution-service';
import { repairToolTranscript } from '@/providers/base/tool-transcript';
import { runBoundedAgent, type AgentMessage, type AgentModelInvoker } from '../agent-loop';
import { useLoopMechanicsEnv } from './loop-mechanics-env';

useLoopMechanicsEnv();

const context: ToolExecutionContext = {
  workingDirectory: process.cwd(),
  log: logger.child({ component: 'agent-loop-transcript-test' }),
  organizationId: 'org-test',
  userId: 'user-test',
};

const OK_TOOL = 'agent_transcript_test_ok';
const FAILING_TOOL = 'agent_transcript_test_failing';
const runs: Array<{ tool: string; args: Record<string, unknown> }> = [];

const saved = { enabled: process.env.AGENTIC_AGENTS_ENABLED, steps: process.env.AGENT_MAX_STEPS };

beforeEach(() => {
  process.env.AGENTIC_AGENTS_ENABLED = 'true';
  process.env.AGENT_MAX_STEPS = '4';
  runs.length = 0;
  toolRegistry.register({
    name: OK_TOOL,
    description: 'ok',
    category: 'general',
    safeForStrategies: true,
    autoRecommendable: false,
    tenantAutoExecute: true,
    riskClasses: ['read_only'],
    handler: async (args, toolCallId) => {
      runs.push({ tool: OK_TOOL, args });
      return { tool_call_id: toolCallId, success: true, output: `ok:${String(args.v ?? '')}` };
    },
  });
  toolRegistry.register({
    name: FAILING_TOOL,
    description: 'fails',
    category: 'general',
    safeForStrategies: true,
    autoRecommendable: false,
    tenantAutoExecute: true,
    riskClasses: ['read_only'],
    handler: async (_args, toolCallId) => ({
      tool_call_id: toolCallId,
      success: false,
      error: 'upstream said no',
    }),
  });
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

/** Calls two tools in the first turn (text-free), then answers. */
function twoCallsThenAnswer(seen: AgentMessage[][]): AgentModelInvoker {
  return async ({ messages, stepIndex }) => {
    seen.push(messages.map((m) => ({ ...m })));
    if (stepIndex === 0) {
      return {
        content: '',
        toolCalls: [
          { id: 'call_A', name: OK_TOOL, arguments: { v: 'a' } },
          { id: 'call_B', name: FAILING_TOOL, arguments: {} },
          { id: 'call_C', name: 'agent_transcript_test_unknown', arguments: {} },
        ],
      };
    }
    return { content: 'final answer' };
  };
}

describe('agent loop transcript', () => {
  it('records the assistant turn with its calls even when it has no text, and answers every call in order with its id', async () => {
    const seen: AgentMessage[][] = [];
    const result = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: twoCallsThenAnswer(seen),
      allowedTools: [OK_TOOL, FAILING_TOOL],
      context,
    });

    expect(result.stopReason).toBe('success');
    expect(result.finalContent).toBe('final answer');

    const second = seen[1];
    expect(second.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool']);
    expect(second[1].toolCalls?.map((c) => c.id)).toEqual(['call_A', 'call_B', 'call_C']);
    expect(second.slice(2).map((m) => [m.toolCallId, m.name])).toEqual([
      ['call_A', OK_TOOL],
      ['call_B', FAILING_TOOL],
      ['call_C', 'agent_transcript_test_unknown'],
    ]);
  });

  it('a tool that ran, a tool that failed and a tool the loop refused each answer the model, none raises', async () => {
    const seen: AgentMessage[][] = [];
    await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: twoCallsThenAnswer(seen),
      allowedTools: [OK_TOOL, FAILING_TOOL],
      context,
    });
    // Each answer carries its receipt id (R2-04), so the final report can cite it.
    const answers = seen[1].filter((m) => m.role === 'tool').map((m) => m.content);
    expect(answers[0]).toBe(`[r1 ${OK_TOOL}] ok:a`);
    expect(answers[1]).toBe(`[r2 ${FAILING_TOOL}] upstream said no`);
    expect(answers[2]).toMatch(/^\[r3 agent_transcript_test_unknown\] .*not permitted/);
  });

  it('what the loop hands the model is a valid transcript: nothing is repaired, nothing is orphaned', async () => {
    const seen: AgentMessage[][] = [];
    await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: twoCallsThenAnswer(seen),
      allowedTools: [OK_TOOL, FAILING_TOOL],
      context,
    });
    const wire = seen[1].map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      ...(m.toolCalls
        ? {
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: JSON.stringify(c.arguments) },
            })),
          }
        : {}),
    }));
    const repaired = repairToolTranscript(wire);
    expect(repaired.synthesizedResults).toBe(0);
    expect(repaired.orphanedResults).toBe(0);
  });

  it('arguments that are not a JSON object are not run as an empty call: the model is told', async () => {
    const seen: AgentMessage[][] = [];
    const invoke: AgentModelInvoker = async ({ messages, stepIndex }) => {
      seen.push(messages.map((m) => ({ ...m })));
      return stepIndex === 0
        ? {
            toolCalls: [
              { id: 'call_bad', name: OK_TOOL, arguments: {}, argumentsError: 'not a JSON object' },
            ],
          }
        : { content: 'ok' };
    };
    await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke,
      allowedTools: [OK_TOOL],
      context,
    });
    expect(runs).toHaveLength(0);
    const answer = seen[1].find((m) => m.role === 'tool');
    expect(answer?.toolCallId).toBe('call_bad');
    expect(answer?.content).toMatch(/not a valid JSON object/);
  });

  it('a valid call with arguments runs with exactly those arguments (positive control)', async () => {
    const invoke: AgentModelInvoker = async ({ stepIndex }) =>
      stepIndex === 0
        ? { toolCalls: [{ id: 'call_1', name: OK_TOOL, arguments: { v: 'x', n: 2 } }] }
        : { content: 'done' };
    await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke,
      allowedTools: [OK_TOOL],
      context,
    });
    expect(runs).toEqual([{ tool: OK_TOOL, args: { v: 'x', n: 2 } }]);
  });

  it('a run cut by the step ceiling ends with a status other than success', async () => {
    process.env.AGENT_MAX_STEPS = '2';
    const result = await runBoundedAgent({
      messages: [{ role: 'user', content: 'go' }],
      invoke: async ({ stepIndex }) => ({
        toolCalls: [{ id: `c${stepIndex}`, name: OK_TOOL, arguments: {} }],
      }),
      allowedTools: [OK_TOOL],
      context,
    });
    expect(result.stopReason).toBe('max_steps_reached');
    expect(result.stopReason).not.toBe('success');
    // Every call made before the cut has its answer in the transcript.
    const calls = result.messages
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.toolCalls ?? []);
    const answered = new Set(
      result.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId)
    );
    expect(calls.every((c) => answered.has(c.id))).toBe(true);
  });
});
