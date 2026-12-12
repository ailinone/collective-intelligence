// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Observation counters for the strategy bandit (R1-26, SO082-F02 / CI7-F03).
 *
 * The previous Redis backing wrote each replica's absolute {alpha, beta} with
 * HSET and only read Redis at boot, so replicas overwrote each other (last
 * writer wins, observations lost) and the "converge within 1s" comment was not
 * true. Here the shared state holds OBSERVED pseudo-counts only (priors live
 * apart, in the bandit), every update is an atomic increment applied by one
 * Lua script together with the admission controls of learning-admission.ts,
 * and replicas re-read the counters periodically.
 *
 * Layout (all under one prefix, on the noeviction instance):
 *   {prefix}:counts            hash  `${niche}|a`, `${niche}|b`  (observed pseudo-counts)
 *   {prefix}:org:{niche}:{org} string fixed-window update counter (PEXPIRE windowMs)
 *   {prefix}:orgstats:{niche}  hash  `${org}|n`, `${org}|s`       (per-org raw stats, 30-day TTL)
 */

import {
  decideAdmission,
  orgKeyOf,
  type AdmissionParams,
  type AdmissionResult,
} from './learning-admission';

export interface ObservedCounts {
  alpha: number;
  beta: number;
}

export interface ObservationInput {
  niche: string;
  organizationId?: string | null;
  successFraction: number;
  params: AdmissionParams;
}

export interface BanditCounterStore {
  readonly kind: 'memory' | 'redis';
  apply(input: ObservationInput): AdmissionResult | Promise<AdmissionResult>;
  readAll(): Promise<Map<string, ObservedCounts>>;
  /** Atomically replace every niche's counts (used by the success-story rollback). */
  replaceAll(counts: Map<string, ObservedCounts>): Promise<void>;
}

const ORG_STATS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MEMORY_WINDOW_PRUNE_AT = 10_000;

// ── In-memory store (single process; also the reference for the script) ─────

export class MemoryBanditCounterStore implements BanditCounterStore {
  readonly kind = 'memory' as const;
  private readonly counts = new Map<string, ObservedCounts>();
  private readonly windows = new Map<string, { count: number; expiresAt: number }>();
  private readonly orgStats = new Map<string, { n: number; s: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  apply(input: ObservationInput): AdmissionResult {
    const org = orgKeyOf(input.organizationId);
    const wKey = `${input.niche}|${org}`;
    const t = this.now();
    let w = this.windows.get(wKey);
    if (!w || w.expiresAt <= t) {
      w = { count: 0, expiresAt: t + input.params.windowMs };
      this.windows.set(wKey, w);
    }
    w.count += 1;
    if (this.windows.size > MEMORY_WINDOW_PRUNE_AT) this.pruneWindows(t);
    if (w.count > input.params.cap) return { outcome: 'capped', alphaDelta: 0, betaDelta: 0 };

    const sKey = `${input.niche}|${org}`;
    const stats = this.orgStats.get(sKey) ?? { n: 0, s: 0 };
    stats.n += 1;
    stats.s += input.successFraction;
    this.orgStats.set(sKey, stats);

    const current = this.counts.get(input.niche) ?? { alpha: 0, beta: 0 };
    const result = decideAdmission({
      successFraction: input.successFraction,
      params: input.params,
      windowCount: w.count,
      orgN: stats.n,
      orgSum: stats.s,
      nicheAlpha: current.alpha,
      nicheBeta: current.beta,
    });
    if (result.alphaDelta > 0 || result.betaDelta > 0) {
      this.counts.set(input.niche, {
        alpha: current.alpha + result.alphaDelta,
        beta: current.beta + result.betaDelta,
      });
    }
    return result;
  }

  private pruneWindows(t: number): void {
    for (const [k, v] of this.windows) if (v.expiresAt <= t) this.windows.delete(k);
  }

  async readAll(): Promise<Map<string, ObservedCounts>> {
    return new Map([...this.counts.entries()].map(([k, v]) => [k, { ...v }]));
  }

  async replaceAll(counts: Map<string, ObservedCounts>): Promise<void> {
    this.counts.clear();
    for (const [k, v] of counts) this.counts.set(k, { ...v });
  }
}

// ── Redis store ─────────────────────────────────────────────────────────────

/** The subset of ioredis this store uses. */
export interface BanditRedisClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
}

/**
 * KEYS: counts, window counter, org stats.
 * ARGV: niche, org, s, cap, windowMs, weight, minOrg, minGlobal, maxDev, outlierWeight, statsTtlMs.
 * Mirrors MemoryBanditCounterStore.apply + decideAdmission exactly.
 */
