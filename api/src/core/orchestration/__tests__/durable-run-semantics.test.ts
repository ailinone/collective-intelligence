// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';

import {
  AdmissionGate,
  LeaseLedger,
  TerminalAckLog,
} from '../durable-run-semantics';

describe('AdmissionGate (deer-flow idempotency keys)', () => {
  it('retries with the same key land on the SAME admitted outcome', async () => {
    const gate = new AdmissionGate();
    let executions = 0;
    const first = await gate.run('create-run:org1:req-42', async () => ({ runId: 'r1', n: ++executions }));
    const second = await gate.run('create-run:org1:req-42', async () => ({ runId: 'r2', n: ++executions }));
    expect(first).toEqual({ runId: 'r1', n: 1 });
    expect(second).toBe(first);
    expect(executions).toBe(1);
  });

  it('concurrent callers of the same key share one execution', async () => {
    const gate = new AdmissionGate();
    let executions = 0;
    const execute = async () => {
      executions += 1;
      await new Promise((r) => setTimeout(r, 5));
      return `run-${executions}`;
    };
    const [a, b, c] = await Promise.all([
      gate.run('k', execute),
      gate.run('k', execute),
      gate.run('k', execute),
    ]);
    expect(executions).toBe(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('a rejected admission releases the slot — the retry re-executes', async () => {
    const gate = new AdmissionGate();
    let attempts = 0;
    await expect(
      gate.run('k', async () => {
        attempts += 1;
        throw new Error('transient');
      })
    ).rejects.toThrow('transient');
    const ok = await gate.run('k', async () => 'admitted');
    expect(attempts).toBe(1);
    expect(ok).toBe('admitted');
  });

  it('distinct keys never share outcomes', async () => {
    const gate = new AdmissionGate();
    expect(await gate.run('a', async () => 'x')).toBe('x');
    expect(await gate.run('b', async () => 'y')).toBe('y');
  });
});

describe('LeaseLedger (deer-flow heartbeat/lease/takeover)', () => {
  it('a live lease denies a second acquirer and names the holder', () => {
    const l = new LeaseLedger();
    const first = l.acquire('task-1', 'worker-a', 10_000, 1_000);
    expect(first.granted).toBe(true);
    const second = l.acquire('task-1', 'worker-b', 10_000, 2_000);
    expect(second).toEqual({
      granted: false,
      reason: 'held',
      lease: { key: 'task-1', holder: 'worker-a', token: first.lease?.token, expiresAtMs: 11_000 },
    });
  });

  it('an expired lease is grantable to a new holder (cross-worker takeover)', () => {
    const l = new LeaseLedger();
    const first = l.acquire('task-1', 'worker-a', 5_000, 1_000);
    const takeover = l.takeover('task-1', 'worker-b', 5_000, 7_000);
    expect(takeover.granted).toBe(true);
    expect(takeover.lease?.holder).toBe('worker-b');
    expect(takeover.lease?.token).not.toBe(first.lease?.token);
    // The stale holder's heartbeat is now a token mismatch, never a renewal.
    expect(l.heartbeat('task-1', first.lease!.token, 5_000, 7_100)).toEqual({
      renewed: false,
      reason: 'token_mismatch',
    });
  });

  it('heartbeat with the current token renews; with a stale one it cannot', () => {
    const l = new LeaseLedger();
    const { lease } = l.acquire('task-1', 'worker-a', 5_000, 1_000);
    const renewed = l.heartbeat('task-1', lease.token, 5_000, 4_999);
    expect(renewed.renewed).toBe(true);
    expect(renewed.lease.expiresAtMs).toBe(9_999);
    expect(l.heartbeat('task-1', 'forged-token', 5_000, 5_000)).toEqual({
      renewed: false,
      reason: 'token_mismatch',
    });
  });

  it('heartbeat after expiry is refused even with the right token', () => {
    const l = new LeaseLedger();
    const { lease } = l.acquire('task-1', 'worker-a', 5_000, 1_000);
    expect(l.heartbeat('task-1', lease.token, 5_000, 6_001)).toEqual({
      renewed: false,
      reason: 'expired',
    });
  });

  it('heartbeat on a never-issued lease is unknown, not a grant', () => {
    const l = new LeaseLedger();
    expect(l.heartbeat('ghost', 't', 5_000, 1_000)).toEqual({
      renewed: false,
      reason: 'unknown_lease',
    });
  });

  it('release is CAS on the token; release frees the key for re-acquire', () => {
    const l = new LeaseLedger();
    const { lease } = l.acquire('task-1', 'worker-a', 5_000, 1_000);
    expect(l.release('task-1', 'wrong-token')).toBe(false);
    expect(l.peek('task-1', 1_100)).toEqual({ state: 'held', lease });
    expect(l.release('task-1', lease.token)).toBe(true);
    expect(l.peek('task-1', 1_200)).toEqual({ state: 'free' });
    expect(l.acquire('task-1', 'worker-b', 5_000, 1_300).granted).toBe(true);
  });

  it('peek classifies free / held / expired', () => {
    const l = new LeaseLedger();
    expect(l.peek('k', 100)).toEqual({ state: 'free' });
    const { lease } = l.acquire('k', 'a', 5_000, 100);
    expect(l.peek('k', 5_099)).toEqual({ state: 'held', lease });
    expect(l.peek('k', 5_100)).toEqual({ state: 'expired', lease });
  });
});

describe('TerminalAckLog (deer-flow TerminalCommitProof CAS)', () => {
  type Outcome = { status: 'completed' | 'failed' };

  it('the first terminal ack wins the CAS and becomes THE proof', () => {
    const log = new TerminalAckLog<Outcome>();
    const r = log.commit('run-1', { status: 'completed' }, 1_000);
    expect(r.outcome).toBe('committed');
    if (r.outcome === 'committed') {
      expect(r.proof.payload).toEqual({ status: 'completed' });
      expect(r.proof.committedAtMs).toBe(1_000);
      expect(r.proof.token).toBeTruthy();
    }
    expect(log.proofOf('run-1')?.payload).toEqual({ status: 'completed' });
  });

  it('a racing loser observes the first proof — never overwrites it', () => {
    const log = new TerminalAckLog<Outcome>();
    log.commit('run-1', { status: 'completed' }, 1_000);
    const late = log.commit('run-1', { status: 'failed' }, 1_005);
    expect(late.outcome).toBe('already_committed');
    expect(late.proof.payload).toEqual({ status: 'completed' });
    expect(late.matchesAttempt).toBe(false);
    expect(log.proofOf('run-1')?.payload).toEqual({ status: 'completed' });
  });

  it('a duplicate ack of the SAME attempt echoes the proof as matching', () => {
    const log = new TerminalAckLog<Outcome>();
    const payload: Outcome = { status: 'completed' };
    log.commit('run-1', payload, 1_000);
    const dup = log.commit('run-1', payload, 1_002);
    expect(dup.outcome).toBe('already_committed');
    expect(dup.matchesAttempt).toBe(true);
  });

  it('independent runs commit independently', () => {
    const log = new TerminalAckLog<Outcome>();
    expect(log.commit('run-1', { status: 'completed' }, 1_000).outcome).toBe('committed');
    expect(log.commit('run-2', { status: 'failed' }, 1_001).outcome).toBe('committed');
  });
});

describe('AdmissionGate bounded memory (registry wiring follow-up)', () => {
  it('evicts the oldest settled key beyond the cap (bounded retention tradeoff)', async () => {
    const gate = new AdmissionGate(2);
    await gate.run('k1', async () => 'v1');
    await gate.run('k2', async () => 'v2');
    await gate.run('k3', async () => 'v3'); // evicts k1
    // Evicted key admits again (fresh execution)…
    expect(await gate.run('k1', async () => 'v1-fresh')).toBe('v1-fresh'); // evicts k2
    // …while retained keys stay final…
    expect(await gate.run('k3', async () => 'other')).toBe('v3');
    // …and the newly re-evicted k2 admits again too.
    expect(await gate.run('k2', async () => 'v2-fresh')).toBe('v2-fresh');
  });
});

describe('TerminalAckLog forget (registry retention pairing)', () => {
  it('forget drops the proof so the key can terminate again (eviction semantics)', () => {
    const log = new TerminalAckLog<string>();
    expect(log.commit('r1', 'completed', 1).outcome).toBe('committed');
    expect(log.commit('r1', 'failed', 2).outcome).toBe('already_committed');
    log.forget('r1');
    const result = log.commit('r1', 'failed', 3);
    expect(result.outcome).toBe('committed');
    expect(log.proofOf('r1')?.payload).toBe('failed');
  });
});
