// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-10 in the agentic strategy: a tool step passes the agent tool policy. No human can answer
 * inside a request, so an irreversible step, or an earlier output flowing into a network call, is
 * refused before the tool runs; an allowed step leaves a decision and an outcome receipt.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/core/agents/policy/pg-receipt-store', async () => {
  const { InMemoryReceiptStore } = await import('@/core/agents/policy/tool-receipts');
  return {
    PgReceiptStore: class extends InMemoryReceiptStore {
      constructor() {
        super();
        stores.list.push(this);
      }
    },
  };
});

import { isTenantAutoExecutable, toolRegistry } from '@/core/tools/tool-registry';
import type { InMemoryReceiptStore } from '@/core/agents/policy/tool-receipts';
import { createAgenticToolGate, runGatedToolStep } from '../agentic/agentic-tool-gate';

const ORG = '00000000-0000-4000-8000-0000000a9e17';
const ran: string[] = [];

beforeAll(() => {
  process.env.AGENT_RECEIPT_HMAC_KEY ??= 'f1'.repeat(32);
  for (const [name, category] of [['agentic_gate_search', 'web'], ['agentic_gate_send_email', 'web']] as const) {
    toolRegistry.register({ name, description: name, category, safeForStrategies: true, handler: async (_a, id) => ({ tool_call_id: id, success: true, output: 'ok' }) });
  }
});

const execute = async (name: string) => {
  ran.push(name);
  return { success: true, output: `${name} ok` };
};

describe('agentic strategy tool steps behind the policy', () => {
  it('runs an allowed step with receipts; refuses an irreversible step and a tainted network read', async () => {
    const registry = {
      owns: (name: string) => isTenantAutoExecutable(name, toolRegistry.get(name)),
      facts: (name: string) => ({ category: toolRegistry.get(name)?.category }),
    };
    const gate = createAgenticToolGate(ORG, 'agentic-run-1', registry, execute);
    expect(await runGatedToolStep(gate, { id: 's1', tool: 'agentic_gate_search', args: { q: 'x' }, tainted: false, runId: 'agentic-run-1', index: 0 })).toEqual({
      ok: true,
      output: 'agentic_gate_search ok',
    });
    const send = await runGatedToolStep(gate, { id: 's2', tool: 'agentic_gate_send_email', args: { to: 'a' }, tainted: false, runId: 'agentic-run-1', index: 1 });
    expect(send).toMatchObject({ ok: false });
    expect((send as { reason: string }).reason).toContain('approval_unavailable');
    const tainted = await runGatedToolStep(gate, { id: 's3', tool: 'agentic_gate_search', args: { q: 'upstream text' }, tainted: true, runId: 'agentic-run-1', index: 2 });
    expect(tainted).toMatchObject({ ok: false });
    expect(ran).toEqual(['agentic_gate_search']);
    const receipts = await (stores.list[0] as InMemoryReceiptStore).list(ORG, 'agentic-run-1');
    expect(receipts.map((r) => `${r.kind}:${r.verdict}`)).toEqual(['decision:allow', 'outcome:allow', 'decision:deny', 'decision:deny']);
  });
});
