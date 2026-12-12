// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Configuration of the durable agent runtime (R3-02). Read per call, like the sandbox policy,
 * so tests can change a value without re-importing the module graph.
 */

import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const parsed = Number(env[key] ?? '');
  if (!Number.isFinite(parsed) || (env[key] ?? '').trim() === '') return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/** `AGENT_DURABLE_RUNTIME` (default on): `off` runs agent jobs without journal, lease or reaper. */
export function isDurableAgentRuntimeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_DURABLE_RUNTIME?.trim().toLowerCase() !== 'off';
}

/** `AGENT_RUN_LEASE_TTL_MS` (default 30000, 3000..600000). */
export function agentRunLeaseTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv(env, 'AGENT_RUN_LEASE_TTL_MS', 30_000, 3_000, 600_000);
}

/** `AGENT_RUN_MAX_ATTEMPTS` (default 4, 1..20): attempts of one run before the reaper fails it. */
export function agentRunMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv(env, 'AGENT_RUN_MAX_ATTEMPTS', 4, 1, 20);
}

/** Reaper period: half the lease TTL, so an orphan is found within 1.5x the TTL. */
export function agentRunReaperIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(1_000, Math.floor(agentRunLeaseTtlMs(env) / 2));
}

/** Identity of this worker process as a lease holder. */
export function leaseHolderId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}
