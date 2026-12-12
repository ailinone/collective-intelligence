// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integration (real Postgres) — a tool call that needs a human (R3-09, R3-10).
 *
 *  1. An agent run whose model asks for an irreversible call pauses in `requires_action`, with the
 *     call recorded as a pending approval and its decision receipt persisted; the tool did not run.
 *  2. The pause survives a restart: nothing lives in the worker. The decision (through the
 *     approval service, as the route calls it) puts the run back in the queue under a new hold,
 *     and a fresh worker resumes it from the event log: the approved call runs exactly once and the
 *     run completes. Each hold is billed for its own model turns only.
 *  3. Another tenant cannot decide, list or read the receipts of the run; a decision is taken once.
 *  4. The receipts in Postgres form one verifiable chain per run, even when appended concurrently,
 *     and the table refuses UPDATE and DELETE.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  enqueued: [] as Array<{ data: Record<string, unknown>; jobId?: string }>,
  settle: vi.fn(async (..._args: unknown[]) => 0),
  release: vi.fn(async () => undefined),
  executed: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/services/agent-run-queue-service', () => ({
  agentRunQueueService: {
    isAvailable: () => true,
    enqueue: vi.fn(async (data: Record<string, unknown>, options?: { jobId?: string }) => {
      hoisted.enqueued.push({ data, jobId: options?.jobId });
      return { position: 0 };
    }),
    removeJob: vi.fn(),
    startWorkers: vi.fn(),
    stopWorkers: vi.fn(),
  },
}));
vi.mock('@/core/orchestration/decision-audit', () => ({ writeDecisionAudit: vi.fn() }));
vi.mock('@/services/paid-route-admission', () => ({
  keepPaidHoldAlive: () => () => undefined,
  settlePaidHandOff: hoisted.settle,
  releasePaidHandOff: hoisted.release,
}));
// Scripted model: step 0 asks to send an email (irreversible), step 1 answers.
vi.mock('@/core/agents/agent-model-invoker', () => ({
  createDynamicAgentInvoker: (_requestId: string, _ctx: unknown, onUsage?: (u: Record<string, unknown>) => void) =>
    async ({ stepIndex }: { stepIndex: number }) => {
      const usage = { promptTokens: 100, completionTokens: 10, costUsd: 0.002 };
      onUsage?.({ modelId: 'scripted', ...usage });
      if (stepIndex === 0) return { modelId: 'scripted', usage, toolCalls: [{ id: 'call-0', name: SEND, arguments: { to: 'ops@example.test' } }] };
      return { modelId: 'scripted', usage, content: 'email sent' };
    },
}));

import { prisma } from '@/database/client';
import { toolRegistry } from '@/core/tools/tool-registry';
import { processAgentRun } from '@/workers/agent-run-worker';
import { failRunsWithExpiredApprovals } from '@/workers/agent-run-durability';
import { PgApprovalStore } from '@/core/agents/approvals/approval-store';
import { AgentApprovalService } from '@/services/agent-approval-service';
import { PgReceiptStore } from '@/core/agents/policy/pg-receipt-store';
import { receiptKeyFor, sealReceipt, verifyReceiptChain } from '@/core/agents/policy/tool-receipts';

const SEND = 'approval_probe_send_email';
const PREFIX = `apr-${randomUUID().slice(0, 8)}`;
let orgA = '';
let orgB = '';
let agentId = '';
const service = new AgentApprovalService();

function job(runId: string, requestId: string) {
  return {
    id: `${runId}-${requestId}`,
    data: {
      runId,
      agentId,
      organizationId: orgA,
      priority: 1,
      queuedAt: 0,
      billing: { requestId, organizationId: orgA, holdId: `hold-${requestId}` },
    },
  } as never;
}

beforeAll(async () => {
  const [a, b] = await Promise.all([
    prisma.organization.create({ data: { name: `${PREFIX}-a`, slug: `${PREFIX}-a`, tier: 'free', status: 'active' } }),
    prisma.organization.create({ data: { name: `${PREFIX}-b`, slug: `${PREFIX}-b`, tier: 'free', status: 'active' } }),
  ]);
  orgA = a.id;
  orgB = b.id;
  agentId = `${PREFIX}-agent`;
  await import('@/core/agents/agent-model-invoker');
  await import('@/core/agents/agent-loop');
  await prisma.agent.create({ data: { id: agentId, organizationId: orgA, name: 'mailer', model: 'auto', tools: [SEND] } });
  toolRegistry.register({
    name: SEND,
    description: 'Sends an email (test probe).',
    parameters: { type: 'object', properties: { to: { type: 'string' } } },
    category: 'web',
    safeForStrategies: true,
    handler: async (args, toolCallId) => {
      hoisted.executed.push(args);
      return { tool_call_id: toolCallId, success: true, output: 'queued for delivery' };
    },
  });
});

