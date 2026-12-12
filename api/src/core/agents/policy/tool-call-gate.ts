// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The gate every tool call of an agent run passes (R3-10, R3-09).
 *
 *   resolve references (dual mode) -> risk profile -> approval on record -> policy decision
 *   -> decision receipt (persisted BEFORE anything runs) -> pause | refuse | run -> outcome receipt
 *
 * With receipts required (the default), a call whose decision receipt cannot be persisted (no key,
 * store down) is refused: no tool call runs without a receipt. A call that needs a human pauses the
 * run when the run can wait (durable, approvals on) and is refused otherwise.
 */

import { logger } from '@/utils/logger';
import type { ApprovalRecord, ApprovalStore } from '../approvals/approval-store';
import type { DataVault } from '../dual/data-vault';
import { riskProfileFor, type ToolRiskProfile } from './tool-risk';
import {
  TOOL_POLICY_VERSION,
  commitToolCall,
  emptyCounters,
  evaluateToolCall,
  toolCallDigest,
  type ApprovalState,
  type ToolPolicyCounters,
  type ToolPolicyDecision,
  type ToolPolicyLimits,
} from './tool-policy';
import {
  digestOf,
  receiptKeyFor,
  sealReceipt,
  type ReceiptDraft,
  type ReceiptMode,
  type ReceiptStore,
} from './tool-receipts';
import type { DispatchResult, ToolCallContext, ToolDispatcher } from './tool-dispatch';

const log = logger.child({ component: 'tool-call-gate' });

interface ToolCallGateOptions {
  organizationId: string;
  runId: string;
  dispatcher: ToolDispatcher;
  limits: ToolPolicyLimits;
  receiptMode: ReceiptMode;
  receipts?: ReceiptStore;
  /** Present when the run can pause for a human. */
  approvals?: ApprovalStore;
  approvalTtlMs: number;
  vault?: DataVault;
  now: () => number;
  env?: NodeJS.ProcessEnv;
}

interface GateCall {
  stepIndex: number;
  toolCallId: string;
  name: string;
  arguments: Record<string, unknown>;
  idempotencyKey: string;
  /** The caller already substituted untrusted data into the arguments (the agentic strategy's templates). */
  tainted?: boolean;
}

export type GateOutcome =
  | { kind: 'executed'; result: DispatchResult; rule: string }
  | { kind: 'refused'; reason: string; rule: string }
  | { kind: 'paused'; approval: ApprovalRecord; reason: string };

export class ToolCallGate {
  readonly counters: ToolPolicyCounters = emptyCounters();

  constructor(private readonly options: ToolCallGateOptions) {}

  /** Count a call an earlier attempt already ran (resume), so the limits cover the whole run. */
  recount(name: string): void {
    commitToolCall(this.counters, this.profileOf(name));
  }

  profileOf(name: string): ToolRiskProfile {
    return riskProfileFor(name, this.options.dispatcher.facts(name));
  }

  async run(call: GateCall, context: ToolCallContext): Promise<GateOutcome> {
    const raw = this.options.dispatcher.sourceOf(call.name)?.rawArguments === true;
    const resolved = (!raw && this.options.vault?.resolveArguments(call.arguments)) || { args: call.arguments, tainted: false, missing: [] };
    if (resolved.missing.length > 0) {
      return { kind: 'refused', rule: 'unknown_reference', reason: `unknown reference(s): ${resolved.missing.join(', ')}` };
    }
    const profile = this.profileOf(call.name);
    const digest = toolCallDigest(call.name, resolved.args);
    const approval = await this.approvalOf(call, digest);
    const decision = evaluateToolCall({
      toolName: call.name,
      profile,
      tainted: resolved.tainted || call.tainted === true,
      counters: this.counters,
      limits: this.options.limits,
      approvalAvailable: this.options.approvals !== undefined,
      approval: approval.state,
    });
    const recorded = await this.receipt(call, 'decision', decision, profile, digest);
    if (!recorded) return { kind: 'refused', rule: 'receipt_unavailable', reason: 'the call was not run: its policy receipt could not be persisted' };
    if (decision.verdict === 'deny') return { kind: 'refused', rule: decision.rule, reason: decision.reason };
    if (decision.verdict === 'require_approval') return this.pause(call, decision, profile, digest, approval.record);
    const vault = this.options.vault;
    const result = await this.options.dispatcher.execute(call.name, resolved.args, call.toolCallId, {
      ...context,
      ...(vault ? { readRef: (ref: string) => vault.get(ref)?.content } : {}),
    });
    commitToolCall(this.counters, profile);
    await this.receipt(call, 'outcome', decision, profile, digest, result);
    return { kind: 'executed', result, rule: decision.rule };
  }

  private async approvalOf(call: GateCall, digest: string): Promise<{ state: ApprovalState; record?: ApprovalRecord }> {
    if (!this.options.approvals) return { state: 'none' };
    const record = await this.options.approvals.findByCall(this.options.organizationId, this.options.runId, call.idempotencyKey);
    if (!record) return { state: 'none' };
    if (record.callDigest !== digest) return { state: 'mismatch', record };
    if (record.status === 'approved') return { state: 'approved', record };
    if (record.status === 'denied' || record.status === 'expired') return { state: 'denied', record };
    return { state: 'pending', record };
  }

  private async pause(
    call: GateCall,
    decision: Extract<ToolPolicyDecision, { verdict: 'require_approval' }>,
    profile: ToolRiskProfile,
    digest: string,
    existing: ApprovalRecord | undefined
  ): Promise<GateOutcome> {
    const approvals = this.options.approvals as ApprovalStore;
    const approval =
      existing ??
      (await approvals.request({
        organizationId: this.options.organizationId,
        runId: this.options.runId,
        stepIndex: call.stepIndex,
        toolCallId: call.toolCallId,
        idempotencyKey: call.idempotencyKey,
        toolName: call.name,
        callDigest: digest,
        riskClasses: [...profile.classes],
        rule: decision.rule,
        reason: decision.reason,
        expiresAt: new Date(this.options.now() + this.options.approvalTtlMs),
      }));
    return { kind: 'paused', approval, reason: decision.reason };
  }

  /** Persist a receipt; false when it is required and could not be persisted. */
  private async receipt(
    call: GateCall,
    kind: 'decision' | 'outcome',
    decision: ToolPolicyDecision,
    profile: ToolRiskProfile,
    digest: string,
    result?: DispatchResult
  ): Promise<boolean> {
    if (this.options.receiptMode === 'off') return true;
    const { organizationId, runId } = this.options;
    const draft: ReceiptDraft = {
      kind,
      toolName: call.name,
      toolCallId: call.toolCallId,
      idempotencyKey: call.idempotencyKey,
      verdict: decision.verdict,
      rule: decision.rule,
      riskClasses: [...profile.classes].sort(),
      argsDigest: digest,
      resultDigest: result ? digestOf(result.output ?? result.error ?? '') : null,
      success: result ? result.success : null,
      policyVersion: TOOL_POLICY_VERSION,
    };
    try {
      if (!this.options.receipts) throw new Error('no receipt store');
      const key = receiptKeyFor(organizationId, this.options.env);
      await this.options.receipts.append(organizationId, runId, (previous) =>
        sealReceipt(key, { organizationId, runId, previous, now: new Date(this.options.now()) }, draft)
      );
      return true;
    } catch (error) {
      log.error({ runId, toolName: call.name, kind, error: String(error) }, 'tool call receipt was not persisted');
      return false;
    }
  }
}
