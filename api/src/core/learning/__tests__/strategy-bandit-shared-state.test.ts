// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-26 — the strategy bandit's learned state: priors apart from observations,
 * per-organization admission (cap, trust weight, outlier damping), and shared
 * counters that several replicas update atomically.
 *
 * The Redis part runs against a REAL Redis when BANDIT_REDIS_TEST_URL is set
 * (for example `redis://127.0.0.1:6399`); otherwise it is skipped. The same
 * scenarios run against the in-memory store unconditionally, and one test pins
 * that the Lua script and the in-memory store make identical decisions.
 *
 *   redis-server --port 6399 --save '' --appendonly no &
 *   BANDIT_REDIS_TEST_URL=redis://127.0.0.1:6399 npx vitest run --config vitest.ci.config.ts \
 *     src/core/learning/__tests__/strategy-bandit-shared-state.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Redis from 'ioredis';

vi.mock('@/database/client', () => ({
  prisma: { $queryRaw: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@/observability/ci-metrics', () => ({
  learningBanditsAlpha: { set: vi.fn() },
  learningBanditsBeta: { set: vi.fn() },
  banditRollbacksTotal: { inc: vi.fn() },
}));

import { prisma } from '@/database/client';
import { StrategyBandit } from '../strategy-bandit';
import {
  MemoryBanditCounterStore,
  RedisBanditCounterStore,
  type BanditCounterStore,
  type BanditRedisClient,
} from '../strategy-bandit-store';
import { admissionParamsFor, type AdmissionParams } from '../learning-admission';

const NICHE = ['analysis', 'moderate', 'consensus'] as const;

function bandit(): StrategyBandit {
  return new StrategyBandit({ timers: false });
}

function update(b: StrategyBandit, org: string | undefined, quality: number): void {
  b.update({
    taskType: NICHE[0],
    complexity: NICHE[1],
    strategy: NICHE[2],
    qualityScore: quality,
    organizationId: org,
  });
}

afterEach(() => {
  delete process.env.LEARNING_ORG_WEIGHTS;
  vi.mocked(prisma.$queryRaw).mockResolvedValue([] as never);
});

describe('priors are not observations (CI7-F04)', () => {
  it('a DB prior moves the posterior but never counts as evidence, and is capped', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      {
        task_type: 'analysis',
        complexity: 'medium',
        strategy: 'consensus',
        avg_quality: '0.9',
        sample_count: 5000,
      },
    ] as never);
    const b = bandit();
    await b.seedFromDB();
    expect(b.getPriorStrength(...NICHE)).toBe(10); // min(5000, dbPriorMaxStrength)
    expect(b.getObservationCount(...NICHE)).toBe(0);
    expect(b.hasConfidence(...NICHE)).toBe(false);
    // Online updates are not drowned: 12 failures pull the mean below 0.5
    // (with the old raw 5000-count prior they would have moved it by ~0.2%).
    for (let i = 0; i < 12; i++) update(b, `org-${i}`, 0.1);
    expect(b.getPosteriorMean(...NICHE)).toBeLessThan(0.5);
    expect(b.hasConfidence(...NICHE)).toBe(true);
  });

  it('the prior uses the same success rule as the update (avg quality, not success_rate)', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      // success_rate is operational (~1); avg_quality says the arm is poor.
      {
        task_type: 'analysis',
        complexity: 'medium',
        strategy: 'consensus',
        success_rate: '0.99',
        avg_quality: '0.3',
        sample_count: 40,
      },
    ] as never);
    const b = bandit();
    await b.seedFromDB();
    // quality 0.3 < failureThreshold 0.5 → success fraction 0 → Beta(1, 11).
    expect(b.getPosteriorMean(...NICHE)).toBeCloseTo(1 / 12, 10);
  });

  it('seeding after learning does not overwrite what was learned (no boot race)', async () => {
    const b = bandit();
    for (let i = 0; i < 6; i++) update(b, `org-${i}`, 0.9);
    const before = b.getObservationCount(...NICHE);
    vi.mocked(prisma.$queryRaw).mockResolvedValue([
      {
        task_type: 'analysis',
        complexity: 'moderate',
        strategy: 'consensus',
        avg_quality: '0.2',
        sample_count: 999,
      },
    ] as never);
    await b.seedFromDB();
    expect(b.getObservationCount(...NICHE)).toBe(before);
  });
});