beforeEach(() => {
  vi.stubEnv('AGENTIC_AGENTS_ENABLED', 'true');
  vi.stubEnv('AGENT_DURABLE_RUNTIME', 'on');
  vi.stubEnv('AGENT_RECEIPT_HMAC_KEY', 'b2'.repeat(32));
  vi.stubEnv('AGENT_DURABLE_MAX_STEPS', '6');
  hoisted.enqueued.length = 0;
  hoisted.executed.length = 0;
  hoisted.settle.mockClear();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.receipt_purge', 'on', true)`;
    await tx.$executeRaw`DELETE FROM agent_tool_receipts WHERE run_id LIKE ${`${PREFIX}-%`}`;
  });
  await prisma.agentRun.deleteMany({ where: { id: { startsWith: `${PREFIX}-` } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
});

describe('a run paused for a human approval', () => {
  it('pauses, survives a restart, resumes once approved and runs the call exactly once', async () => {
    const runId = `${PREFIX}-r1`;
    await prisma.agentRun.create({ data: { id: runId, agentId, organizationId: orgA, status: 'queued', input: { task: 'email ops' } } });

    const first = await processAgentRun(job(runId, 'hold-1'));
    expect(first.status).toBe('requires_action');
    expect(hoisted.executed).toEqual([]);
    const paused = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(paused.status).toBe('requires_action');
    expect(paused.output).toMatchObject({ requiredAction: { type: 'tool_approval', toolName: SEND } });
    // The first hold is settled for the one model turn it paid for.
    expect(hoisted.settle).toHaveBeenCalledTimes(1);
    expect(hoisted.settle.mock.calls[0][0]).toMatchObject({ requestId: 'hold-1' });
    expect(hoisted.settle.mock.calls[0][1]).toMatchObject({ costUsd: 0.002 });

    const approvals = await service.list(orgA, runId);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ status: 'pending', tool_name: SEND, rule: 'irreversible_requires_approval' });

    // Another tenant cannot see or decide it.
    await expect(service.list(orgB, runId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.decide({ organizationId: orgB, runId, approvalId: String(approvals[0].id), decision: 'approved', actor: 'intruder', note: null })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.receiptsOf(orgB, runId)).rejects.toMatchObject({ statusCode: 404 });

    // "Restart": nothing of the first worker is reused; the decision only touches Postgres and the queue.
    const decided = await service.decide({
      organizationId: orgA,
      runId,
      approvalId: String(approvals[0].id),
      decision: 'approved',
      actor: 'admin-1',
      note: 'ok',
      billing: { requestId: 'hold-2', organizationId: orgA, holdId: 'hold-hold-2' } as never,
    });
    expect(decided.approval).toMatchObject({ status: 'approved' });
    expect(decided.run).toMatchObject({ status: 'queued' });
    expect(hoisted.enqueued).toHaveLength(1);
    expect(hoisted.enqueued[0].data).toMatchObject({ runId, billing: { requestId: 'hold-2' } });
    await expect(
      service.decide({ organizationId: orgA, runId, approvalId: String(approvals[0].id), decision: 'denied', actor: 'admin-2', note: null })
    ).rejects.toMatchObject({ statusCode: 409 });

    const second = await processAgentRun(job(runId, 'hold-2'));
    expect(second.status).toBe('completed');
    expect(hoisted.executed).toEqual([{ to: 'ops@example.test' }]);
    const done = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(done.output).toMatchObject({ finalContent: 'email sent' });
    // The second hold pays only for the turn after the pause (the paused turn was replayed, not re-run).
    expect(hoisted.settle).toHaveBeenCalledTimes(2);
    expect(hoisted.settle.mock.calls[1][0]).toMatchObject({ requestId: 'hold-2' });
    expect(hoisted.settle.mock.calls[1][1]).toMatchObject({ costUsd: 0.002 });

    const { receipts, verification } = await service.receiptsOf(orgA, runId);
    expect(verification).toEqual({ valid: true, count: receipts.length });
    expect(receipts.map((r) => [r.kind, r.verdict, r.rule])).toEqual([
      ['decision', 'require_approval', 'irreversible_requires_approval'],
      ['decision', 'allow', 'approved_by_human'],
      ['outcome', 'allow', 'approved_by_human'],
    ]);
    const events = await service.eventsOf(orgA, runId, 0);
    expect(events.map((e) => e.type)).toContain('TOOL_CALL_END');
    expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', stop_reason: 'success' });
  });
});

describe('an approval nobody decided', () => {
  it('expires, and the reaper fails the paused run (nothing resumes without a decision)', async () => {
    const runId = `${PREFIX}-r2`;
    await prisma.agentRun.create({ data: { id: runId, agentId, organizationId: orgA, status: 'requires_action', input: { task: 'x' } } });
    await new PgApprovalStore().request({
      organizationId: orgA,
      runId,
      stepIndex: 0,
      toolCallId: 'c',
      idempotencyKey: `${PREFIX}-k`,
      toolName: SEND,
      callDigest: 'd'.repeat(64),
      riskClasses: ['irreversible'],
      rule: 'irreversible_requires_approval',
      reason: 'test',
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(await failRunsWithExpiredApprovals(new Date())).toContain(runId);
    const run = await prisma.agentRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run.status).toBe('failed');
    expect(run.error).toMatchObject({ code: 'approval_expired' });
    expect((await service.list(orgA, runId))[0]).toMatchObject({ status: 'expired' });
  });
});

describe('receipts in Postgres', () => {
  it('concurrent appends form one chain; UPDATE and DELETE are refused', async () => {
    const store = new PgReceiptStore();
    const runId = `${PREFIX}-chain`;
    const key = receiptKeyFor(orgA);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.append(orgA, runId, (previous) =>
          sealReceipt(key, { organizationId: orgA, runId, previous, now: new Date() }, {
            kind: 'decision',
            toolName: 't',
            toolCallId: `c${i}`,
            idempotencyKey: `k${i}`,
            verdict: 'allow',
            rule: 'within_policy',
            riskClasses: ['read_only'],
            argsDigest: 'a'.repeat(64),
            resultDigest: null,
            success: null,
            policyVersion: 'tool-policy/1',
          })
        )
      )
    );
    const list = await store.list(orgA, runId);
    expect(list.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(verifyReceiptChain(orgA, list, key)).toEqual({ valid: true, count: 10 });
    expect(await store.list(orgB, runId)).toEqual([]);
    await expect(prisma.$executeRaw`UPDATE agent_tool_receipts SET verdict = 'deny' WHERE run_id = ${runId}`).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`DELETE FROM agent_tool_receipts WHERE run_id = ${runId}`).rejects.toThrow(/append-only/);
  });
});
