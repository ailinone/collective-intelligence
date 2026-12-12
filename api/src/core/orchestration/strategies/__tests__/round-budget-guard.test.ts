// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Round budget guard: helper contract.
 *
 * Pins the four outcomes, the pricing honesty rules (a price is only used when
 * it is real, never a zero or a stand-in), the flag semantics (read on every
 * call, `enforce` by default, `shadow`/`off` as rollbacks), the enforce decisions
 * (stop a round, trim a wave, price a missing price conservatively) and the
 * guarantees (counter,
 * no prompt text in logs, no exception ever reaches the caller).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import { estimateRequestInputTokens } from '@/core/coordination/collective-cost-guardrail';
import type { ChatRequest } from '@/types';

const logSpies = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/utils/logger', () => ({
  logger: { child: () => logSpies },
}));

import {
  LEGACY_ROUND_BUDGET_GUARD_MODE_ENV,
  ROUND_BUDGET_GUARD_MODE_ENV,
  assessRoundBudget,
  declaredOutputCap,
  getRoundBudgetGuardMode,
  guardRoundBudget,
  participantForRequest,
  resolveRoundCeilingUsd,
  sumTokens,
  type RoundParticipant,
  type RoundPricedModel,
} from '../round-budget-guard';

const COUNTER = 'ci_collective_cost_guard_total';

/** Synthetic prices, chosen only so the arithmetic is exact. */
function priced(overrides: Partial<RoundPricedModel> & { id: string }): RoundPricedModel {
  return {
    inputCostPer1k: 1,
    outputCostPer1k: 2,
    maxOutputTokens: 4096,
    ...overrides,
  };
}

function call(model: RoundPricedModel, inputTokens = 1000, outputTokens = 1000): RoundParticipant {
  return { model, inputTokens, outputTokens };
}

async function counterValue(strategy: string, outcome: string): Promise<number> {
  const metric = register.getSingleMetric(COUNTER);
  if (!metric) return 0;
  const { values } = await (
    metric as unknown as {
      get(): Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }>;
    }
  ).get();
  return values
    .filter((v) => v.labels.strategy === strategy && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

async function counterSeries(): Promise<number> {
  const metric = register.getSingleMetric(COUNTER);
  if (!metric) return 0;
  const { values } = await (metric as unknown as { get(): Promise<{ values: unknown[] }> }).get();
  return values.length;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  Object.values(logSpies).forEach((spy) => {
    spy.mockReset();
  });
  (register.getSingleMetric(COUNTER) as unknown as { reset(): void } | undefined)?.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getRoundBudgetGuardMode', () => {
  it('defaults to enforce when the flag is unset or empty', () => {
    expect(ROUND_BUDGET_GUARD_MODE_ENV).toBe('ROUND_BUDGET_GUARD_MODE');
    expect(getRoundBudgetGuardMode({})).toBe('enforce');
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: '' })).toBe('enforce');
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: 'enforce' })).toBe('enforce');
  });

  it('accepts shadow and off (the rollbacks) regardless of case and surrounding whitespace', () => {
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: 'shadow' })).toBe('shadow');
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: ' SHADOW ' })).toBe('shadow');
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: 'Off' })).toBe('off');
  });

  it('an unrecognized value is enforce, never a silent off', () => {
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: 'true' })).toBe('enforce');
    expect(getRoundBudgetGuardMode({ [ROUND_BUDGET_GUARD_MODE_ENV]: 'disabled' })).toBe('enforce');
  });

  it('still reads the former flag name when the new one is unset; the new one wins', () => {
    expect(getRoundBudgetGuardMode({ [LEGACY_ROUND_BUDGET_GUARD_MODE_ENV]: 'shadow' })).toBe('shadow');
    expect(
      getRoundBudgetGuardMode({
        [LEGACY_ROUND_BUDGET_GUARD_MODE_ENV]: 'off',
        [ROUND_BUDGET_GUARD_MODE_ENV]: 'enforce',
      })
    ).toBe('enforce');
  });

  it('warns once about an unrecognized value, not on every call', async () => {
    vi.resetModules();
    const fresh = await import('../round-budget-guard');
    fresh.getRoundBudgetGuardMode({ [fresh.ROUND_BUDGET_GUARD_MODE_ENV]: 'bogus' });
    fresh.getRoundBudgetGuardMode({ [fresh.ROUND_BUDGET_GUARD_MODE_ENV]: 'bogus' });
    fresh.getRoundBudgetGuardMode({ [fresh.ROUND_BUDGET_GUARD_MODE_ENV]: 'other' });
    expect(logSpies.warn).toHaveBeenCalledTimes(1);
  });

  it('reads the process environment on every call, never caching it', () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    expect(getRoundBudgetGuardMode()).toBe('shadow');
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'off');
    expect(getRoundBudgetGuardMode()).toBe('off');
  });
});

