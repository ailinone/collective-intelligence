// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Public-suite harness (R1-20): analysis, arms and the end-to-end path with simulated clients.
 * No network: every transport is scripted, every grader is local.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_INFRA_ERROR_RATE,
  estimateNativeBudget,
  gatewayArmCeilingUsd,
  observationsToCsv,
  paretoTable,
  renderReport,
  runSuite,
  summarizeSuite,
  validityNotes,
  type ArmId,
  type ArmOutcome,
  type ArmSummary,
  type HarnessArm,
  type Observation,
  type SuiteTask,
} from '../public-suite-harness';
import {
  assertGatewayUrl,
  createGatewayArm,
  createNativeArm,
  createRunnerGrader,
  loadSuite,
  meanPromptTokens,
} from '../public-suite-arms';
import {
  createNativeBaselineClient,
  baselineKeyName,
  type BaselineHttpClient,
  type BaselineHttpRequest,
} from '../native-baseline/native-baseline-client';
import {
  clusterBootstrapRate,
  pairedDeltaBootstrap,
  samplePercentile,
  seededRandom,
  wilsonInterval,
} from '../bootstrap-stats';

const tasks = (n: number): SuiteTask[] => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), prompt: `question ${i + 1}` }));

const outcome = (over: Partial<ArmOutcome> = {}): ArmOutcome => ({
  text: 'FINAL: 1',
  ok: true,
  failureKind: null,
  servedModel: 'm',
  identityConfirmed: null,
  costUsd: 0.01,
  latencyMs: 100,
  totalTokens: 50,
  ...over,
});

function arm(id: ArmId, run: (task: SuiteTask, repetition: number) => Promise<ArmOutcome> | ArmOutcome): HarnessArm {
  return { id, label: id, run: async (task, repetition) => run(task, repetition) };
}

/** Passes tasks whose numeric id is <= `passUpTo`. */
const gradeUpTo = (passUpTo: number) => async (task: SuiteTask, text: string) =>
  text === 'right' && Number(task.id) <= passUpTo ? 1 : 0;