export const APPLY_OBSERVATION_SCRIPT = `
local niche = ARGV[1]
local org = ARGV[2]
local s = tonumber(ARGV[3])
local cap = tonumber(ARGV[4])
local windowMs = tonumber(ARGV[5])
local weight = tonumber(ARGV[6])
local minOrg = tonumber(ARGV[7])
local minGlobal = tonumber(ARGV[8])
local maxDev = tonumber(ARGV[9])
local outlierWeight = tonumber(ARGV[10])
local statsTtl = tonumber(ARGV[11])

local c = redis.call('INCR', KEYS[2])
if c == 1 then redis.call('PEXPIRE', KEYS[2], windowMs) end
if c > cap then return {'capped', '0', '0'} end

local n = tonumber(redis.call('HINCRBYFLOAT', KEYS[3], org .. '|n', 1))
local sum = tonumber(redis.call('HINCRBYFLOAT', KEYS[3], org .. '|s', s))
redis.call('PEXPIRE', KEYS[3], statsTtl)

local a = tonumber(redis.call('HGET', KEYS[1], niche .. '|a') or '0')
local b = tonumber(redis.call('HGET', KEYS[1], niche .. '|b') or '0')
local outcome = 'admitted'
if n >= minOrg and (a + b) >= minGlobal then
  local orgMean = sum / n
  local nicheMean = a / (a + b)
  if math.abs(orgMean - nicheMean) > maxDev then
    weight = weight * outlierWeight
    outcome = 'outlier'
  end
end
if not (weight > 0) then return {'zero_weight', '0', '0'} end
local da = s * weight
local db = (1 - s) * weight
if da > 0 then redis.call('HINCRBYFLOAT', KEYS[1], niche .. '|a', da) end
if db > 0 then redis.call('HINCRBYFLOAT', KEYS[1], niche .. '|b', db) end
return {outcome, tostring(da), tostring(db)}
`;

/** KEYS: counts. ARGV: field, value, field, value, ... */
export const REPLACE_ALL_SCRIPT = `
redis.call('DEL', KEYS[1])
for i = 1, #ARGV, 2 do
  redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1])
end
return 1
`;

function isOutcome(value: unknown): value is AdmissionResult['outcome'] {
  return (
    value === 'admitted' || value === 'capped' || value === 'zero_weight' || value === 'outlier'
  );
}

export class RedisBanditCounterStore implements BanditCounterStore {
  readonly kind = 'redis' as const;

  constructor(
    private readonly redis: BanditRedisClient,
    private readonly prefix: string = 'bandit:strategy:v2'
  ) {}

  get countsKey(): string {
    return `${this.prefix}:counts`;
  }

  async apply(input: ObservationInput): Promise<AdmissionResult> {
    const org = orgKeyOf(input.organizationId);
    const p = input.params;
    const raw = await this.redis.eval(
      APPLY_OBSERVATION_SCRIPT,
      3,
      this.countsKey,
      `${this.prefix}:org:${input.niche}:${org}`,
      `${this.prefix}:orgstats:${input.niche}`,
      input.niche,
      org,
      input.successFraction,
      p.cap,
      p.windowMs,
      p.weight,
      p.minOrgSamples,
      p.minGlobalSamples,
      p.maxDeviation,
      p.outlierWeight,
      ORG_STATS_TTL_MS
    );
    const arr = Array.isArray(raw) ? raw : [];
    const outcome = isOutcome(arr[0]) ? arr[0] : 'zero_weight';
    return {
      outcome,
      alphaDelta: Number(arr[1]) || 0,
      betaDelta: Number(arr[2]) || 0,
    };
  }

  async readAll(): Promise<Map<string, ObservedCounts>> {
    const raw = await this.redis.hgetall(this.countsKey);
    const out = new Map<string, ObservedCounts>();
    for (const [field, value] of Object.entries(raw ?? {})) {
      const cut = field.lastIndexOf('|');
      if (cut <= 0) continue;
      const niche = field.slice(0, cut);
      const which = field.slice(cut + 1);
      const num = Number(value);
      if (!Number.isFinite(num)) continue;
      const entry = out.get(niche) ?? { alpha: 0, beta: 0 };
      if (which === 'a') entry.alpha = num;
      else if (which === 'b') entry.beta = num;
      else continue;
      out.set(niche, entry);
    }
    return out;
  }

  async replaceAll(counts: Map<string, ObservedCounts>): Promise<void> {
    const args: string[] = [];
    for (const [niche, c] of counts) {
      args.push(`${niche}|a`, String(c.alpha), `${niche}|b`, String(c.beta));
    }
    await this.redis.eval(REPLACE_ALL_SCRIPT, 1, this.countsKey, ...args);
  }
}