describe('assessRoundBudget: outcomes', () => {
  it('within: priced round under the ceiling, with the exact cost', () => {
    // 1000 in at 1 per 1k + 1000 out at 2 per 1k = 3
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 10,
      participants: [call(priced({ id: 'm1' }))],
    });
    expect(result.outcome).toBe('within');
    expect(result.estimatedCostUsd).toBe(3);
    expect(result.ceilingUsd).toBe(10);
    expect(result.unknownParticipantIds).toEqual([]);
  });

  it('sums every participant of the round', () => {
    const result = assessRoundBudget({
      strategy: 'consensus',
      ceilingUsd: 100,
      participants: [
        call(priced({ id: 'a' })),
        call(priced({ id: 'b' })),
        call(priced({ id: 'c' })),
      ],
    });
    expect(result.estimatedCostUsd).toBe(9);
    expect(result.participantCount).toBe(3);
  });

  it('treats a total exactly at the ceiling as within and anything above as exceeds', () => {
    const round = [call(priced({ id: 'm1' }))];
    expect(
      assessRoundBudget({ strategy: 'war-room', ceilingUsd: 3, participants: round }).outcome
    ).toBe('within');
    expect(
      assessRoundBudget({ strategy: 'war-room', ceilingUsd: 2.999, participants: round }).outcome
    ).toBe('exceeds');
  });

  it('exceeds: the priced round is over the ceiling', () => {
    const result = assessRoundBudget({
      strategy: 'consensus',
      ceilingUsd: 5,
      participants: [call(priced({ id: 'a' })), call(priced({ id: 'b' }))],
    });
    expect(result.outcome).toBe('exceeds');
    expect(result.estimatedCostUsd).toBe(6);
  });

  it('no_ceiling: nothing to compare against, however the ceiling is missing or invalid', () => {
    const round = [call(priced({ id: 'm1' }))];
    for (const ceilingUsd of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const result = assessRoundBudget({ strategy: 'war-room', ceilingUsd, participants: round });
      expect(result.outcome).toBe('no_ceiling');
      expect(result.ceilingUsd).toBeNull();
      // The estimate is still reported so the log stays useful.
      expect(result.estimatedCostUsd).toBe(3);
    }
  });

  it('no_ceiling wins over an unknown price', () => {
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: undefined,
      participants: [call(priced({ id: 'x', pricingProvenance: 'unknown' }))],
    });
    expect(result.outcome).toBe('no_ceiling');
  });

  it('a zero ceiling is a ceiling: a free round fits, a paid one does not', () => {
    const free = priced({
      id: 'f',
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      pricingProvenance: 'genuinely_free',
    });
    expect(
      assessRoundBudget({ strategy: 'war-room', ceilingUsd: 0, participants: [call(free)] }).outcome
    ).toBe('within');
    expect(
      assessRoundBudget({
        strategy: 'war-room',
        ceilingUsd: 0,
        participants: [call(priced({ id: 'p' }))],
      }).outcome
    ).toBe('exceeds');
  });

  it('empty round is unknown_cost, not an invented zero', () => {
    const result = assessRoundBudget({ strategy: 'war-room', ceilingUsd: 10, participants: [] });
    expect(result.outcome).toBe('unknown_cost');
    expect(result.estimatedCostUsd).toBeNull();
  });
});