describe('bootstrap-stats', () => {
  it('is deterministic per seed and differs across seeds', () => {
    const a = seededRandom(7);
    const b = seededRandom(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(seededRandom(8)()).not.toBe(seededRandom(7)());
  });

  it('cluster bootstrap resamples tasks: identical tasks give a point interval, mixed tasks a wide one', () => {
    const same = clusterBootstrapRate(Array.from({ length: 10 }, () => ({ successes: 3, total: 3 })), { resamples: 500, seed: 1 });
    expect(same).toEqual({ lo: 1, hi: 1 });
    const mixed = clusterBootstrapRate(
      Array.from({ length: 10 }, (_, i) => ({ successes: i < 5 ? 3 : 0, total: 3 })),
      { resamples: 2000, seed: 1 }
    );
    expect(mixed!.lo).toBeLessThan(0.5);
    expect(mixed!.hi).toBeGreaterThan(0.5);
    expect(clusterBootstrapRate([], {})).toBeNull();
    expect(clusterBootstrapRate([{ successes: 0, total: 0 }], {})).toBeNull();
  });

  it('paired delta bootstrap covers the mean and is null without tasks', () => {
    const deltas = [-1, -1, 0, 0, 0, 1, 0, -1, 0, 0];
    const interval = pairedDeltaBootstrap(deltas, { resamples: 2000, seed: 3 })!;
    expect(interval.mean).toBeCloseTo(-0.2, 9);
    expect(interval.lo).toBeLessThanOrEqual(interval.mean);
    expect(interval.hi).toBeGreaterThanOrEqual(interval.mean);
    expect(pairedDeltaBootstrap([], {})).toBeNull();
  });

  it('wilson and percentile helpers', () => {
    const w = wilsonInterval(37, 38)!;
    expect(w.lo).toBeCloseTo(0.865, 2);
    expect(w.hi).toBeCloseTo(0.995, 2);
    expect(wilsonInterval(0, 0)).toBeNull();
    expect(samplePercentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(samplePercentile([], 0.5)).toBeNull();
  });
});

describe('runSuite', () => {
  it('runs every task through every arm and grades answers', async () => {
    const result = await runSuite({
      suite: 'gsm8k',
      tasks: tasks(4),
      arms: [arm('native-single', () => outcome({ text: 'right' })), arm('router', () => outcome({ text: 'wrong' }))],
      grade: gradeUpTo(2),
    });
    expect(result.observations).toHaveLength(8);
    const native = result.observations.filter((o) => o.arm === 'native-single');
    expect(native.map((o) => o.pass)).toEqual([true, true, false, false]);
    expect(result.observations.filter((o) => o.arm === 'router').every((o) => !o.pass)).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.spentUsd).toBeCloseTo(0.08, 9);
  });

  it('counts infrastructure failures as failures (ITT) and never grades them', async () => {
    const grade = vi.fn(async () => 1);
    const result = await runSuite({
      suite: 'gsm8k',
      tasks: tasks(3),
      arms: [
        arm('native-single', (task) =>
          Number(task.id) === 2 ? outcome({ ok: false, failureKind: 'infra', error: 'HTTP 429', text: '', costUsd: null }) : outcome()
        ),
      ],
      grade,
    });
    expect(grade).toHaveBeenCalledTimes(2);
    const failed = result.observations.find((o) => o.taskId === '2')!;
    expect(failed).toMatchObject({ ok: false, pass: false, failureKind: 'infra', score: 0 });
    expect(summarizeSuite('gsm8k', result.observations).arms[0].pass1).toBeCloseTo(2 / 3, 9);
  });

  it('an answer whose provider-reported model is not the baseline is a failed row, never graded', async () => {
    const grade = vi.fn(async () => 1);
    const result = await runSuite({
      suite: 'gsm8k',
      tasks: tasks(2),
      arms: [arm('native-single', () => outcome({ identityConfirmed: false, servedModel: 'Qwen/Qwen3-32B' }))],
      grade,
    });
    expect(grade).not.toHaveBeenCalled();
    expect(result.observations.every((o) => o.failureKind === 'identity' && !o.pass)).toBe(true);
    expect(result.observations[0].servedModel).toBe('Qwen/Qwen3-32B');
  });

  it('a throwing arm is an infra failure and a throwing grader is a grader failure, neither stops the run', async () => {
    const result = await runSuite({
      suite: 'gsm8k',
      tasks: tasks(2),
      arms: [
        arm('router', () => {
          throw new Error('boom');
        }),
        arm('collective-default', () => outcome()),
      ],
      grade: async () => {
        throw new Error('sandbox down');
      },
    });
    const router = result.observations.filter((o) => o.arm === 'router');
    expect(router.every((o) => o.failureKind === 'infra' && o.error === 'boom')).toBe(true);
    const collective = result.observations.filter((o) => o.arm === 'collective-default');
    expect(collective.every((o) => o.failureKind === 'grader' && !o.pass)).toBe(true);
  });

  it('a spend cap stops launching new tasks and says so', async () => {
    const result = await runSuite({
      suite: 'gsm8k',
      tasks: tasks(10),
      arms: [arm('native-single', () => outcome({ costUsd: 1 }))],
      grade: async () => 1,
      maxSpendUsd: 3,
    });
    expect(result.truncated).toBe(true);
    expect(result.observations.length).toBeLessThan(10);
    expect(result.spentUsd).toBeGreaterThanOrEqual(3);
  });

  it('repetitions multiply the rows, and concurrency does not change the result', async () => {
    const run = (concurrency: number) =>
      runSuite({
        suite: 'gsm8k',
        tasks: tasks(5),
        arms: [arm('native-single', (_t, repetition) => outcome({ text: repetition === 1 ? 'right' : 'wrong' }))],
        grade: gradeUpTo(5),
        repetitions: 3,
        concurrency,
      });
    const serial = await run(1);
    const parallel = await run(4);
    expect(serial.observations).toHaveLength(15);
    expect(parallel.observations).toEqual(serial.observations);
  });
});

const rows = (armId: ArmId, passes: number, total: number, extra: Partial<Observation> = {}): Observation[] =>
  Array.from({ length: total }, (_, i) => ({
    suite: 'gsm8k' as const,
    arm: armId,
    taskId: String(i + 1),
    repetition: 1,
    ok: true,
    failureKind: null,
    error: null,
    identityConfirmed: null,
    servedModel: null,
    score: i < passes ? 1 : 0,
    pass: i < passes,
    costUsd: 0.01,
    latencyMs: 100 + i,
    totalTokens: 10,
    rawBodySha256: null,
    ...extra,
  }));

describe('summarizeSuite', () => {
  it('reports pass@1 (ITT), cluster interval, cost per row and per correct answer, latency, and the paired delta vs native', () => {
    const observations = [...rows('native-single', 8, 10), ...rows('router', 5, 10, { costUsd: 0.005 })];
    const summary = summarizeSuite('gsm8k', observations, { resamples: 2000, seed: 5 });
    const native = summary.arms.find((a) => a.arm === 'native-single')!;
    const router = summary.arms.find((a) => a.arm === 'router')!;

    expect(native.pass1).toBe(0.8);
    expect(native.pass1ClusterCi!.lo).toBeLessThanOrEqual(0.8);
    expect(native.pass1ClusterCi!.hi).toBeGreaterThanOrEqual(0.8);
    expect(native.cost.meanPerRowUsd).toBeCloseTo(0.01, 9);
    expect(native.cost.perCorrectUsd).toBeCloseTo(0.1 / 8, 9);
    expect(native.latencyMs.p50).toBeGreaterThan(100);
    expect(native.vsReference).toBeNull();
    expect(router.pass1).toBe(0.5);
    expect(router.vsReference!.meanDelta).toBeCloseTo(-0.3, 9);
    expect(router.vsReference!.tasks).toBe(10);
    expect(router.vsReference!.lo).toBeLessThanOrEqual(-0.3);
    expect(router.vsReference!.hi).toBeGreaterThanOrEqual(-0.3);
  });

  it('the same input and seed give the same intervals', () => {
    const observations = [...rows('native-single', 8, 10), ...rows('router', 5, 10)];
    expect(summarizeSuite('gsm8k', observations, { seed: 9 })).toEqual(summarizeSuite('gsm8k', observations, { seed: 9 }));
  });

  it('error rate counts every failed row and the validity gate fires above 10%', () => {
    const observations = rows('native-single', 5, 10, { ok: false, failureKind: 'infra' }).slice(0, 2).concat(rows('native-single', 5, 10).slice(2));
    const summary = summarizeSuite('gsm8k', observations);
    expect(summary.arms[0].errorRate).toBeCloseTo(0.2, 9);
    expect(summary.validity.some((n) => n.startsWith('INVALID native-single') && n.includes('error rate'))).toBe(true);
    expect(0.2).toBeGreaterThan(MAX_INFRA_ERROR_RATE);
  });

  it('identity below 98% invalidates the arm', () => {
    const observations = [
      ...rows('native-single', 10, 98, { identityConfirmed: true }),
      ...rows('native-single', 0, 2, { identityConfirmed: false, ok: false, failureKind: 'identity' }).map((o, i) => ({ ...o, taskId: String(1000 + i) })),
    ];
    const arm = summarizeSuite('gsm8k', observations).arms[0];
    expect(arm.identityRate).toBeCloseTo(0.98, 9);
    const barely = validityNotes('gsm8k', 100, [arm]);
    expect(barely.some((n) => n.includes('identity'))).toBe(false);
    const worse = validityNotes('gsm8k', 100, [{ ...arm, identityRate: 0.97 }]);
    expect(worse.some((n) => n.includes('as-served identity 97.0%'))).toBe(true);
  });

  it('an answered row without cost withholds the arm cost; a row that never got an answer does not', () => {
    const answeredNoCost = rows('collective-default', 5, 10, { costUsd: null });
    expect(summarizeSuite('gsm8k', answeredNoCost).arms[0].cost.meanPerRowUsd).toBeNull();
    expect(summarizeSuite('gsm8k', answeredNoCost).validity.some((n) => n.startsWith('COST NOT MEASURABLE'))).toBe(true);

    const unanswered = rows('native-single', 5, 10).map((o, i) => (i === 9 ? { ...o, ok: false, failureKind: 'infra' as const, costUsd: null, pass: false } : o));
    expect(summarizeSuite('gsm8k', unanswered).arms[0].cost.meanPerRowUsd).not.toBeNull();
  });

  it('an incomplete suite is flagged', () => {
    const summary = summarizeSuite('gsm8k', rows('native-single', 5, 10));
    expect(summary.validity.some((n) => n.startsWith('INCOMPLETE: 10 of 200'))).toBe(true);
  });
});

describe('paretoTable', () => {
  const armSummary = (arm: ArmId, pass1: number, cost: number | null, p50: number | null): ArmSummary =>
    ({
      arm, pass1, rows: 1, tasks: 1,
      cost: { totalUsd: 0, rowsWithCost: 1, rowsWithoutCost: 0, meanPerRowUsd: cost, perCorrectUsd: null },
      latencyMs: { p50, p95: p50 },
    }) as unknown as ArmSummary;

  it('marks dominated arms and names the dominating one', () => {
    const table = paretoTable([
      armSummary('native-single', 0.8, 0.02, 1000),
      armSummary('router', 0.6, 0.03, 1500),
      armSummary('collective-default', 0.9, 0.2, 9000),
    ]);
    const by = Object.fromEntries(table.map((r) => [r.arm, r]));
    expect(by['native-single'].onFront).toBe(true);
    expect(by['collective-default'].onFront).toBe(true);
    expect(by.router.onFront).toBe(false);
    expect(by.router.dominatedBy).toEqual(['native-single']);
  });

  it('an arm without a cost is not comparable and never dominates', () => {
    const table = paretoTable([armSummary('native-single', 0.8, 0.02, 1000), armSummary('router', 0.1, null, 1500)]);
    expect(table.find((r) => r.arm === 'router')!.onFront).toBeNull();
    expect(table.find((r) => r.arm === 'native-single')!.onFront).toBe(true);
  });

  it('equal arms do not dominate each other', () => {
    const table = paretoTable([armSummary('native-single', 0.8, 0.02, 1000), armSummary('router', 0.8, 0.02, 1000)]);
    expect(table.every((r) => r.onFront === true)).toBe(true);
  });
});

describe('report and csv', () => {
  const meta = { generatedAt: '2026-11-28T00:00:00.000Z', seed: 1, resamples: 100, nativeModel: 'openai/gpt-x', reasoningEffort: 'high', truncated: false };

  it('renders each arm, the interval, the validity notes and the Pareto table', () => {
    const summary = summarizeSuite('gsm8k', [...rows('native-single', 8, 10), ...rows('router', 5, 10)]);
    const text = renderReport([summary], meta);
    expect(text).toContain('## gsm8k (10 tasks');
    expect(text).toContain('| native-single | 10 | 80.0% |');
    expect(text).toContain('Intention to treat');
    expect(text).toContain('INCOMPLETE');
    expect(text).toContain('Pareto');
    expect(text).toContain('whatever its sign');
    expect(text).toContain('reasoning effort high');
  });

  it('says so when the spend cap truncated the run', () => {
    const text = renderReport([summarizeSuite('gsm8k', rows('native-single', 1, 2))], { ...meta, truncated: true });
    expect(text).toContain('spend cap stopped the run');
  });

  it('writes one CSV row per observation with quoting', () => {
    const csv = observationsToCsv(rows('native-single', 1, 2, { error: 'a, "b"' }));
    const lines = csv.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0].startsWith('suite,arm,taskId,repetition,ok')).toBe(true);
    expect(lines[1]).toContain('"a, ""b"""');
  });
});

