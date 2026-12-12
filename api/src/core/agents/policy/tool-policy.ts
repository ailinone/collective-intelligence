// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deterministic policy for every tool call of an agent (R3-10).
 *
 * The decision is a pure function of the call (tool, risk profile, whether an argument carries
 * data the run read from an untrusted source), the run's counters and the hard limits. Nothing a
 * model writes reaches it except the call itself, so an injected instruction cannot change a
 * limit or grant itself an approval.
 *
 * Rules, in order (the first that applies decides):
 *   1. hard limits: a call that would pass a per-run limit of one of its classes is denied;
 *   2. a call whose arguments carry untrusted data into a side effect (irreversible, external
 *      network, file write, spend) needs a human;
 *   3. an irreversible call needs a human;
 *   4. anything else is allowed.
 * A call that needs a human runs only with an approval bound to that exact call (the digest of the
 * tool and its resolved arguments). Where no human can answer (an in-request run), it is denied.
 */

import { createHash } from 'node:crypto';
import { SIDE_EFFECT_CLASSES, type ToolRiskClass, type ToolRiskProfile } from './tool-risk';

/** Bumped whenever a rule changes; recorded on every receipt. */
export const TOOL_POLICY_VERSION = 'tool-policy/1';

export interface ToolPolicyLimits {
  readonly maxCalls: number;
  readonly maxExternalNetworkCalls: number;
  readonly maxFileWrites: number;
  readonly maxIrreversibleCalls: number;
  readonly maxSpendCalls: number;
  readonly maxSpendUsd: number;
  /**
   * Untrusted data flowing into a call whose only effects are reading (read_only, external_network):
   * `approve` (default) asks a human, as for any side effect; `allow` lets it run (the network read
   * can still carry the data out; `AGENT_TOOL_TAINTED_READS`).
   */
  readonly taintedReads: 'approve' | 'allow';
}

export interface ToolPolicyCounters {
  calls: number;
  externalNetwork: number;
  fileWrites: number;
  irreversible: number;
  spendCalls: number;
  spendUsd: number;
}

export type ApprovalState = 'none' | 'approved' | 'denied' | 'pending' | 'mismatch';

export interface ToolPolicyInput {
  readonly toolName: string;
  readonly profile: ToolRiskProfile;
  /** True when an argument value was resolved from data the run read (tool output, documents). */
  readonly tainted: boolean;
  readonly counters: Readonly<ToolPolicyCounters>;
  readonly limits: ToolPolicyLimits;
  /** A human can be asked (a durable run that can pause). */
  readonly approvalAvailable: boolean;
  readonly approval: ApprovalState;
}

type ToolPolicyRule =
  | 'within_policy'
  | 'limit_calls'
  | 'limit_external_network'
  | 'limit_file_write'
  | 'limit_irreversible'
  | 'limit_spend'
  | 'tainted_argument_to_side_effect'
  | 'irreversible_requires_approval'
  | 'approved_by_human'
  | 'denied_by_human'
  | 'approval_bound_to_other_arguments'
  | 'approval_unavailable';

