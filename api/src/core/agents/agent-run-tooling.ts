// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The tool side of one agent run (R3-10, R3-09, R3-06): which tools it may call, where each call
 * goes, the policy gate in front of them, and how a result is shown to the model.
 *
 * In dual mode (`AGENT_CONTROL_DATA_SEPARATION`, default `dual`) a tool result is never shown to
 * the model that decides the calls: it goes to the run's data vault and the transcript gets a
 * notice (data-vault.ts). Runtime tools (`read_untrusted`, `spawn_subagent`) and the organization's
 * own tools (MCP) sit beside the shared registry behind one dispatcher.
 */

import { quarantineUntrustedText } from '@/core/orchestration/prompts/injection-screen';
import type { ApprovalStore } from './approvals/approval-store';
import type { AgentModelInvoker, AgentToolDefinition } from './agent-types';
import { DataVault, DUAL_MODE_SYSTEM_NOTE, controlDataMode, vaultNotice, type VaultEntry } from './dual/data-vault';
import { READ_UNTRUSTED_DEFINITION, READ_UNTRUSTED_TOOL, readUntrusted } from './dual/quarantined-reader';
import { ToolCallGate, type GateOutcome } from './policy/tool-call-gate';
import { ToolDispatcher, type ToolSource } from './policy/tool-dispatch';
import { resolveToolPolicyLimits } from './policy/tool-policy';
import { PgReceiptStore } from './policy/pg-receipt-store';
import { receiptMode, type ReceiptStore } from './policy/tool-receipts';
import { ARTIFACT_MAX_CHARS, boundToolOutput, type ToolOutputArtifact } from './tool-output-limit';

/** What a caller can plug into the run's tooling. */
export interface AgentToolingOptions {
  /** The organization's own tools (MCP servers) and other per-run sources, before the registry. */
  toolSources?: readonly ToolSource[];
  /** Human approvals; only used by a durable run (it can pause). */
  approvals?: ApprovalStore;
  receipts?: ReceiptStore;
  /** Model of the quarantined reader (dual mode). Defaults to the run's invoker, without tools. */
  quarantinedInvoke?: AgentModelInvoker;
}

let defaultReceiptStore: ReceiptStore | undefined;
function processReceiptStore(): ReceiptStore {
  defaultReceiptStore ??= new PgReceiptStore();
  return defaultReceiptStore;
}

/** `AGENT_TOOL_APPROVALS` (default on): off denies a call that needs a human instead of pausing. */
function approvalsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_TOOL_APPROVALS?.trim().toLowerCase() !== 'off';
}

/** `AGENT_APPROVAL_TTL_MS` (default 24 h, 1 min..30 days): how long a paused call waits. */
function approvalTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number((env.AGENT_APPROVAL_TTL_MS ?? '').trim());
  return Number.isFinite(parsed) && parsed >= 60_000 ? Math.min(parsed, 30 * 86_400_000) : 86_400_000;
}

export interface RunTooling {
  gate: ToolCallGate;
  dispatcher: ToolDispatcher;
  vault?: DataVault;
  allowed: Set<string>;
  definitions: AgentToolDefinition[];
}

function runtimeSource(vault: DataVault, invoke: () => AgentModelInvoker): ToolSource {
  return {
    owns: (name) => name === READ_UNTRUSTED_TOOL,
    rawArguments: true,
    facts: () => ({ riskClasses: ['read_only'] }),
    definition: () => READ_UNTRUSTED_DEFINITION,
    execute: async (_name, args) => readUntrusted(args, { vault, invoke: invoke(), stepIndex: 0 }),
  };
}

export function createRunTooling(params: {
  organizationId: string;
  runId: string;
  allowedTools: readonly string[];
  invoke: AgentModelInvoker;
  /** The shared tool registry, restricted to what may run for a tenant (built by the loop). */
  registrySource: ToolSource;
  durable: boolean;
  now: () => number;
  options: AgentToolingOptions;
}): RunTooling {
  const { options } = params;
  const vault = controlDataMode() === 'dual' ? new DataVault() : undefined;
  const sources: ToolSource[] = [...(options.toolSources ?? [])];
  if (vault) sources.unshift(runtimeSource(vault, () => options.quarantinedInvoke ?? params.invoke));
  sources.push(params.registrySource);
  const dispatcher = new ToolDispatcher(sources);
  // The tenant allowlist is re-applied here: a name no source owns for a tenant is never offered.
  const allowed = new Set(params.allowedTools.filter((name) => dispatcher.sourceOf(name) !== undefined));
  if (vault) allowed.add(READ_UNTRUSTED_TOOL);
  const gate = new ToolCallGate({
    organizationId: params.organizationId,
    runId: params.runId,
    dispatcher,
    limits: resolveToolPolicyLimits(),
    receiptMode: receiptMode(),
    receipts: options.receipts ?? processReceiptStore(),
    ...(params.durable && options.approvals && approvalsEnabled() ? { approvals: options.approvals } : {}),
    approvalTtlMs: approvalTtlMs(),
    ...(vault ? { vault } : {}),
    now: params.now,
  });
  return { gate, dispatcher, vault, allowed, definitions: dispatcher.definitions([...allowed]) };
}

/** Put the dual-mode note after the run's leading system messages. */
export function withDualModeNote<T extends { role: string; content: string }>(messages: readonly T[], vault: DataVault | undefined): T[] {
  if (!vault) return [...messages];
  const note = { role: 'system', content: DUAL_MODE_SYSTEM_NOTE } as T;
  const firstNonSystem = messages.findIndex((m) => m.role !== 'system');
  const at = firstNonSystem < 0 ? messages.length : firstNonSystem;
  return [...messages.slice(0, at), note, ...messages.slice(at)];
}

interface RenderedToolResult {
  content: string;
  success: boolean;
  artifact?: ToolOutputArtifact;
  vault?: VaultEntry[];
}

/** How an executed call's result enters the transcript. */
export function renderExecuted(
  outcome: Extract<GateOutcome, { kind: 'executed' }>,
  context: { toolName: string; receiptNumber: number; runId: string; maxChars: number; vault?: DataVault }
): RenderedToolResult {
  const { result } = outcome;
  const { vault } = context;
  if (vault && result.storedRef) {
    const entry = vault.get(result.storedRef);
    return { content: entry ? vaultNotice(entry) : 'The answer was stored.', success: result.success, ...(entry ? { vault: [entry] } : {}) };
  }
  const raw = result.success ? result.output ?? '' : result.error ?? 'Tool failed';
  if (vault && !result.trusted && !(context.toolName === READ_UNTRUSTED_TOOL)) {
    const entry = vault.putToolResult(context.receiptNumber, raw.slice(0, ARTIFACT_MAX_CHARS), context.toolName);
    const prefix = result.success ? '' : 'The tool failed; its error message is untrusted data. ';
    return { content: prefix + vaultNotice(entry), success: result.success, vault: [entry] };
  }
  // R2-19: a tool output that carries an injection is replaced by a notice before it is bounded.
  const screened = result.success && !result.trusted ? quarantineUntrustedText('tool_output', raw) : raw;
  const bounded = boundToolOutput(screened, {
    maxChars: context.maxChars,
    ref: `artifact:${context.runId}/r${context.receiptNumber}`,
    toolName: context.toolName,
  });
  return { content: bounded.content, success: result.success, ...(bounded.artifact ? { artifact: bounded.artifact } : {}) };
}
