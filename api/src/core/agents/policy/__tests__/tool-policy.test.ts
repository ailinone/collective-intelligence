// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-10: the deterministic tool policy, the risk classes and the signed receipts.
 */

import { describe, expect, it } from 'vitest';
import { TOOL_RISK_CLASSES, isRiskClass, riskProfileFor, SIDE_EFFECT_CLASSES } from '../tool-risk';
import {
  canonicalJson,
  commitToolCall,
  emptyCounters,
  evaluateToolCall,
  resolveToolPolicyLimits,
  toolCallDigest,
  type ToolPolicyInput,
} from '../tool-policy';
import {
  GENESIS_HASH,
  InMemoryReceiptStore,
  ReceiptKeyUnavailableError,
  digestOf,
  receiptKeyFor,
  receiptMode,
  sealReceipt,
  verifyReceiptChain,
  type ToolReceipt,
} from '../tool-receipts';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000b2';
const KEY_ENV = { AGENT_RECEIPT_HMAC_KEY: 'ab'.repeat(32) } as NodeJS.ProcessEnv;

function input(overrides: Partial<ToolPolicyInput> = {}): ToolPolicyInput {
  return {
    toolName: 'web_search',
    profile: riskProfileFor('web_search', { category: 'web' }),
    tainted: false,
    counters: emptyCounters(),
    limits: resolveToolPolicyLimits({} as NodeJS.ProcessEnv),
    approvalAvailable: true,
    approval: 'none',
    ...overrides,
  };
}

describe('risk classes', () => {
  it('derives from overrides, category and name; an unknown tool gets every effect', () => {
    expect([...riskProfileFor('web_search', { category: 'web' }).classes].sort()).toEqual(['external_network', 'read_only']);
    expect([...riskProfileFor('code_execute', { category: 'code' }).classes]).toEqual(['reversible']);
    expect(riskProfileFor('send_email', { category: 'web' }).classes.has('irreversible')).toBe(true);
    expect(riskProfileFor('delete_record', { riskClasses: ['read_only'] }).classes.has('irreversible')).toBe(true);
    const unknown = riskProfileFor('mystery', undefined);
    expect(unknown.source).toBe('unknown_tool');
    expect([...unknown.classes].sort()).toEqual(['external_network', 'file_write', 'irreversible', 'spend']);
    const general = riskProfileFor('lookup', { category: 'general' });
    expect(general.classes.has('irreversible')).toBe(true);
    expect(TOOL_RISK_CLASSES.every(isRiskClass)).toBe(true);
    expect(isRiskClass('anything')).toBe(false);
    expect(SIDE_EFFECT_CLASSES.has('read_only')).toBe(false);
  });

  it('read_only never survives next to an effect class', () => {
    expect(riskProfileFor('x', { riskClasses: ['read_only', 'spend'] }).classes.has('read_only')).toBe(false);
  });
});

describe('tool policy', () => {
  it('allows a read within the limits', () => {
    expect(evaluateToolCall(input())).toEqual({ verdict: 'allow', rule: 'within_policy' });
  });

  it('asks a human for an irreversible call, and denies it where nobody can answer', () => {
    const profile = riskProfileFor('send_email', { category: 'web' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile }))).toMatchObject({ verdict: 'require_approval', rule: 'irreversible_requires_approval' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile, approvalAvailable: false }))).toMatchObject({ verdict: 'deny', rule: 'approval_unavailable' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile, approval: 'approved' }))).toEqual({ verdict: 'allow', rule: 'approved_by_human' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile, approval: 'denied' }))).toMatchObject({ verdict: 'deny', rule: 'denied_by_human' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile, approval: 'mismatch' }))).toMatchObject({ verdict: 'deny', rule: 'approval_bound_to_other_arguments' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile, approval: 'pending' }))).toMatchObject({ verdict: 'require_approval' });
  });

  it('untrusted data flowing into a side effect needs a human; into a pure read it does not', () => {
    expect(evaluateToolCall(input({ tainted: true }))).toMatchObject({ verdict: 'require_approval', rule: 'tainted_argument_to_side_effect' });
    const relaxed = resolveToolPolicyLimits({ AGENT_TOOL_TAINTED_READS: 'allow' } as NodeJS.ProcessEnv);
    expect(evaluateToolCall(input({ tainted: true, limits: relaxed }))).toMatchObject({ verdict: 'allow' });
    const send = riskProfileFor('send_email', { category: 'web' });
    expect(evaluateToolCall(input({ toolName: 'send_email', profile: send, tainted: true, limits: relaxed }))).toMatchObject({ verdict: 'require_approval', rule: 'tainted_argument_to_side_effect' });
    const pure = riskProfileFor('multiply', { riskClasses: ['read_only'] });
    expect(evaluateToolCall(input({ toolName: 'multiply', profile: pure, tainted: true }))).toMatchObject({ verdict: 'allow' });
  });

  it('hard limits deny before anything else, even with an approval', () => {
    const limits = resolveToolPolicyLimits({ AGENT_TOOL_MAX_CALLS: '2', AGENT_TOOL_MAX_SPEND_USD: '0.5' } as NodeJS.ProcessEnv);
    const counters = emptyCounters();
    const read = riskProfileFor('web_search', { category: 'web' });
    commitToolCall(counters, read);
    commitToolCall(counters, read);
    expect(evaluateToolCall(input({ counters, limits, approval: 'approved' }))).toMatchObject({ verdict: 'deny', rule: 'limit_calls' });
    const spend = riskProfileFor('generate_image', { category: 'image', spendUsdPerCall: 0.4 });
    const spent = emptyCounters();
    commitToolCall(spent, spend);
    expect(spent).toMatchObject({ spendCalls: 1, spendUsd: 0.4, externalNetwork: 1 });
    expect(evaluateToolCall(input({ toolName: 'generate_image', profile: spend, counters: spent, limits }))).toMatchObject({ verdict: 'deny', rule: 'limit_spend' });
    const irreversible = riskProfileFor('send_email', { category: 'web' });
    const many = { ...emptyCounters(), irreversible: 4 };
    expect(evaluateToolCall(input({ toolName: 'send_email', profile: irreversible, counters: many, approval: 'approved' }))).toMatchObject({ rule: 'limit_irreversible' });
  });

  it('the approval digest is canonical over the arguments', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(toolCallDigest('t', { a: 1, b: 2 })).toBe(toolCallDigest('t', { b: 2, a: 1 }));
    expect(toolCallDigest('t', { a: 1 })).not.toBe(toolCallDigest('t', { a: 2 }));
    expect(toolCallDigest('t', { a: 1 })).not.toBe(toolCallDigest('u', { a: 1 }));
  });
});

