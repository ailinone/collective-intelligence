// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Durable-run semantics (deer-flow RunManager port, CFM v3 item n / matrix #3).
 *
 * The run-registry (V3-0006, #870) gives runs a durable identity, a state
 * machine and cooperative cancel, but three deer-flow durability primitives
 * have no ci counterpart yet (deer-flow `runtime/runs/manager.py`, ~3111
 * lines): idempotency keys at ADMISSION, heartbeat/lease with CROSS-WORKER
 * takeover (:1832-1843), and TerminalCommitProof with a CAS of the terminal
 * ack (:240, :548-570). This module ports those three as pure, store-agnostic
 * primitives so the registry (and the DB mirror behind it) can adopt them one
 * at a time — each primitive maps to a Prisma `updateMany WHERE status=<CAS>`
 * write the same way `cancelRun` already does.
 *
 * Conceptual contract being ported ("interrupt preserves / rollback restores /
 * terminal commit with atomic proof"):
 *
 *   - AdmissionGate — a retried run-creation request (same idempotency key)
 *     must land on the SAME run, never fork a second one; concurrent callers
 *     of the same key share one execution; a failed admission is retryable
 *     (slot released), a committed one is final.
 *   - LeaseLedger — a worker holds a task/run lease for a bounded TTL and
 *     heartbeats to renew it. Renewal is CAS on the lease token: a stale
 *     worker cannot renew a lease it already lost. An EXPIRED lease can be
 *     taken over by another worker (the takeover path the registry currently
 *     lacks); a live lease cannot.
 *   - TerminalCommitProof — exactly one terminal ack wins the CAS on the
 *     (currently empty) ack slot; every later ack, racing or duplicated,
 *     observes and returns the FIRST proof. This closes the terminal-ack
 *     racing pitfall called out in the deep dive: without it, two workers
 *     completing the same run can interleave "completed" and "failed" writes.
 *
 * All methods take `nowMs` explicitly — no wall clock, no timers — so the
 * semantics are deterministic and unit-testable. Pure module: NO prisma.
 * Adoption status: AdmissionGate and TerminalAckLog are wired into
 * RunRegistry (owner-approved follow-up). LeaseLedger is the reference
 * contract of the agent-run lease: core/agents/durable/agent-run-store.ts
 * implements the same semantics on a Postgres row (cross-worker, durable),
 * and its integration test checks the two side by side (R3-02).
 */

import { randomUUID } from 'node:crypto';

// ─── Admission (idempotency keys) ───────────────────────────────────────────

/**
 * Memoizes the settled outcome per key and de-duplicates concurrent calls.
 * A rejection releases the slot (the attempt never reached a terminal state,
 * so a retry is a NEW admission); a resolution is final for the key's life.
 */
export class AdmissionGate {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly settled = new Map<string, unknown>();

  /**
   * Optional bound on memoized outcomes (oldest settled key evicted first).
   * Without it the settled map grows for the process lifetime; with it, a
   * retry of an EVICTED key forks a new run — the bounded-memory tradeoff.
   */
  constructor(private readonly maxSettled: number = Number.POSITIVE_INFINITY) {}

  async run<T>(key: string, execute: () => Promise<T>): Promise<T> {
    if (this.settled.has(key)) return this.settled.get(key) as T;
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = execute()
      .then((value) => {
        this.settled.set(key, value);
        this.evictOldestBeyondCap();
        this.inflight.delete(key);
        return value;
      })
      .catch((err: unknown) => {
        this.inflight.delete(key); // retryable: admission never committed
        throw err;
      });
    this.inflight.set(key, p);
    return p as Promise<T>;
  }

  /** Terminal-state test hook / explicit admin invalidation. */
  forget(key: string): void {
    this.settled.delete(key);
    this.inflight.delete(key);
  }

  private evictOldestBeyondCap(): void {
    while (this.settled.size > this.maxSettled) {
      const oldest = this.settled.keys().next().value;
      if (oldest === undefined) break;
      this.settled.delete(oldest);
    }
  }
}

// ─── Lease / heartbeat / cross-worker takeover ──────────────────────────────

export interface Lease {
  key: string;
  holder: string;
  /** Opaque CAS token — renewal/release must present the CURRENT token. */
  token: string;
  expiresAtMs: number;
}

export type AcquireResult =
  | { granted: true; lease: Lease }
  | { granted: false; reason: 'held'; lease: Lease };

export type HeartbeatResult =
  | { renewed: true; lease: Lease }
  | { renewed: false; reason: 'unknown_lease' | 'token_mismatch' | 'expired' };

export type LeaseState =
  | { state: 'free' }
  | { state: 'held'; lease: Lease }
  | { state: 'expired'; lease: Lease };

export class LeaseLedger {
  private readonly leases = new Map<string, Lease>();

  /** Grant iff free or expired — never while a live lease exists. */
  acquire(key: string, holder: string, ttlMs: number, nowMs: number): AcquireResult {
    const existing = this.leases.get(key);
    if (existing && existing.expiresAtMs > nowMs) {
      return { granted: false, reason: 'held', lease: existing };
    }
    const lease: Lease = { key, holder, token: randomUUID(), expiresAtMs: nowMs + ttlMs };
    this.leases.set(key, lease);
    return { granted: true, lease };
  }

  /**
   * CAS renewal: the caller must present the current token of a lease it has
   * neither lost nor let expire. A stale worker (lost takeover or GC'd lease)
   * is told `expired`/`token_mismatch` instead of silently extending.
   */
  heartbeat(key: string, token: string, ttlMs: number, nowMs: number): HeartbeatResult {
    const lease = this.leases.get(key);
    if (!lease) return { renewed: false, reason: 'unknown_lease' };
    if (lease.token !== token) return { renewed: false, reason: 'token_mismatch' };
    if (lease.expiresAtMs <= nowMs) return { renewed: false, reason: 'expired' };
    lease.expiresAtMs = nowMs + ttlMs;
    return { renewed: true, lease };
  }

  /** Cross-worker takeover: identical to acquire (grant iff free/expired). */
  takeover(key: string, newHolder: string, ttlMs: number, nowMs: number): AcquireResult {
    return this.acquire(key, newHolder, ttlMs, nowMs);
  }

  /** CAS release: only the current token can drop the lease. */
  release(key: string, token: string): boolean {
    const lease = this.leases.get(key);
    if (!lease || lease.token !== token) return false;
    this.leases.delete(key);
    return true;
  }

  peek(key: string, nowMs: number): LeaseState {
    const lease = this.leases.get(key);
    if (!lease) return { state: 'free' };
    return lease.expiresAtMs > nowMs ? { state: 'held', lease } : { state: 'expired', lease };
  }
}

// ─── Terminal commit proof (CAS of the terminal ack) ────────────────────────

export interface TerminalProof<T> {
  key: string;
  payload: T;
  committedAtMs: number;
  /** Opaque ack token — identifies WHICH attempt won the CAS. */
  token: string;
}

export type TerminalCommitResult<T> =
  | { outcome: 'committed'; proof: TerminalProof<T> }
  | { outcome: 'already_committed'; proof: TerminalProof<T>; matchesAttempt: boolean };

/**
 * Exactly-once terminal ack. The first `commit` for a key CASes the empty ack
 * slot and becomes THE proof; every later commit — whether a duplicate of the
 * same attempt or a racing loser with a different payload — observes the
 * first proof instead of overwriting it (`matchesAttempt` distinguishes them).
 * This is the guard against the terminal-ack racing pitfall: "completed" can
 * never be silently overwritten by a late "failed".
 */
export class TerminalAckLog<T> {
  private readonly proofs = new Map<string, TerminalProof<T>>();

  commit(key: string, payload: T, nowMs: number): TerminalCommitResult<T> {
    const existing = this.proofs.get(key);
    if (existing) {
      return {
        outcome: 'already_committed',
        proof: existing,
        matchesAttempt: existing.payload === payload,
      };
    }
    const proof: TerminalProof<T> = { key, payload, committedAtMs: nowMs, token: randomUUID() };
    this.proofs.set(key, proof);
    return { outcome: 'committed', proof };
  }

  /** The winning proof, if any — the read side of "what actually terminated". */
  proofOf(key: string): TerminalProof<T> | null {
    return this.proofs.get(key) ?? null;
  }

  /** Drop a proof (paired with the registry's retention-bound eviction). */
  forget(key: string): void {
    this.proofs.delete(key);
  }
}
