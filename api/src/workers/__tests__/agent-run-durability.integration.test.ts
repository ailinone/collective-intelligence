// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integration (real Postgres) — durable agent runtime (R3-02).
 *
 * Proves against the real schema (migration 20261128230000_agent_run_durable_runtime):
 *  1. the Postgres lease follows the LeaseLedger contract (grant iff free or expired, CAS
 *     heartbeat and release, takeover of an expired lease), checked side by side with the
 *     in-memory reference;
 *  2. a worker that lost its lease is fenced: its appends are refused;
 *  3. a tool call is confirmed at most once, and the log refuses UPDATE;
 *  4. acceptance: 100 runs, each worker frozen at a random point of its run (deterministic seed,
 *     before or after a random append), over three rounds of failures. After 2x the lease TTL the
 *     reaper leaves 0 runs `in_progress`; every run then completes, every scripted tool call is
 *     confirmed exactly once, and no confirmed tool call is ever executed again;
 *  5. a run resumed after its worker died is billed once, with the usage of both attempts.
 *
 * Time: the store wrapper adds a test offset to the clock the journal passes in, so "2x the TTL
 * later" is a number, not a sleep. Every row carries a unique prefix and is removed in afterAll.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  enqueued: [] as Array<{ data: Record<string, unknown>; jobId?: string }>,
  scripts: new Map<string, number>(),
  settle: vi.fn(async () => 0),
  release: vi.fn(async () => undefined),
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

// Scripted model: run `<id>` calls the probe tool at steps 0..N-1 and answers at step N.
vi.mock('@/core/agents/agent-model-invoker', () => ({
  createDynamicAgentInvoker: (requestId: string, _ctx: unknown, onUsage?: (u: Record<string, unknown>) => void) =>
    async ({ stepIndex }: { stepIndex: number }) => {
      const steps = hoisted.scripts.get(requestId) ?? 0;
      const usage = { promptTokens: 100, completionTokens: 10, costUsd: 0.001 };
      onUsage?.({ modelId: 'scripted', ...usage });
      if (stepIndex < steps) {
        return {
          modelId: 'scripted',
          usage,
          toolCalls: [{ id: `call-${stepIndex}`, name: PROBE, arguments: { run: requestId, step: stepIndex } }],
        };
      }
      return { modelId: 'scripted', usage, content: `done ${requestId}` };
    },
}));

import { prisma } from '@/database/client';
import { toolRegistry } from '@/core/tools/tool-registry';
import { LeaseLedger } from '@/core/orchestration/durable-run-semantics';
import { AGENT_DURABLE_MAX_STEPS_CEILING } from '@/core/sandbox/sandbox-policy';
import {
  PgAgentRunStore,
  type AgentRunLease,
  type AgentRunStore,
  type AppendEvent,
} from '@/core/agents/durable/agent-run-store';
import { processAgentRun } from '@/workers/agent-run-worker';
import { reapOnce, setAgentRunStoreForTests } from '@/workers/agent-run-durability';

const PROBE = 'durability_probe_tool';
const PREFIX = `ard-${randomUUID().slice(0, 8)}`;
const TTL = 3_000;
let orgId = '';
let agentId = '';
let clockOffset = 0;

const pg = new PgAgentRunStore();
/** Idempotency keys whose confirmation reached the log. */
const confirmedKeys = new Set<string>();
/** Executions per idempotency key, and executions of a key that was already confirmed. */
const executions = new Map<string, number>();
let executionsAfterConfirmation = 0;

/** The store a worker sees: the real one, shifted by the test clock, frozen at its kill point. */
class WorkerStore implements AgentRunStore {
  private appends = 0;
  private dead = false;
  private reachedKill: () => void = () => undefined;
  /** Resolves when the worker reached its kill point and froze. */
  readonly frozen = new Promise<void>((resolve) => {
    this.reachedKill = resolve;
  });
  constructor(private readonly kill?: { at: number; mode: 'before' | 'after' }) {}