describe('tool receipts', () => {
  async function chain(count: number, organizationId = ORG): Promise<ToolReceipt[]> {
    const store = new InMemoryReceiptStore();
    const key = receiptKeyFor(organizationId, KEY_ENV);
    for (let i = 0; i < count; i += 1) {
      await store.append(organizationId, 'run_1', (previous) =>
        sealReceipt(key, { organizationId, runId: 'run_1', previous, now: new Date(1_700_000_000_000 + i) }, {
          kind: i % 2 === 0 ? 'decision' : 'outcome',
          toolName: 'web_search',
          toolCallId: `c${i}`,
          idempotencyKey: `k${i}`,
          verdict: 'allow',
          rule: 'within_policy',
          riskClasses: ['external_network', 'read_only'],
          argsDigest: digestOf({ q: i }),
          resultDigest: i % 2 === 1 ? digestOf('out') : null,
          success: i % 2 === 1 ? true : null,
          policyVersion: 'tool-policy/1',
        })
      );
    }
    return store.list(organizationId, 'run_1');
  }

  it('a chain verifies with the organization key and links every receipt to the previous', async () => {
    const receipts = await chain(4);
    expect(receipts[0].prevHash).toBe(GENESIS_HASH);
    expect(receipts[2].prevHash).toBe(receipts[1].hash);
    expect(verifyReceiptChain(ORG, receipts, receiptKeyFor(ORG, KEY_ENV))).toEqual({ valid: true, count: 4 });
  });

  it('an edited, removed, reordered or foreign receipt breaks the verification', async () => {
    const receipts = await chain(4);
    const key = receiptKeyFor(ORG, KEY_ENV);
    const edited = receipts.map((r, i) => (i === 1 ? { ...r, verdict: 'deny' } : r));
    expect(verifyReceiptChain(ORG, edited, key).failure).toEqual({ seq: 2, reason: 'hash' });
    expect(verifyReceiptChain(ORG, [receipts[0], receipts[2], receipts[3]], key).failure?.reason).toBe('sequence');
    const rehashed = receipts.map((r, i) => (i === 1 ? { ...r, mac: '00'.repeat(32) } : r));
    expect(verifyReceiptChain(ORG, rehashed, key).failure).toEqual({ seq: 2, reason: 'signature' });
    expect(verifyReceiptChain(OTHER, receipts, receiptKeyFor(OTHER, KEY_ENV)).failure?.reason).toBe('tenant');
    // Another organization's key cannot sign for this one.
    const foreign = await chain(2, OTHER);
    const swapped = foreign.map((r) => ({ ...r, organizationId: ORG }));
    expect(verifyReceiptChain(ORG, swapped, key).valid).toBe(false);
  });

  it('keys are per organization, need 32 bytes and receipts are required unless off', () => {
    expect(receiptKeyFor(ORG, KEY_ENV).key.equals(receiptKeyFor(OTHER, KEY_ENV).key)).toBe(false);
    expect(() => receiptKeyFor(ORG, { AGENT_RECEIPT_HMAC_KEY: 'short' } as NodeJS.ProcessEnv)).toThrow(ReceiptKeyUnavailableError);
    expect(() => receiptKeyFor(ORG, {} as NodeJS.ProcessEnv)).toThrow(ReceiptKeyUnavailableError);
    expect(receiptMode({} as NodeJS.ProcessEnv)).toBe('required');
    expect(receiptMode({ AGENT_TOOL_RECEIPTS: 'OFF' } as NodeJS.ProcessEnv)).toBe('off');
  });
});