describe('budget', () => {
  it('multiplies items by tokens and the price the caller gives; it assumes no price', () => {
    const budget = estimateNativeBudget(
      [
        { suite: 'gsm8k', items: 200, meanPromptTokens: 150, assumedOutputTokens: 800 },
        { suite: 'humaneval-plus', items: 164, meanPromptTokens: 200, assumedOutputTokens: 600 },
      ],
      { inputPerMtok: 10, outputPerMtok: 50 },
      2
    );
    expect(budget.lines[0].inputTokens).toBe(200 * 2 * 150);
    expect(budget.lines[0].usd).toBeCloseTo((200 * 2 * (150 * 10 + 800 * 50)) / 1_000_000, 9);
    expect(budget.totalUsd).toBeCloseTo(budget.lines[0].usd + budget.lines[1].usd, 9);
  });

  it('a gateway arm is bounded by the client max_cost', () => {
    expect(gatewayArmCeilingUsd(564, 1, 0.05)).toBeCloseTo(28.2, 9);
  });
});

/** Scripted transport that records requests. */
function scripted(
  respond: (request: BaselineHttpRequest) => { status: number; body: unknown } | Error
): BaselineHttpClient & { calls: BaselineHttpRequest[] } {
  const calls: BaselineHttpRequest[] = [];
  return {
    calls,
    async post(request) {
      calls.push(request);
      const next = respond(request);
      if (next instanceof Error) throw next;
      return { status: next.status, bodyText: typeof next.body === 'string' ? next.body : JSON.stringify(next.body) };
    },
  };
}