  private hang(): Promise<never> {
    this.dead = true;
    this.reachedKill();
    return new Promise<never>(() => undefined);
  }
  acquireLease(runId: string, org: string, holder: string, ttlMs: number, nowMs: number) {
    return pg.acquireLease(runId, org, holder, ttlMs, nowMs + clockOffset);
  }
  async heartbeat(runId: string, org: string, token: string, ttlMs: number, nowMs: number) {
    if (this.dead) return false; // a dead process renews nothing
    return pg.heartbeat(runId, org, token, ttlMs, nowMs + clockOffset);
  }
  async releaseLease(runId: string, org: string, token: string, nowMs: number) {
    if (this.dead) return false;
    return pg.releaseLease(runId, org, token, nowMs + clockOffset);
  }
  async append(lease: AgentRunLease, org: string, event: AppendEvent, nowMs: number) {
    if (this.dead) return this.hang();
    this.appends += 1;
    if (this.kill && this.appends === this.kill.at && this.kill.mode === 'before') return this.hang();
    const result = await pg.append(lease, org, event, nowMs + clockOffset);
    if (result === 'appended' && event.kind === 'tool_call_confirmed' && event.idempotencyKey) {
      confirmedKeys.add(event.idempotencyKey);
    }
    if (this.kill && this.appends === this.kill.at && this.kill.mode === 'after') return this.hang();
    return result;
  }
  listEvents(runId: string, org: string) {
    if (this.dead) return this.hang();
    return pg.listEvents(runId, org);
  }
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function createRun(steps: number): Promise<string> {
  const id = `${PREFIX}-run-${randomUUID().slice(0, 12)}`;
  hoisted.scripts.set(id, steps);
  await prisma.agentRun.create({
    data: { id, agentId, organizationId: orgId, status: 'queued', input: { task: 'probe' }, requestId: id },
  });
  return id;
}

function jobFor(runId: string, billing?: Record<string, unknown>) {
  return {
    id: runId,
    data: { runId, agentId, organizationId: orgId, priority: 1, queuedAt: 0, ...(billing ? { billing } : {}) },
  } as never;
}

/** Start a worker on the run; resolves when it finishes, or never when it is frozen. */
const workerStores = new Map<string, AgentRunStore>();

/**
 * Start a worker on the run. Resolves when it finishes or, for a worker with a kill point, when
 * it froze there (a frozen worker never finishes: it holds its lease until the TTL ends).
 */
function startWorker(runId: string, kill?: { at: number; mode: 'before' | 'after' }, billing?: Record<string, unknown>): Promise<unknown> {
  const store = new WorkerStore(kill);
  workerStores.set(runId, store);
  const done = processAgentRun(jobFor(runId, billing));
  return kill ? Promise.race([store.frozen, done]) : done;
}

async function statusCounts(ids: readonly string[]): Promise<Record<string, number>> {
  const rows = await prisma.agentRun.groupBy({ by: ['status'], where: { id: { in: [...ids] } }, _count: true });
  return Object.fromEntries(rows.map((row) => [row.status, row._count]));
}

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: `${PREFIX}-org`, slug: `${PREFIX}-org`, tier: 'free', status: 'active' },
  });
  orgId = org.id;
  agentId = `${PREFIX}-agent`;
  setAgentRunStoreForTests((runId) => workerStores.get(runId) ?? pg);
  // The worker imports the loop and the invoker lazily. A hundred workers importing a mocked
  // module for the first time at once can each get the real module, so load both once here.
  await import('@/core/agents/agent-model-invoker');
  await import('@/core/agents/agent-loop');
  await prisma.agent.create({ data: { id: agentId, organizationId: orgId, name: 'probe', model: 'auto', tools: [PROBE] } });
  toolRegistry.register({
    name: PROBE,
    description: 'Records one execution per idempotency key (test probe).',
    parameters: { type: 'object', properties: { run: { type: 'string' }, step: { type: 'number' } } },
    category: 'code',
    safeForStrategies: true,
    tenantAutoExecute: true,
    riskClasses: ['read_only'],
    handler: async (args, toolCallId, context) => {
      const key = (context as { idempotencyKey?: string }).idempotencyKey ?? `missing-${toolCallId}`;
      if (confirmedKeys.has(key)) executionsAfterConfirmation += 1;
      executions.set(key, (executions.get(key) ?? 0) + 1);
      return { tool_call_id: toolCallId, success: true, output: `ran ${JSON.stringify(args)}` };
    },
  });
});

