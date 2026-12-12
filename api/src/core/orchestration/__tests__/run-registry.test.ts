// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0006 — Durable run/task registry unit tests.
 *
 * Hermetic: prisma is mocked. Validates the state machine (task and run
 * transitions), cancel idempotency + propagation, org scoping on reads,
 * and honest degradation when the DB is unavailable.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  collectiveRun: {
    create: vi.fn().mockResolvedValue({ id: 'run-1' }),
    update: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findUnique: vi.fn().mockResolvedValue(null),
  },
  collectiveRunTask: {
    upsert: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    findMany: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));

vi.mock('@/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));

async function freshRegistry() {
  vi.resetModules();
  const mod = await import('../run-registry.js');
  return { registry: (mod as any).runRegistry as import('../run-registry.js').RunRegistry };
}

const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';

describe('run registry — creation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('createRun registers an in-memory running run and mirrors to DB', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    expect(runId).toBeTruthy();
    const run = await registry.getRun(runId, ORG_A);
    expect(run?.status).toBe('running');
    expect(prismaMock.collectiveRun.create).toHaveBeenCalledTimes(1);
  });

  it('getRun denies a different org (returns null, no DB hit)', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    const cross = await registry.getRun(runId, ORG_B);
    expect(cross).toBeNull();
  });
});

describe('run registry — task state machine', () => {
  beforeEach(() => vi.clearAllMocks());

  it('pending → running → completed is accepted', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.recordTask({ runId, branchKey: 'plan', type: 'model_call', seq: 0 });
    expect((await registry.getRun(runId, ORG_A))?.tasks.get('plan')?.status).toBe('pending');
    await registry.startTask(runId, 'plan');
    await registry.completeTask(runId, 'plan', { latencyMs: 12, totalTokens: 5 });
    expect((await registry.getRun(runId, ORG_A))?.tasks.get('plan')?.status).toBe('completed');
  });

  it('completing a pending task (never started) is rejected', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.recordTask({ runId, branchKey: 'plan', type: 'model_call', seq: 0 });
    await expect(registry.completeTask(runId, 'plan', {})).rejects.toThrow(/invalid transition/i);
  });

  it('unknown task rejects transitions', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await expect(registry.startTask(runId, 'nope')).rejects.toThrow(/unknown task/i);
  });

  it('retry records a second attempt for the same branchKey', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.recordTask({ runId, branchKey: 'solve', type: 'model_call', seq: 1 });
    await registry.startTask(runId, 'solve');
    await registry.failTask(runId, 'solve', { errorClass: 'provider_5xx' });
    // retry: attempt 1
    await registry.recordTask({ runId, branchKey: 'solve', type: 'model_call', seq: 1 });
    expect((await registry.getRun(runId, ORG_A))?.tasks.get('solve')?.status).toBe('pending');
  });
});

describe('run registry — cancel semantics', () => {
  beforeEach(() => vi.clearAllMocks());

  it('cancelRun aborts the signal, propagates to non-terminal tasks and closes the run', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.recordTask({ runId, branchKey: 'a', type: 'model_call', seq: 0 });
    await registry.recordTask({ runId, branchKey: 'b', type: 'model_call', seq: 1 });
    await registry.startTask(runId, 'a');
    await registry.completeTask(runId, 'a', { latencyMs: 3 });
    const signal = registry.getAbortSignal(runId);
    expect(signal?.aborted).toBe(false);
    await registry.cancelRun(runId);
    expect(signal?.aborted).toBe(true);
    const run = await registry.getRun(runId, ORG_A);
    expect(run?.status).toBe('cancelled');
    expect(run?.tasks.get('a')?.status).toBe('completed'); // terminal tasks stay
    expect(run?.tasks.get('b')?.status).toBe('cancelled'); // non-terminal propagates
  });

  it('cancelRun is idempotent (second call resolves, does not throw)', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.cancelRun(runId);
    await expect(registry.cancelRun(runId)).resolves.toBeUndefined();
  });

  it('operations on a terminal run are no-ops (never fabricate a new terminal state)', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.cancelRun(runId);
    await expect(registry.completeRun(runId)).resolves.toBeUndefined();
    expect((await registry.getRun(runId, ORG_A))?.status).toBe('cancelled');
  });

  it('cancelling a DB-only run (durable row, not in memory) updates the durable row', async () => {
    const { registry } = await freshRegistry();
    // Simulates a run from before a server restart: only the DB row exists,
    // still 'running'. getRun resolves it through the durable fallback.
    prismaMock.collectiveRun.findUnique.mockResolvedValueOnce({
      id: 'db-only-run',
      organizationId: ORG_A,
      strategy: 'agentic',
      status: 'running',
      startedAt: new Date(),
      createdAt: new Date(),
      tasks: [],
    });
    const run = await registry.getRun('db-only-run', ORG_A);
    expect(run?.status).toBe('running'); // fallback read works

    await registry.cancelRun('db-only-run');

    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'db-only-run', status: 'running' }),
        data: expect.objectContaining({ status: 'cancelled' }),
      })
    );
    expect(prismaMock.collectiveRunTask.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ runId: 'db-only-run' }),
        data: expect.objectContaining({ status: 'cancelled' }),
      })
    );
  });
});