const vendorBody = (model: string, text: string, usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }) => ({
  model,
  choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage,
});

describe('native arm (simulated vendor)', () => {
  const key = { [baselineKeyName('openai')]: 'sk-test-0123456789' };

  it('prices from the caller-supplied tokens and confirms the vendor-reported model', async () => {
    const http = scripted(() => ({ status: 200, body: vendorBody('gpt-x-2026-04-23', 'FINAL: 4') }));
    const native = createNativeArm({
      client: createNativeBaselineClient({ http, env: key }),
      provider: 'openai',
      model: 'gpt-x',
      reasoningEffort: 'high',
      price: { inputPerMtok: 10, outputPerMtok: 50 },
    });
    const result = await native.run({ id: '1', prompt: '2+2?' }, 1);
    expect(result).toMatchObject({ ok: true, identityConfirmed: true, servedModel: 'gpt-x-2026-04-23', totalTokens: 150 });
    expect(result.costUsd).toBeCloseTo((100 * 10 + 50 * 50) / 1_000_000, 12);
    expect(JSON.parse(http.calls[0].body).reasoning_effort).toBe('high');
  });

  it('without a price the cost is unmeasurable, never zero', async () => {
    const http = scripted(() => ({ status: 200, body: vendorBody('gpt-x', 'FINAL: 4') }));
    const native = createNativeArm({ client: createNativeBaselineClient({ http, env: key }), provider: 'openai', model: 'gpt-x' });
    expect((await native.run({ id: '1', prompt: 'q' }, 1)).costUsd).toBeNull();
  });

  it('another model answering fails the identity check and still reports what it said', async () => {
    const http = scripted(() => ({ status: 200, body: vendorBody('Qwen/Qwen3-32B', 'FINAL: 4') }));
    const native = createNativeArm({ client: createNativeBaselineClient({ http, env: key }), provider: 'openai', model: 'gpt-x' });
    const result = await native.run({ id: '1', prompt: 'q' }, 1);
    expect(result).toMatchObject({ ok: false, failureKind: 'identity', identityConfirmed: false, servedModel: 'Qwen/Qwen3-32B' });
  });

  it('a vendor error is infrastructure: identity stays unknown and no other model is tried', async () => {
    const http = scripted(() => ({ status: 503, body: 'overloaded' }));
    const native = createNativeArm({ client: createNativeBaselineClient({ http, env: key }), provider: 'openai', model: 'gpt-x' });
    const result = await native.run({ id: '1', prompt: 'q' }, 1);
    expect(http.calls).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, failureKind: 'infra', identityConfirmed: null });
  });

  it('a vendor that reports no model has not confirmed the baseline', async () => {
    const body = vendorBody('x', 'FINAL: 4') as Record<string, unknown>;
    delete body.model;
    const http = scripted(() => ({ status: 200, body }));
    const native = createNativeArm({ client: createNativeBaselineClient({ http, env: key }), provider: 'openai', model: 'gpt-x' });
    const result = await native.run({ id: '1', prompt: 'q' }, 1);
    expect(result.identityConfirmed).toBe(false);
  });
});