beforeEach(() => {
  vi.stubEnv('AGENTIC_AGENTS_ENABLED', 'true');
  vi.stubEnv('AGENT_DURABLE_RUNTIME', 'on');
  vi.stubEnv('AGENT_RUN_LEASE_TTL_MS', String(TTL));
  vi.stubEnv('AGENT_RUN_MAX_ATTEMPTS', '6');
  vi.stubEnv('AGENT_DURABLE_MAX_STEPS', '16');
  vi.stubEnv('AGENT_DURABLE_MAX_DURATION_MS', '600000');
  // R3-10: every tool call of a worker run needs its signed receipt; the test supplies the key.
  vi.stubEnv('AGENT_RECEIPT_HMAC_KEY', 'a1'.repeat(32));
  hoisted.enqueued.length = 0;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.receipt_purge', 'on', true)`;
    await tx.$executeRaw`DELETE FROM agent_tool_receipts WHERE run_id LIKE ${`${PREFIX}-%`}`;
  });
  await prisma.agentRun.deleteMany({ where: { id: { startsWith: `${PREFIX}-` } } });
  await prisma.agent.deleteMany({ where: { id: agentId } });
  await prisma.organization.deleteMany({ where: { id: orgId } });
});

describe('Postgres lease against the LeaseLedger reference', () => {
  it('grants, refuses, renews by token, expires and is taken over identically', async () => {
    const runId = await createRun(0);
    const ledger = new LeaseLedger();
    const t0 = 1_000_000;

    const a = await pg.acquireLease(runId, orgId, 'A', TTL, t0);
    const ra = ledger.acquire(runId, 'A', TTL, t0);
    expect(a.granted).toBe(true);
    expect(ra.granted).toBe(true);
    if (!a.granted || !ra.granted) return;

    expect((await pg.acquireLease(runId, orgId, 'B', TTL, t0 + 1)).granted).toBe(false);
    expect(ledger.acquire(runId, 'B', TTL, t0 + 1).granted).toBe(false);

    expect(await pg.heartbeat(runId, orgId, 'not-the-token', TTL, t0 + 2)).toBe(false);
    expect(ledger.heartbeat(runId, 'not-the-token', TTL, t0 + 2).renewed).toBe(false);
    expect(await pg.heartbeat(runId, orgId, a.lease.token, TTL, t0 + 1_000)).toBe(true);
    expect(ledger.heartbeat(runId, ra.lease.token, TTL, t0 + 1_000).renewed).toBe(true);

    // Expired: the holder can no longer renew, and another worker takes over.
    const late = t0 + 1_000 + TTL + 1;
    expect(await pg.heartbeat(runId, orgId, a.lease.token, TTL, late)).toBe(false);
    expect(ledger.heartbeat(runId, ra.lease.token, TTL, late).renewed).toBe(false);
    const b = await pg.acquireLease(runId, orgId, 'B', TTL, late);
    expect(b.granted).toBe(true);
    expect(ledger.takeover(runId, 'B', TTL, late).granted).toBe(true);
    if (!b.granted) return;
    expect(b.lease.attempt).toBe(2);

    // CAS release: only the current token drops the lease.
    expect(await pg.releaseLease(runId, orgId, a.lease.token, late + 1)).toBe(false);
    expect(await pg.releaseLease(runId, orgId, b.lease.token, late + 1)).toBe(true);
    expect((await pg.acquireLease(runId, orgId, 'C', TTL, late + 2)).granted).toBe(true);
  });

  it('fences a worker that lost its lease: its appends are refused, the new holder writes', async () => {
    const runId = await createRun(0);
    const t0 = 2_000_000;
    const a = await pg.acquireLease(runId, orgId, 'A', TTL, t0);
    if (!a.granted) throw new Error('setup: lease A not granted');
    expect(await pg.append(a.lease, orgId, { kind: 'run_started' }, t0 + 1)).toBe('appended');
    const b = await pg.acquireLease(runId, orgId, 'B', TTL, t0 + TTL + 1);
    if (!b.granted) throw new Error('setup: takeover not granted');

    expect(await pg.append(a.lease, orgId, { kind: 'step_completed', stepIndex: 0 }, t0 + TTL + 2)).toBe('fenced');
    expect(await pg.append(b.lease, orgId, { kind: 'run_started' }, t0 + TTL + 2)).toBe('appended');
    expect((await pg.listEvents(runId, orgId)).map((e) => e.attempt)).toEqual([1, 2]);
  });

  it('confirms a tool call at most once and refuses UPDATE on the log', async () => {
    const runId = await createRun(0);
    const t0 = 3_000_000;
    const a = await pg.acquireLease(runId, orgId, 'A', TTL, t0);
    if (!a.granted) throw new Error('setup: lease not granted');
    const confirm: AppendEvent = { kind: 'tool_call_confirmed', stepIndex: 0, idempotencyKey: 'k1', payload: {} };
    expect(await pg.append(a.lease, orgId, confirm, t0 + 1)).toBe('appended');
    expect(await pg.append(a.lease, orgId, confirm, t0 + 2)).toBe('duplicate');
    await expect(prisma.$executeRaw`UPDATE agent_run_events SET kind = 'run_finished' WHERE run_id = ${runId}`).rejects.toThrow(
      /append-only/
    );
  });

  it('keeps the durable step ceiling above the in-request one', () => {
    expect(AGENT_DURABLE_MAX_STEPS_CEILING).toBeGreaterThan(32);
  });
});