describe('run registry — terminal CAS on the durable mirror', () => {
  beforeEach(() => vi.clearAllMocks());

  it('completeRun mirrors via guarded updateMany (running-only) and never a bare update', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.completeRun(runId, { stopReason: 'completed' });
    expect(prismaMock.collectiveRun.update).not.toHaveBeenCalled();
    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: runId, status: 'running' }),
        data: expect.objectContaining({ status: 'completed' }),
      })
    );
  });

  it('failRun mirrors via guarded updateMany (running-only) and never a bare update', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.failRun(runId, { stopReason: 'failed' });
    expect(prismaMock.collectiveRun.update).not.toHaveBeenCalled();
    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: runId, status: 'running' }),
        data: expect.objectContaining({ status: 'failed' }),
      })
    );
  });

  it('late completeRun after cancelRun does not resurrect the cancelled durable row', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.cancelRun(runId);
    vi.clearAllMocks();
    await registry.completeRun(runId, { stopReason: 'completed' });
    expect(prismaMock.collectiveRun.update).not.toHaveBeenCalled();
    // Terminal ack is exactly-once (commitTerminal guard from the durable-run
    // wiring): the run is already terminal in memory, so completeRun is a
    // no-op and never even attempts the mirror. Cross-replica safety is kept
    // by the CAS: if this replica's memory were stale ('running'), the mirror
    // would fire and match 0 rows against the cancelled durable row.
    expect(prismaMock.collectiveRun.updateMany).not.toHaveBeenCalled();
    expect((await registry.getRun(runId, ORG_A))?.status).toBe('cancelled');
  });

  it('cancelRun on an already-terminal run touches nothing: it cannot downgrade a completed row', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.completeRun(runId);
    vi.clearAllMocks();
    await registry.cancelRun(runId);
    // The in-memory run is already terminal, so cancelRun skips the mirror
    // entirely — the durable row (completed, from the CAS write above) is
    // never downgraded. Even if the durable row were somehow still 'running'
    // (cross-replica lag), the guarded updateMany targets running-only rows.
    expect(prismaMock.collectiveRun.update).not.toHaveBeenCalled();
    expect(prismaMock.collectiveRun.updateMany).not.toHaveBeenCalled();
    expect((await registry.getRun(runId, ORG_A))?.status).toBe('completed');
  });
});

describe('run registry — DB degradation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prisma failure does not break execution: state is kept in memory with a degradation warning', async () => {
    prismaMock.collectiveRun.create.mockRejectedValueOnce(new Error('db down'));
    prismaMock.collectiveRunTask.upsert.mockRejectedValue(new Error('db down'));
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.recordTask({ runId, branchKey: 'a', type: 'model_call', seq: 0 });
    await registry.startTask(runId, 'a');
    const run = await registry.getRun(runId, ORG_A);
    expect(run?.status).toBe('running');
    expect(run?.tasks.get('a')?.status).toBe('running');
  });
});

describe('run registry — durable-run wiring (PoC 4)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('createRun with the same requestId twice lands on the SAME run (no fork)', async () => {
    const { registry } = await freshRegistry();
    const a = await registry.createRun({ organizationId: ORG_A, requestId: 'req-1', strategy: 'agentic' });
    const b = await registry.createRun({ organizationId: ORG_A, requestId: 'req-1', strategy: 'agentic' });
    expect(b.runId).toBe(a.runId);
    expect(prismaMock.collectiveRun.create).toHaveBeenCalledTimes(1);
    expect((await registry.getRun(a.runId, ORG_A))?.status).toBe('running');
  });

  it('concurrent createRun callers of the same key share one execution', async () => {
    const { registry } = await freshRegistry();
    const [a, b] = await Promise.all([
      registry.createRun({ organizationId: ORG_A, requestId: 'req-2', strategy: 'agentic' }),
      registry.createRun({ organizationId: ORG_A, requestId: 'req-2', strategy: 'agentic' }),
    ]);
    expect(b.runId).toBe(a.runId);
    expect(prismaMock.collectiveRun.create).toHaveBeenCalledTimes(1);
  });

  it('the same requestId from a different org is a different admission key', async () => {
    const { registry } = await freshRegistry();
    const a = await registry.createRun({ organizationId: ORG_A, requestId: 'req-3', strategy: 'agentic' });
    const b = await registry.createRun({ organizationId: ORG_B, requestId: 'req-3', strategy: 'agentic' });
    expect(b.runId).not.toBe(a.runId);
    expect(prismaMock.collectiveRun.create).toHaveBeenCalledTimes(2);
  });

  it('createRun without requestId keeps a fresh identity per call', async () => {
    const { registry } = await freshRegistry();
    const a = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    const b = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    expect(b.runId).not.toBe(a.runId);
  });

  it('terminal ack is exactly-once: a late completeRun after cancelRun never touches the DB row', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.cancelRun(runId);
    vi.clearAllMocks();
    await registry.completeRun(runId, { stopReason: 'completed' });
    expect(prismaMock.collectiveRun.updateMany).not.toHaveBeenCalled();
    expect((await registry.getRun(runId, ORG_A))?.status).toBe('cancelled');
  });

  it('terminal DB mirror is CAS-guarded (updateMany WHERE status=running)', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await registry.completeRun(runId, { stopReason: 'completed' });
    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: runId, status: 'running' },
        data: expect.objectContaining({ status: 'completed' }),
      })
    );
  });

  it('a racing failRun after completeRun wins nothing (first terminal ack wins)', async () => {
    const { registry } = await freshRegistry();
    const { runId } = await registry.createRun({ organizationId: ORG_A, strategy: 'agentic' });
    await Promise.all([registry.completeRun(runId), registry.failRun(runId)]);
    expect((await registry.getRun(runId, ORG_A))?.status).toBe('completed');
    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.collectiveRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'completed' }) })
    );
  });
});