describe('assessRoundBudget: pricing honesty', () => {
  it('a stand-in price (pricingProvenance unknown) is not a price', () => {
    const standIn = priced({
      id: 'sub',
      inputCostPer1k: 0.5,
      outputCostPer1k: 0.5,
      pricingProvenance: 'unknown',
    });
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 1000,
      participants: [call(standIn)],
    });
    expect(result.outcome).toBe('unknown_cost');
    expect(result.estimatedCostUsd).toBeNull();
    expect(result.unknownParticipantIds).toEqual(['sub']);
  });

  it('zero prices without proof of being free are unknown, never a free round', () => {
    const zero = priced({ id: 'zero', inputCostPer1k: 0, outputCostPer1k: 0 });
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 1000,
      participants: [call(zero)],
    });
    expect(result.outcome).toBe('unknown_cost');
    expect(result.estimatedCostUsd).toBeNull();
  });

  it('zero prices proven free (genuinely_free) are a known zero cost', () => {
    const free = priced({
      id: 'free',
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      pricingProvenance: 'genuinely_free',
    });
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 1,
      participants: [call(free)],
    });
    expect(result.outcome).toBe('within');
    expect(result.estimatedCostUsd).toBe(0);
  });

  it('a model priced on one side only (input zero, output positive) is priced', () => {
    const half = priced({ id: 'half', inputCostPer1k: 0, outputCostPer1k: 2 });
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 10,
      participants: [call(half)],
    });
    expect(result.outcome).toBe('within');
    expect(result.estimatedCostUsd).toBe(2);
  });

  it.each([
    ['NaN input price', { inputCostPer1k: Number.NaN }],
    ['negative output price', { outputCostPer1k: -1 }],
    ['infinite price', { inputCostPer1k: Number.POSITIVE_INFINITY }],
    ['missing price', { inputCostPer1k: undefined as unknown as number }],
  ])('%s is unknown_cost', (_label, patch) => {
    const result = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 1000,
      participants: [call(priced({ id: 'bad', ...patch }))],
    });
    expect(result.outcome).toBe('unknown_cost');
    expect(result.unknownParticipantIds).toEqual(['bad']);
  });

  it('unknown token counts are unknown_cost, never zero tokens', () => {
    const model = priced({ id: 'm1' });
    expect(
      assessRoundBudget({
        strategy: 'war-room',
        ceilingUsd: 1000,
        participants: [{ model, inputTokens: undefined, outputTokens: 10 }],
      }).outcome
    ).toBe('unknown_cost');
    expect(
      assessRoundBudget({
        strategy: 'war-room',
        ceilingUsd: 1000,
        participants: [{ model, inputTokens: 10, outputTokens: undefined }],
      }).outcome
    ).toBe('unknown_cost');
    expect(
      assessRoundBudget({
        strategy: 'war-room',
        ceilingUsd: 1000,
        participants: [{ model, inputTokens: Number.NaN, outputTokens: 10 }],
      }).outcome
    ).toBe('unknown_cost');
  });

  it('mixed round: priced part fits but one price is unknown -> unknown_cost with the lower bound', () => {
    const result = assessRoundBudget({
      strategy: 'consensus',
      ceilingUsd: 100,
      participants: [
        call(priced({ id: 'known' })),
        call(priced({ id: 'mystery', pricingProvenance: 'unknown' })),
      ],
    });
    expect(result.outcome).toBe('unknown_cost');
    expect(result.estimatedCostUsd).toBe(3);
    expect(result.unknownParticipantIds).toEqual(['mystery']);
  });

  it('mixed round: the priced part alone already exceeds -> exceeds (the unknown can only add)', () => {
    const result = assessRoundBudget({
      strategy: 'consensus',
      ceilingUsd: 2,
      participants: [
        call(priced({ id: 'known' })),
        call(priced({ id: 'mystery', pricingProvenance: 'unknown' })),
      ],
    });
    expect(result.outcome).toBe('exceeds');
    expect(result.unknownParticipantIds).toEqual(['mystery']);
  });
});