describe('per-organization admission (CI7-F02)', () => {
  it('caps one organization per niche and window without touching the others', () => {
    const b = bandit();
    const cap = admissionParamsFor('org-a').cap;
    for (let i = 0; i < cap + 25; i++) update(b, 'org-a', 0.1);
    expect(b.getObservationCount(...NICHE)).toBe(cap);
    update(b, 'org-b', 0.9);
    expect(b.getObservationCount(...NICHE)).toBe(cap + 1);
  });

  it('a zero trust weight excludes an organization entirely', () => {
    process.env.LEARNING_ORG_WEIGHTS = 'org-banned=0,org-half=0.5';
    const b = bandit();
    update(b, 'org-banned', 0.9);
    expect(b.getObservationCount(...NICHE)).toBe(0);
    update(b, 'org-half', 0.9);
    update(b, 'org-half', 0.9);
    expect(b.getObservationCount(...NICHE)).toBe(1);
  });

  it('an organization whose results diverge from the niche is damped', () => {
    const store = new MemoryBanditCounterStore(() => 0);
    const params: AdmissionParams = { ...admissionParamsFor('x'), cap: 1000 };
    const niche = 'analysis|moderate|consensus';
    // 60 honest observations from many organizations, mean 0.8.
    for (let i = 0; i < 60; i++) {
      store.apply({
        niche,
        organizationId: `honest-${i % 12}`,
        successFraction: i % 5 === 0 ? 0 : 1,
        params,
      });
    }
    let last;
    for (let i = 0; i < 40; i++) {
      last = store.apply({ niche, organizationId: 'attacker', successFraction: 0, params });
    }
    expect(last?.outcome).toBe('outlier');
    expect(last?.betaDelta).toBeCloseTo(params.outlierWeight, 10);
  });

  it('a poisoning campaign moves the posterior far less than without admission', () => {
    const run = (cap: number) => {
      const store = new MemoryBanditCounterStore(() => 0);
      const base: AdmissionParams = { ...admissionParamsFor('x'), cap };
      const niche = 'analysis|moderate|consensus';
      for (let i = 0; i < 100; i++) {
        store.apply({
          niche,
          organizationId: `honest-${i % 20}`,
          successFraction: 1,
          params: base,
        });
      }
      for (let i = 0; i < 2000; i++) {
        store.apply({ niche, organizationId: 'attacker', successFraction: 0, params: base });
      }
      return store.readAll().then((m) => {
        const c = m.get(niche)!;
        return (1 + c.alpha) / (2 + c.alpha + c.beta);
      });
    };
    return Promise.all([run(Number.MAX_SAFE_INTEGER), run(admissionParamsFor('x').cap)]).then(
      ([unbounded, admitted]) => {
        expect(unbounded).toBeLessThan(0.1);
        expect(admitted).toBeGreaterThan(0.6);
      }
    );
  });
});

// ── Shared counters on a real Redis ─────────────────────────────────────────

const REDIS_URL = process.env.BANDIT_REDIS_TEST_URL;

