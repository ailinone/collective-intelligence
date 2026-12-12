// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The agentic strategy's tool steps behind the agent tool policy (R3-10): the same risk classes,
 * hard limits and signed receipts as the bounded agent loop. The strategy runs inside a request, so
 * no human can be asked: a step that would need an approval (an irreversible call, or an earlier
 * step's output flowing into a side effect) is refused and reported as a failed step.
 *
 * The plan is written by the planner before any tool ran, so the deciding model never reads a tool
 * result to choose a call; an output reaches a later call only through a template the plan fixed,
 * and such a call is marked tainted for the policy.
 */

import { ToolCallGate } from '@/core/agents/policy/tool-call-gate';
import { ToolDispatcher, type DispatchResult, type ToolSource } from '@/core/agents/policy/tool-dispatch';
import { resolveToolPolicyLimits } from '@/core/agents/policy/tool-policy';
import { receiptMode } from '@/core/agents/policy/tool-receipts';
import { PgReceiptStore } from '@/core/agents/policy/pg-receipt-store';
import { toolCallIdempotencyKey } from '@/core/agents/durable/agent-loop-journal';

type Execute = (name: string, args: Record<string, unknown>, callId: string) => Promise<DispatchResult>;

let receipts: PgReceiptStore | undefined;

/** `registry` says which tools may run for a tenant and what they are (the strategy owns the registry). */
export function createAgenticToolGate(
  organizationId: string,
  runId: string,
  registry: Pick<ToolSource, 'owns' | 'facts'>,
  execute: Execute
): ToolCallGate {
  const dispatcher = new ToolDispatcher([
    { owns: registry.owns, facts: registry.facts, definition: () => undefined, execute: (name, args, callId) => execute(name, args, callId) },
  ]);
  receipts ??= new PgReceiptStore();
  return new ToolCallGate({
    organizationId,
    runId,
    dispatcher,
    limits: resolveToolPolicyLimits(),
    receiptMode: receiptMode(),
    receipts,
    approvalTtlMs: 0,
    now: Date.now,
  });
}

/** Run one tool step through the gate; a refusal is a failed step with the policy's reason. */
export async function runGatedToolStep(
  gate: ToolCallGate,
  step: { id: string; tool: string; args: Record<string, unknown>; tainted: boolean; runId: string; index: number }
): Promise<{ ok: true; output: string } | { ok: false; reason: string }> {
  const outcome = await gate.run(
    {
      stepIndex: step.index,
      toolCallId: step.id,
      name: step.tool,
      arguments: step.args,
      idempotencyKey: toolCallIdempotencyKey(step.runId, step.index, step.id),
      tainted: step.tainted,
    },
    { idempotencyKey: toolCallIdempotencyKey(step.runId, step.index, step.id) }
  );
  if (outcome.kind === 'executed') {
    return outcome.result.success ? { ok: true, output: outcome.result.output ?? '' } : { ok: false, reason: outcome.result.error ?? 'the tool failed' };
  }
  return { ok: false, reason: `refused by the tool policy (${outcome.kind === 'refused' ? outcome.rule : 'approval_required'}): ${outcome.reason}` };
}