describe('assessRoundBudget: precomputed estimate and spend', () => {
  it('accepts a precomputed estimate', () => {
    expect(
      assessRoundBudget({ strategy: 'war-room', ceilingUsd: 1, estimatedCostUsd: 0.5 }).outcome
    ).toBe('within');
    expect(
      assessRoundBudget({ strategy: 'war-room', ceilingUsd: 1, estimatedCostUsd: 1.5 }).outcome
    ).toBe('exceeds');
    expect(
      assessRoundBudget({ strategy: 'war-room', estimatedCostUsd: 0.5, ceilingUsd: undefined })
        .outcome
    ).toBe('no_ceiling');
  });

  it('an invalid precomputed estimate is unknown_cost, never zero', () => {
    for (const estimatedCostUsd of [Number.NaN, -0.1, Number.POSITIVE_INFINITY]) {
      const result = assessRoundBudget({ strategy: 'war-room', ceilingUsd: 1, estimatedCostUsd });
      expect(result.outcome).toBe('unknown_cost');
      expect(result.estimatedCostUsd).toBeNull();
    }
  });

  it('counts spend from earlier rounds against the ceiling', () => {
    const round = [call(priced({ id: 'm1' }))]; // 3
    expect(
      assessRoundBudget({ strategy: 'quality-multipass', ceilingUsd: 10, participants: round })
        .outcome
    ).toBe('within');
    const result = assessRoundBudget({
      strategy: 'quality-multipass',
      ceilingUsd: 10,
      participants: round,
      alreadySpentUsd: 7.5,
    });
    expect(result.outcome).toBe('exceeds');
    expect(result.alreadySpentUsd).toBe(7.5);
  });

  it('an invalid spend figure cannot certify within', () => {
    const result = assessRoundBudget({
      strategy: 'quality-multipass',
      ceilingUsd: 10,
      participants: [call(priced({ id: 'm1' }))],
      alreadySpentUsd: Number.NaN,
    });
    expect(result.outcome).toBe('unknown_cost');
  });
});

describe('token helpers', () => {
  it('declaredOutputCap prefers the request cap, bounded by the model limit', () => {
    expect(declaredOutputCap({ maxOutputTokens: 4096 }, 1000)).toBe(1000);
    expect(declaredOutputCap({ maxOutputTokens: 4096 }, 99999)).toBe(4096);
    expect(declaredOutputCap({ maxOutputTokens: 4096 })).toBe(4096);
  });

  it('declaredOutputCap never invents a limit', () => {
    expect(declaredOutputCap({ maxOutputTokens: 0 })).toBeUndefined();
    expect(declaredOutputCap({ maxOutputTokens: Number.NaN }, 0)).toBeUndefined();
    expect(declaredOutputCap({ maxOutputTokens: 0 }, 500)).toBe(500);
  });

  it('sumTokens is unknown as soon as one part is unknown', () => {
    expect(sumTokens(10, 20, 5)).toBe(35);
    expect(sumTokens(10, undefined)).toBeUndefined();
    expect(sumTokens(10, Number.NaN)).toBeUndefined();
    expect(sumTokens(-1, 5)).toBeUndefined();
  });

  it('participantForRequest uses the coordination input-token rule and the declared output cap', () => {
    const request = {
      model: 'auto',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
      ],
      max_tokens: 700,
    } as unknown as ChatRequest;
    const model = priced({ id: 'm1', maxOutputTokens: 4096 });
    const participant = participantForRequest(model, request);
    expect(participant.inputTokens).toBe(estimateRequestInputTokens(request));
    expect(participant.outputTokens).toBe(700);
    expect(participant.model).toBe(model);
  });
});

describe('resolveRoundCeilingUsd', () => {
  it('takes the tightest finite non-negative cap on the context', () => {
    expect(resolveRoundCeilingUsd({ budget: 0.5, maxCost: 0.3, cogsBudgetUsd: 0.4 })).toBe(0.3);
    expect(resolveRoundCeilingUsd({ cogsBudgetUsd: 0.2 })).toBe(0.2);
    expect(resolveRoundCeilingUsd({ maxCost: 0 })).toBe(0);
  });

  it('ignores missing and invalid caps', () => {
    expect(resolveRoundCeilingUsd({})).toBeUndefined();
    expect(
      resolveRoundCeilingUsd({
        budget: Number.NaN,
        maxCost: -1,
        cogsBudgetUsd: Number.POSITIVE_INFINITY,
      })
    ).toBeUndefined();
    expect(resolveRoundCeilingUsd({ budget: Number.NaN, maxCost: 2 })).toBe(2);
  });
});