describe('gateway arms (simulated gateway)', () => {
  const base = { id: 'router' as const, label: 'router', baseUrl: 'https://gateway.example', apiKey: 'gw-secret-0123456789', body: { model: 'auto', strategy: 'single' }, maxCostUsd: 0.05 };
  const gatewayBody = (text: string, extra: Record<string, unknown> = {}) => ({
    choices: [{ message: { role: 'assistant', content: text } }],
    usage: { total_tokens: 120 },
    ailin_metadata: { cost_usd: 0.004, resolved_model: 'some-model', ...extra },
  });

  it('sends the arm body, no_cache and the client max_cost; reads cost from the gateway', async () => {
    const http = scripted(() => ({ status: 200, body: gatewayBody('FINAL: 4') }));
    const gateway = createGatewayArm({ ...base, http });
    const result = await gateway.run({ id: '1', prompt: '2+2?' }, 1);

    const request = http.calls[0];
    expect(request.url).toBe('https://gateway.example/v1/chat/completions');
    expect(request.headers.authorization).toBe('Bearer gw-secret-0123456789');
    expect(JSON.parse(request.body)).toMatchObject({ model: 'auto', strategy: 'single', no_cache: true, max_cost: 0.05, stream: false });
    expect(result).toMatchObject({ ok: true, costUsd: 0.004, totalTokens: 120, identityConfirmed: null });
  });

  it('a degraded placeholder, zero tokens and an empty answer are failed rows', async () => {
    for (const body of [
      gatewayBody('[DEGRADED] All execution attempts failed.'),
      { ...gatewayBody('x'), usage: { total_tokens: 0 } },
      gatewayBody('   '),
    ]) {
      const result = await createGatewayArm({ ...base, http: scripted(() => ({ status: 200, body })) }).run({ id: '1', prompt: 'q' }, 1);
      expect(result).toMatchObject({ ok: false, failureKind: 'infra' });
    }
  });

  it('a zero cost from the gateway is not a cost', async () => {
    const result = await createGatewayArm({ ...base, http: scripted(() => ({ status: 200, body: gatewayBody('FINAL: 4', { cost_usd: 0 }) })) }).run({ id: '1', prompt: 'q' }, 1);
    expect(result.costUsd).toBeNull();
  });

  it('an HTTP error keeps the status and never the key', async () => {
    const http = scripted(() => ({ status: 401, body: 'invalid key gw-secret-0123456789' }));
    const result = await createGatewayArm({ ...base, http }).run({ id: '1', prompt: 'q' }, 1);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTP 401');
    expect(result.error).not.toContain('gw-secret-0123456789');
  });

  it('refuses a plain-http gateway unless it is loopback, and credentials in the URL', () => {
    expect(() => assertGatewayUrl('http://gateway.example')).toThrow(/https/);
    expect(() => assertGatewayUrl('https://user:pw@gateway.example')).toThrow(/credentials/);
    expect(() => assertGatewayUrl('http://localhost:3000')).not.toThrow();
    expect(() => assertGatewayUrl('https://gateway.example')).not.toThrow();
  });
});