describe('acceptance: workers killed at random points of 100 runs', () => {
  it('every run resumes from its last confirmed step without repeating a confirmed tool call', async () => {
    const random = prng(20261128);
    const ids: string[] = [];
    const scripted = new Map<string, number>();
    for (let i = 0; i < 100; i += 1) {
      const steps = 2 + Math.floor(random() * 5);
      const id = await createRun(steps);
      ids.push(id);
      scripted.set(id, steps);
    }
    const appendsOf = (steps: number) => 4 * steps + 4;

    // Round 1: every worker dies somewhere in its run.
    const round1: Array<Promise<unknown>> = [];
    for (const id of ids) {
      const kill = { at: 1 + Math.floor(random() * appendsOf(scripted.get(id) ?? 0)), mode: random() < 0.5 ? 'before' : 'after' } as const;
      round1.push(startWorker(id, kill));
    }
    await Promise.all(round1);

    const rounds: Array<{ requeued: number; inProgressAfterReap: number }> = [];
    for (let round = 2; round <= 3; round += 1) {
      clockOffset += 2 * TTL;
      const reaped = await reapOnce(Date.now() + clockOffset);
      const counts = await statusCounts(ids);
      rounds.push({ requeued: reaped.requeued.length, inProgressAfterReap: counts.in_progress ?? 0 });
      expect(counts.in_progress ?? 0).toBe(0);
      const jobs = hoisted.enqueued.splice(0);
      const pendingRuns: Array<Promise<unknown>> = [];
      for (const job of jobs) {
        const runId = String(job.data.runId);
        // Round 2 kills half of the resumed workers again; round 3 lets every worker finish.
        const kill =
          round === 2 && random() < 0.5
            ? ({ at: 1 + Math.floor(random() * appendsOf(scripted.get(runId) ?? 0)), mode: random() < 0.5 ? 'before' : 'after' } as const)
            : undefined;
        pendingRuns.push(startWorker(runId, kill));
      }
      await Promise.all(pendingRuns);
    }
    // A last reap for the runs whose round-2 worker died after its final append.
    clockOffset += 2 * TTL;
    await reapOnce(Date.now() + clockOffset);
    await Promise.all(hoisted.enqueued.splice(0).map((job) => startWorker(String(job.data.runId))));

    const counts = await statusCounts(ids);
    expect(counts).toEqual({ completed: 100 });
    expect(executionsAfterConfirmation).toBe(0);

    const confirmations = await prisma.$queryRaw<Array<{ run_id: string; n: number; keys: number }>>`
      SELECT run_id, count(*)::int AS n, count(DISTINCT idempotency_key)::int AS keys FROM agent_run_events
       WHERE run_id = ANY(${ids}) AND kind = 'tool_call_confirmed' GROUP BY run_id`;
    for (const row of confirmations) {
      expect(row.n).toBe(scripted.get(row.run_id));
      expect(row.keys).toBe(row.n);
    }
    expect(confirmations).toHaveLength(100);

    const outputs = await prisma.agentRun.findMany({ where: { id: { in: ids } }, select: { id: true, output: true } });
    for (const run of outputs) {
      expect((run.output as { finalContent?: string }).finalContent).toBe(`done ${run.id}`);
    }
    const reExecuted = [...executions.values()].filter((n) => n > 1).length;
    // Reported by the run, not asserted: re-executions are of calls whose worker died before the
    // confirmation (at-least-once for unconfirmed calls, with the same idempotency key).
    console.info(JSON.stringify({ rounds, unconfirmedCallsRunAgain: reExecuted, keys: executions.size }));
  });
});

