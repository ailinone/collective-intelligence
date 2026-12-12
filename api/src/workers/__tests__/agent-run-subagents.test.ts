// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-06 in the worker: a single agent unless AGENT_SUBAGENTS=auto and the task is decomposable;
 * then the run's max_cost ceiling becomes the aggregate budget of the parent and its subagents.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { logger } from '@/utils/logger';
import { SPAWN_SUBAGENT_TOOL } from '@/core/agents/subagents/subagent-spawn';
import { BudgetExhaustedError } from '@/core/agents/subagents/aggregate-budget';
import { wireSubagents } from '../agent-run-subagents';

const context = { workingDirectory: process.cwd(), log: logger.child({ component: 'wire-test' }), organizationId: '00000000-0000-4000-8000-000000000a11' };
const caps: Array<number | undefined> = [];
const invoke = async (params: { maxCostUsd?: number }) => {
  caps.push(params.maxCostUsd);
  return { content: 'ok', usage: { promptTokens: 1, completionTokens: 1, costUsd: Math.min(0.4, params.maxCostUsd ?? 0.4) } };
};
const params = (task: string, ceilingUsd?: number) => ({
  runId: 'run_w',
  input: { task },
  parentTools: ['web_search'],
  ceilingUsd,
  invoke,
  invokerFor: () => invoke,
  context,
});
const DECOMPOSABLE = 'Research each of: Acme, Globex, Initech and Umbrella.';

afterEach(() => {
  delete process.env.AGENT_SUBAGENTS;
});

describe('subagents in the worker', () => {
  it('off by default, and never for a task that is not decomposable', () => {
    expect(wireSubagents(params(DECOMPOSABLE, 1)).toolNames).toEqual([]);
    process.env.AGENT_SUBAGENTS = 'auto';
    expect(wireSubagents(params('Fix the failing test, then open a pull request.', 1)).toolNames).toEqual([]);
  });

  it('auto with a decomposable task: spawn_subagent is offered and the parent is held to the max_cost ceiling', async () => {
    process.env.AGENT_SUBAGENTS = 'auto';
    const wired = wireSubagents(params(DECOMPOSABLE, 1));
    expect(wired.toolNames).toEqual([SPAWN_SUBAGENT_TOOL]);
    expect(wired.budget?.limits.maxCostUsd).toBe(1);
    await wired.invoke({ messages: [], availableTools: [], stepIndex: 0 });
    await wired.invoke({ messages: [], availableTools: [], stepIndex: 1 });
    await wired.invoke({ messages: [], availableTools: [], stepIndex: 2 });
    // Each turn is capped at what is left: 1, 0.6, then 0.2; nothing is left for a fourth.
    expect(caps.slice(-3).map((c) => Number(c?.toFixed(6)))).toEqual([1, 0.6, 0.2]);
    expect(wired.budget?.spent).toBeCloseTo(1, 10);
    await expect(wired.invoke({ messages: [], availableTools: [], stepIndex: 3 })).rejects.toBeInstanceOf(BudgetExhaustedError);
  });
});