describe.skipIf(!REDIS_URL)('shared counters on a real Redis (BANDIT_REDIS_TEST_URL)', () => {
  const clients: Redis[] = [];
  const prefix = `test:bandit:${process.pid}:${Date.now()}`;

  function client(): Redis {
    const c = new Redis(REDIS_URL as string, { maxRetriesPerRequest: 1, lazyConnect: false });
    clients.push(c);
    return c;
  }

  async function replica(p = prefix): Promise<StrategyBandit> {
    const b = bandit();
    process.env.BANDIT_REDIS_PREFIX = p;
    try {
      await b.connectRedis(client() as unknown as BanditRedisClient);
    } finally {
      delete process.env.BANDIT_REDIS_PREFIX;
    }
    b.dispose(); // no periodic refresh timer in tests; refresh() is called explicitly
    return b;
  }

  beforeAll(async () => {
    await client().ping();
  });

  afterAll(async () => {
    const c = client();
    const keys = await c.keys(`${prefix}*`);
    if (keys.length) await c.del(...keys);
    for (const k of await c.keys('test:bandit:parity:*')) await c.del(k);
    await Promise.all(clients.map((x) => x.quit()));
  });

  it('three replicas updating concurrently: Redis holds the sum of every update', async () => {
    const replicas = await Promise.all([replica(), replica(), replica()]);
    const perReplica = 120;
    const all: Array<Promise<void>> = [];
    replicas.forEach((b, r) => {
      for (let i = 0; i < perReplica; i++) {
        // 30 organizations keep each one under its window cap.
        update(b, `org-${(r * perReplica + i) % 30}`, i % 3 === 0 ? 0.2 : 0.9);
      }
      all.push(b.settle());
    });
    await Promise.all(all);
    const counts = await new RedisBanditCounterStore(
      client() as unknown as BanditRedisClient,
      prefix
    ).readAll();
    const c = counts.get('analysis|moderate|consensus')!;
    expect(c.alpha + c.beta).toBeCloseTo(3 * perReplica, 9);
    expect(c.alpha).toBeCloseTo(3 * 80, 9); // two of every three updates succeed
    // Every replica converges to the same posterior after a refresh.
    await Promise.all(replicas.map((b) => b.refresh()));
    const means = replicas.map((b) => b.getPosteriorMean(...NICHE));
    expect(new Set(means.map((m) => m.toFixed(12))).size).toBe(1);
  });

  it('after a restart each arm keeps its posterior mean (within 1%)', async () => {
    const p = `${prefix}:restart`;
    const writer = await replica(p);
    for (let i = 0; i < 30; i++) update(writer, `org-${i % 10}`, i % 4 === 0 ? 0.3 : 0.8);
    await writer.settle();
    const before = await replica(p);
    const mean = before.getPosteriorMean(...NICHE);
    expect(before.getObservationCount(...NICHE)).toBeGreaterThan(0);
    const restarted = await replica(p);
    expect(Math.abs(restarted.getPosteriorMean(...NICHE) - mean) / mean).toBeLessThan(0.01);
    expect(restarted.getObservationCount(...NICHE)).toBe(before.getObservationCount(...NICHE));
  });

  it('the organization cap is global across replicas, not per replica', async () => {
    const p = `${prefix}:cap`;
    const [a, b] = await Promise.all([replica(p), replica(p)]);
    const cap = admissionParamsFor('org-x').cap;
    for (let i = 0; i < cap; i++) update(i % 2 === 0 ? a : b, 'org-x', 0.1);
    for (let i = 0; i < 20; i++) update(i % 2 === 0 ? a : b, 'org-x', 0.1);
    await Promise.all([a.settle(), b.settle()]);
    await a.refresh();
    expect(a.getObservationCount(...NICHE)).toBe(cap);
  });

  it('observations made while local-only are replayed into the shared counters', async () => {
    const p = `${prefix}:replay`;
    const b = bandit();
    for (let i = 0; i < 4; i++) update(b, `org-${i}`, 0.9);
    await b.useStore(new RedisBanditCounterStore(client() as unknown as BanditRedisClient, p));
    b.dispose();
    const other = await replica(p);
    expect(other.getObservationCount(...NICHE)).toBe(4);
  });

  it('the Lua script decides exactly like the in-memory store', async () => {
    const redisStore: BanditCounterStore = new RedisBanditCounterStore(
      client() as unknown as BanditRedisClient,
      `test:bandit:parity:${process.pid}`
    );
    const memory = new MemoryBanditCounterStore(() => 0);
    const params: AdmissionParams = {
      cap: 15,
      windowMs: 600_000,
      weight: 1,
      minOrgSamples: 5,
      minGlobalSamples: 10,
      maxDeviation: 0.3,
      outlierWeight: 0.25,
    };
    // Deterministic sequence (no Math.random): 4 orgs, one biased.
    const seen = new Set<string>();
    for (let i = 0; i < 80; i++) {
      const org = `o${i % 4}`;
      const s = org === 'o3' ? 0 : [1, 0.6, 1, 0][i % 4 === 0 ? 0 : (i * 7) % 4];
      const input = { niche: 'n|moderate|x', organizationId: org, successFraction: s, params };
      const fromRedis = await redisStore.apply(input);
      const fromMemory = memory.apply(input);
      expect(fromRedis.outcome, `step ${i}`).toBe(fromMemory.outcome);
      seen.add(fromRedis.outcome);
      expect(fromRedis.alphaDelta).toBeCloseTo(fromMemory.alphaDelta, 9);
      expect(fromRedis.betaDelta).toBeCloseTo(fromMemory.betaDelta, 9);
    }
    // The sequence exercises every branch, so the parity is not vacuous.
    expect([...seen].sort()).toEqual(['admitted', 'capped', 'outlier']);
    const [r, m] = [await redisStore.readAll(), await memory.readAll()];
    expect(r.get('n|moderate|x')!.alpha).toBeCloseTo(m.get('n|moderate|x')!.alpha, 9);
    expect(r.get('n|moderate|x')!.beta).toBeCloseTo(m.get('n|moderate|x')!.beta, 9);
  });
});