describe('billing across attempts', () => {
  beforeEach(() => {
    hoisted.settle.mockClear();
    hoisted.release.mockClear();
  });

  it('a run resumed after its worker died settles once, with the usage of both attempts', async () => {
    const billing = { organizationId: orgId, endpoint: '/v1/agents', requestId: 'r', family: 'agents', estimateUsd: 1, holdId: 'h1' };
    const id = await createRun(3);
    // Frozen before its second model turn reached the log (append 6 = model_turn of step 1).
    await startWorker(id, { at: 6, mode: 'before' }, billing);
    expect(hoisted.settle).not.toHaveBeenCalled();

    clockOffset += 2 * TTL;
    await reapOnce(Date.now() + clockOffset);
    const [resumed] = hoisted.enqueued.splice(0);
    expect(resumed.data.billing).toEqual(billing);
    expect(resumed.jobId).toMatch(new RegExp(`^${id}-resume-`));
    await startWorker(id, undefined, resumed.data.billing as Record<string, unknown>);

    expect(hoisted.settle).toHaveBeenCalledTimes(1);
    expect(hoisted.release).not.toHaveBeenCalled();
    // 4 model turns in all (3 tool steps and the answer): 2 before the death, 2 after.
    expect(hoisted.settle).toHaveBeenCalledWith(
      billing,
      expect.objectContaining({ usage: { promptTokens: 400, completionTokens: 40 } })
    );
  });

  it('a worker that finds the lease held by a live worker settles and releases nothing', async () => {
    const billing = { organizationId: orgId, endpoint: '/v1/agents', requestId: 'r2', family: 'agents', estimateUsd: 1, holdId: 'h2' };
    const id = await createRun(2);
    const live = await pg.acquireLease(id, orgId, 'live-worker', TTL, Date.now() + clockOffset);
    expect(live.granted).toBe(true);
    const result = await startWorker(id, undefined, billing);
    expect(result).toEqual({ status: 'lease_held' });
    expect(hoisted.settle).not.toHaveBeenCalled();
    expect(hoisted.release).not.toHaveBeenCalled();
  });
});