describe('vendored suites', () => {
  it('load at their planned sizes with unique ids and prompts that do not contain the key', () => {
    // LiveBench: 200 rows in the fixture, 150 gradable (the loader drops 50 old-format zebra-puzzle rows)
    const sizes = { gsm8k: 200, 'humaneval-plus': 164, 'livebench-reasoning': 150 } as const;
    for (const suite of ['gsm8k', 'humaneval-plus', 'livebench-reasoning'] as const) {
      const loaded = loadSuite(suite);
      expect(loaded.tasks).toHaveLength(sizes[suite]);
      expect(new Set(loaded.tasks.map((t) => t.id)).size).toBe(sizes[suite]);
      expect(loaded.tasks.every((t) => t.prompt.length > 0)).toBe(true);
      expect(meanPromptTokens(loaded)).toBeGreaterThan(20);
    }
  });

  it('a limit takes a deterministic prefix', () => {
    expect(loadSuite('gsm8k', 5).tasks.map((t) => t.id)).toEqual(loadSuite('gsm8k').tasks.slice(0, 5).map((t) => t.id));
  });
});

describe('end to end on GSM8K with simulated clients', () => {
  it('runs three arms over real vendored tasks, grades with the runner graders and reports', async () => {
    const suite = loadSuite('gsm8k', 6);
    const expectedById = new Map(suite.tasks.map((t) => [t.id, (suite.raw.get(t.id)!.answerCheck as { expected: number }).expected]));
    // The simulated vendor knows the answers of the first four tasks only.
    const promptToId = new Map(suite.tasks.map((t) => [t.prompt, t.id]));
    const key = { [baselineKeyName('openai')]: 'sk-test-0123456789' };
    const vendor = scripted((request) => {
      const prompt = JSON.parse(request.body).messages.at(-1).content as string;
      const id = promptToId.get(prompt)!;
      const answer = Number(id) % 20000 < 4 ? expectedById.get(id) : -1;
      return { status: 200, body: vendorBody('gpt-x-2026-04-23', `The answer.\nFINAL: ${answer}`) };
    });
    const gateway = scripted((request) => {
      const prompt = JSON.parse(request.body).messages.at(-1).content as string;
      const id = promptToId.get(prompt)!;
      return { status: 200, body: { choices: [{ message: { content: `FINAL: ${expectedById.get(id)}` } }], usage: { total_tokens: 90 }, ailin_metadata: { cost_usd: 0.002 } } };
    });
    const grade = await createRunnerGrader(suite.raw);
    const arms = [
      createNativeArm({ client: createNativeBaselineClient({ http: vendor, env: key }), provider: 'openai', model: 'gpt-x', price: { inputPerMtok: 1, outputPerMtok: 2 } }),
      createGatewayArm({ id: 'router', label: 'router', http: gateway, baseUrl: 'https://gateway.example', apiKey: 'gw-key-0123456789', body: { model: 'auto', strategy: 'single' }, maxCostUsd: 0.05 }),
      createGatewayArm({ id: 'collective-default', label: 'collective', http: gateway, baseUrl: 'https://gateway.example', apiKey: 'gw-key-0123456789', body: { model: 'auto', strategy: 'consensus' }, maxCostUsd: 0.05 }),
    ];

    const result = await runSuite({ suite: 'gsm8k', tasks: suite.tasks, arms, grade, concurrency: 3 });
    const summary = summarizeSuite('gsm8k', result.observations, { resamples: 500, seed: 2 });
    const native = summary.arms.find((a) => a.arm === 'native-single')!;
    const router = summary.arms.find((a) => a.arm === 'router')!;

    expect(result.observations).toHaveLength(18);
    expect(native.pass1).toBeCloseTo(4 / 6, 9);
    expect(native.identityRate).toBe(1);
    expect(router.pass1).toBe(1);
    expect(router.vsReference!.meanDelta).toBeCloseTo(2 / 6, 9);
    expect(native.cost.meanPerRowUsd).not.toBeNull();
    expect(renderReport([summary], { generatedAt: 'x', seed: 2, resamples: 500, nativeModel: 'openai/gpt-x', reasoningEffort: null, truncated: false })).toContain('| router | 6 | 100.0% |');
  });
});