describe('guardRoundBudget: off and shadow (the rollbacks)', () => {
  const context = { requestId: 'req-1', budget: 10 };
  const describeRound = () => ({ participants: [call(priced({ id: 'm1' }))] });

  it('off: inert, the round is not even described, nothing is counted, the round runs', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'off');
    const describeSpy = vi.fn(describeRound);
    const decision = guardRoundBudget('war-room', { ...context, budget: 0 }, describeSpy);
    expect(decision.proceed).toBe(true);
    expect(describeSpy).not.toHaveBeenCalled();
    expect(await counterSeries()).toBe(0);
    expect(logSpies.info).not.toHaveBeenCalled();
    expect(logSpies.debug).not.toHaveBeenCalled();
  });

  it('shadow: counts the decision under strategy and outcome labels and always proceeds', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    guardRoundBudget('war-room', context, describeRound);
    guardRoundBudget('war-room', context, describeRound);
    const blown = guardRoundBudget('consensus', { requestId: 'req-2', budget: 1 }, describeRound);
    guardRoundBudget('critique-repair', { requestId: 'req-3' }, describeRound);
    guardRoundBudget('quality-multipass', context, () => ({
      participants: [call(priced({ id: 'm1', pricingProvenance: 'unknown' }))],
    }));

    expect(blown.proceed).toBe(true);
    expect(await counterValue('war-room', 'within')).toBe(2);
    expect(await counterValue('consensus', 'exceeds')).toBe(1);
    expect(await counterValue('critique-repair', 'no_ceiling')).toBe(1);
    expect(await counterValue('quality-multipass', 'unknown_cost')).toBe(1);
  });

  it('shadow: a ceiling from the context drives the outcome (tightest of budget, maxCost, cogs)', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    guardRoundBudget('war-room', { requestId: 'r', budget: 100, maxCost: 1 }, describeRound);
    expect(await counterValue('war-room', 'exceeds')).toBe(1);
  });

  it('shadow: spend from earlier rounds reaches the assessment', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    guardRoundBudget('quality-multipass', { requestId: 'r', budget: 10 }, () => ({
      participants: [call(priced({ id: 'm1' }))],
      alreadySpentUsd: 8,
    }));
    expect(await counterValue('quality-multipass', 'exceeds')).toBe(1);
  });

  it('reads the flag on every call: flipping it takes effect without a restart', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    guardRoundBudget('war-room', context, describeRound);
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'off');
    guardRoundBudget('war-room', context, describeRound);
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    guardRoundBudget('war-room', context, describeRound);
    expect(await counterValue('war-room', 'within')).toBe(2);
  });

  it('logs the decision without any request text', async () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    const canary = 'CANARY-PROMPT-TEXT-7f3a';
    const request = {
      messages: [{ role: 'user', content: canary }],
      max_tokens: 100,
    } as unknown as ChatRequest;
    guardRoundBudget('war-room', context, () => ({
      participants: [participantForRequest(priced({ id: 'm1' }), request)],
    }));
    const logged = JSON.stringify([
      ...logSpies.info.mock.calls,
      ...logSpies.debug.mock.calls,
      ...logSpies.warn.mock.calls,
    ]);
    expect(logged).toContain('war-room');
    expect(logged).not.toContain(canary);
  });

  it.each(['shadow', 'enforce'])(
    '%s: an exception while describing the round is swallowed, nothing is counted, the round runs',
    async (mode) => {
      vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, mode);
      let decision: ReturnType<typeof guardRoundBudget> | undefined;
      expect(() => {
        decision = guardRoundBudget('war-room', context, () => {
          throw new Error('estimator exploded');
        });
      }).not.toThrow();
      expect(decision?.proceed).toBe(true);
      expect(await counterSeries()).toBe(0);
    }
  );

  it('a malformed round (not an array of participants) is swallowed', () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    expect(() =>
      guardRoundBudget('war-room', context, () => ({
        participants: undefined as unknown as RoundParticipant[],
      }))
    ).not.toThrow();
  });

  it('a failing logger cannot surface either', () => {
    vi.stubEnv(ROUND_BUDGET_GUARD_MODE_ENV, 'shadow');
    logSpies.debug.mockImplementation(() => {
      throw new Error('logger down');
    });
    logSpies.warn.mockImplementation(() => {
      throw new Error('logger down');
    });
    expect(() => guardRoundBudget('war-room', context, describeRound)).not.toThrow();
    expect(() =>
      guardRoundBudget('war-room', context, () => {
        throw new Error('estimator exploded');
      })
    ).not.toThrow();
  });
});