export type ToolPolicyDecision =
  | { readonly verdict: 'allow'; readonly rule: ToolPolicyRule }
  | { readonly verdict: 'deny'; readonly rule: ToolPolicyRule; readonly reason: string }
  | { readonly verdict: 'require_approval'; readonly rule: ToolPolicyRule; readonly reason: string };

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, max: number): number {
  const raw = (env[key] ?? '').trim();
  const parsed = Number(raw);
  return raw !== '' && Number.isInteger(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

function numEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, max: number): number {
  const raw = (env[key] ?? '').trim();
  const parsed = Number(raw);
  return raw !== '' && Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback;
}

/** Hard limits per run, read per call so a test can change one without re-importing. */
export function resolveToolPolicyLimits(env: NodeJS.ProcessEnv = process.env): ToolPolicyLimits {
  return {
    maxCalls: intEnv(env, 'AGENT_TOOL_MAX_CALLS', 64, 1_000),
    maxExternalNetworkCalls: intEnv(env, 'AGENT_TOOL_MAX_NETWORK_CALLS', 32, 1_000),
    maxFileWrites: intEnv(env, 'AGENT_TOOL_MAX_FILE_WRITES', 16, 1_000),
    maxIrreversibleCalls: intEnv(env, 'AGENT_TOOL_MAX_IRREVERSIBLE_CALLS', 4, 100),
    maxSpendCalls: intEnv(env, 'AGENT_TOOL_MAX_SPEND_CALLS', 4, 100),
    maxSpendUsd: numEnv(env, 'AGENT_TOOL_MAX_SPEND_USD', 1, 1_000),
    taintedReads: env.AGENT_TOOL_TAINTED_READS?.trim().toLowerCase() === 'allow' ? 'allow' : 'approve',
  };
}

export function emptyCounters(): ToolPolicyCounters {
  return { calls: 0, externalNetwork: 0, fileWrites: 0, irreversible: 0, spendCalls: 0, spendUsd: 0 };
}

function has(profile: ToolRiskProfile, risk: ToolRiskClass): boolean {
  return profile.classes.has(risk);
}

function limitBreach(input: ToolPolicyInput): ToolPolicyDecision | undefined {
  const { counters: c, limits: l, profile: p } = input;
  const checks: Array<[boolean, ToolPolicyRule, string]> = [
    [c.calls + 1 > l.maxCalls, 'limit_calls', `the run reached its limit of ${l.maxCalls} tool calls`],
    [has(p, 'external_network') && c.externalNetwork + 1 > l.maxExternalNetworkCalls, 'limit_external_network', `the run reached its limit of ${l.maxExternalNetworkCalls} external network calls`],
    [has(p, 'file_write') && c.fileWrites + 1 > l.maxFileWrites, 'limit_file_write', `the run reached its limit of ${l.maxFileWrites} file writes`],
    [has(p, 'irreversible') && c.irreversible + 1 > l.maxIrreversibleCalls, 'limit_irreversible', `the run reached its limit of ${l.maxIrreversibleCalls} irreversible calls`],
    [has(p, 'spend') && (c.spendCalls + 1 > l.maxSpendCalls || c.spendUsd + p.spendUsdPerCall > l.maxSpendUsd), 'limit_spend', `the run reached its spend limit (${l.maxSpendCalls} calls, USD ${l.maxSpendUsd})`],
  ];
  const hit = checks.find(([breached]) => breached);
  return hit ? { verdict: 'deny', rule: hit[1], reason: hit[2] } : undefined;
}

/** Why the call needs a human, or undefined when the policy lets it run on its own. */
function needsHuman(input: ToolPolicyInput): { rule: ToolPolicyRule; reason: string } | undefined {
  const classes = [...input.profile.classes];
  const readOnly = classes.every((risk) => risk === 'read_only' || risk === 'external_network') && classes.includes('read_only');
  const sideEffect = classes.some((risk) => SIDE_EFFECT_CLASSES.has(risk)) && !(readOnly && input.limits.taintedReads === 'allow');
  if (input.tainted && sideEffect) {
    return {
      rule: 'tainted_argument_to_side_effect',
      reason: `an argument of '${input.toolName}' carries data the run read from an untrusted source into a call with an external effect`,
    };
  }
  if (has(input.profile, 'irreversible')) {
    return { rule: 'irreversible_requires_approval', reason: `'${input.toolName}' has an irreversible effect` };
  }
  return undefined;
}

export function evaluateToolCall(input: ToolPolicyInput): ToolPolicyDecision {
  const breach = limitBreach(input);
  if (breach) return breach;
  const human = needsHuman(input);
  if (!human) return { verdict: 'allow', rule: 'within_policy' };
  switch (input.approval) {
    case 'approved':
      return { verdict: 'allow', rule: 'approved_by_human' };
    case 'denied':
      return { verdict: 'deny', rule: 'denied_by_human', reason: `a human denied the call: ${human.reason}` };
    case 'mismatch':
      return { verdict: 'deny', rule: 'approval_bound_to_other_arguments', reason: 'the approval was given for different arguments' };
    default:
      if (!input.approvalAvailable) {
        return { verdict: 'deny', rule: 'approval_unavailable', reason: `${human.reason} and this run cannot wait for a human approval` };
      }
      return { verdict: 'require_approval', rule: human.rule, reason: human.reason };
  }
}

/** Count an executed call against the run's limits. */
export function commitToolCall(counters: ToolPolicyCounters, profile: ToolRiskProfile): void {
  counters.calls += 1;
  if (has(profile, 'external_network')) counters.externalNetwork += 1;
  if (has(profile, 'file_write')) counters.fileWrites += 1;
  if (has(profile, 'irreversible')) counters.irreversible += 1;
  if (has(profile, 'spend')) {
    counters.spendCalls += 1;
    counters.spendUsd += profile.spendUsdPerCall;
  }
}

/** Canonical JSON: keys sorted at every level, so the same arguments always hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The digest an approval is bound to: the tool and its resolved arguments. */
export function toolCallDigest(toolName: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(`${toolName}\u0000${canonicalJson(args)}`).digest('hex');
}