describe('guardRoundBudget: enforce (the default)', () => {
  // m1: 1000 in at $1/1k + 1000 out at $2/1k = $3 per call
  const round = (n: number, spent?: number) => () => ({
    participants: Array.from({ length: n }, (_, i) => call(priced({ id: `m${i}` }))),
    alreadySpentUsd: spent,
  });

  it('is what an unset flag means', () => {
    const decision = guardRoundBudget('quality-multipass', { requestId: 'r', maxCost: 1 }, round(1));
    expect(decision.proceed).toBe(false);
  });

  it('a refinement round that does not fit max_cost is not opened', async () => {
    const decision = guardRoundBudget('critique-repair', { requestId: 'r', maxCost: 10 }, round(1, 8));
    expect(decision).toMatchObject({ proceed: false, keep: 0 });
    expect(await counterValue('critique-repair', 'stopped')).toBe(1);
  });

  it('a round that fits is opened whole', async () => {
    const decision = guardRoundBudget('critique-repair', { requestId: 'r', maxCost: 10 }, round(3));
    expect(decision).toMatchObject({ proceed: true, keep: 3 });
    expect(await counterValue('critique-repair', 'within')).toBe(1);
  });

  it('a fan-out wave is trimmed to the participants that fit', async () => {
    const decision = guardRoundBudget('war-room', { requestId: 'r', maxCost: 7 }, round(5), {
      minParticipants: 1,
    });
    expect(decision).toMatchObject({ proceed: true, keep: 2 });
    expect(await counterValue('war-room', 'trimmed')).toBe(1);
  });

  it('the first wave keeps its minimum even when one call is over the ceiling', () => {
    const decision = guardRoundBudget('consensus', { requestId: 'r', maxCost: 0.5 }, round(3), {
      minParticipants: 1,
    });
    expect(decision).toMatchObject({ proceed: true, keep: 1 });
  });

  it('once money is spent the minimum no longer applies: an over-budget wave is stopped', () => {
    const decision = guardRoundBudget('war-room', { requestId: 'r', maxCost: 5 }, round(3, 4), {
      minParticipants: 1,
    });
    expect(decision).toMatchObject({ proceed: false, keep: 0 });
  });

  it('a missing price is never zero: unpriced participants share the whole ceiling by tokens', () => {
    const unknown = (id: string, tokens: number): RoundParticipant =>
      call(priced({ id, inputCostPer1k: 0, outputCostPer1k: 0 }), tokens, tokens);
    const assessment = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 9,
      participants: [unknown('a', 1000), unknown('b', 2000)],
      conservativeUnknownPricing: true,
    });
    expect(assessment.participantCostsUsd).toEqual([3, 6]);
    expect(assessment.outcome).toBe('within');

    // With any spend already made, the same unpriced round no longer fits.
    const second = guardRoundBudget('critique-repair', { requestId: 'r', maxCost: 9 }, () => ({
      participants: [unknown('a', 1000), unknown('b', 2000)],
      alreadySpentUsd: 0.01,
    }));
    expect(second.proceed).toBe(false);
  });

  it('the catalog stand-in price of an unproven row is used before the ceiling share', () => {
    const assessment = assessRoundBudget({
      strategy: 'war-room',
      ceilingUsd: 100,
      participants: [call(priced({ id: 'x', pricingProvenance: 'unknown' }))],
      conservativeUnknownPricing: true,
    });
    expect(assessment.participantCostsUsd).toEqual([3]);
  });

  it('no ceiling: the round runs', async () => {
    const decision = guardRoundBudget('war-room', { requestId: 'r' }, round(9));
    expect(decision.proceed).toBe(true);
    expect(await counterValue('war-room', 'no_ceiling')).toBe(1);
  });
});

describe('metric registration', () => {
  it('declares one counter with closed labels in the default registry', () => {
    const metric = register.getSingleMetric(COUNTER) as unknown as { labelNames: string[] };
    expect(metric).toBeDefined();
    expect(metric.labelNames).toEqual(['strategy', 'outcome']);
  });

  it('re-importing the module reuses the registered counter instead of throwing', async () => {
    vi.resetModules();
    await expect(import('../round-budget-guard')).resolves.toBeDefined();
    expect(register.getSingleMetric(COUNTER)).toBeDefined();
  });
});
