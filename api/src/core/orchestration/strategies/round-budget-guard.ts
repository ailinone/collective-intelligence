// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Round budget guard.
 *
 * sensitivity-consensus and tri-role-collective run a pre-flight cost check
 * before a round (`collective-cost-guardrail.ts`). quality-multipass,
 * critique-repair, war-room and the initial consensus wave used to fan out
 * with no check at all: the request ceiling was only observed after the money
 * was spent. This module answers one question for those four, the same way
 * every time: does the round about to be dispatched fit under the request's
 * spend ceiling (the client's `max_cost`, the context budget or the COGS cap,
 * whichever is tightest)?
 *
 * MODES (`ROUND_BUDGET_GUARD_MODE`; the former name
 * `COLLECTIVE_ROUND_BUDGET_GUARD_MODE` is still read when the new one is unset):
 *  - `enforce` (default, and what any unrecognised value means): a round that
 *    does not fit is not opened. A refinement round (the next multipass pass,
 *    the next critique/repair iteration) is skipped and the strategy returns
 *    the best answer it already has; a fan-out wave (consensus voters,
 *    war-room specialists) is trimmed to the participants that fit, keeping
 *    the minimum the strategy needs to answer at all.
 *  - `shadow`: decide and record only, nothing is trimmed or skipped.
 *  - `off`: no evaluation.
 * Every decision lands in `ci_collective_cost_guard_total{strategy,outcome}`
 * and a log line. Any failure inside the guard is swallowed and lets the round
 * run.
 *
 * Pricing honesty. A price is used as a price only when it is actually known:
 * a zero price counts only when the catalog proves the model is free
 * (`pricingProvenance === 'genuinely_free'`). A participant without a known
 * price is never priced at zero. When the guard decides (`enforce`) it is
 * priced conservatively: at the engine's catalog stand-in price when the row
 * carries one (`pricingProvenance === 'unknown'` with a positive figure), else
 * at its share of the ceiling in proportion to its tokens, so a round of
 * unpriced participants is assumed to cost the whole ceiling. In `shadow` the
 * assessment keeps reporting such rounds as `unknown_cost`.
 *
 * Estimates are worst case on the output side, like the coordination
 * guardrail: output tokens are the request's `max_tokens` (or the model's
 * declared output limit), so `exceeds` means "the worst case does not fit",
 * not "this round will cost X". The input side counts the messages the hook
 * can see; system prompts a strategy adds later are not included.
 */

import { Counter, register } from 'prom-client';
import { estimateRequestInputTokens } from '@/core/coordination/collective-cost-guardrail';
import { logger } from '@/utils/logger';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';

const log = logger.child({ component: 'round-budget-guard' });

// ─── Types ──────────────────────────────────────────────────────────────

export const ROUND_BUDGET_GUARD_MODE_ENV = 'ROUND_BUDGET_GUARD_MODE';
/** Former name of the flag, read only when the new one is unset. */
export const LEGACY_ROUND_BUDGET_GUARD_MODE_ENV = 'COLLECTIVE_ROUND_BUDGET_GUARD_MODE';

export type RoundBudgetGuardMode = 'off' | 'shadow' | 'enforce';

/** Closed set of strategies wired to the guard; also the metric label values. */
export type RoundBudgetStrategy =
  'consensus' | 'quality-multipass' | 'critique-repair' | 'war-room';

export type RoundBudgetOutcome = 'within' | 'exceeds' | 'unknown_cost' | 'no_ceiling';

/** Metric outcomes: the assessment, or what `enforce` did about an `exceeds`. */
type RecordedOutcome = RoundBudgetOutcome | 'trimmed' | 'stopped';

export type RoundPricedModel = Pick<
  Model,
  'id' | 'inputCostPer1k' | 'outputCostPer1k' | 'maxOutputTokens' | 'pricingProvenance'
>;

export interface RoundParticipant {
  readonly model: RoundPricedModel;
  /** Prompt tokens of this call. `undefined` when the caller cannot bound them. */
  readonly inputTokens: number | undefined;
  /** Completion token ceiling of this call. `undefined` when no limit is declared. */
  readonly outputTokens: number | undefined;
}

export interface RoundDescription {
  readonly participants: readonly RoundParticipant[];
  /** Spend already committed by earlier rounds of the same request (USD). */
  readonly alreadySpentUsd?: number;
}

type AssessInputBase = {
  readonly strategy: RoundBudgetStrategy;
  /** Request spend ceiling in USD. `undefined` (or invalid) means no ceiling. */
  readonly ceilingUsd: number | undefined;
  readonly alreadySpentUsd?: number;
  /** Price participants without a known price conservatively instead of reporting `unknown_cost`. */
  readonly conservativeUnknownPricing?: boolean;
};

export type AssessRoundBudgetInput = AssessInputBase &
  (
    | { readonly estimatedCostUsd: number; readonly participants?: never }
    | { readonly participants: readonly RoundParticipant[]; readonly estimatedCostUsd?: never }
  );

export interface RoundBudgetAssessment {
  readonly strategy: RoundBudgetStrategy;
  readonly outcome: RoundBudgetOutcome;
  /**
   * Sum over the participants that could be priced; `null` when none could.
   * A lower bound whenever `unknownParticipantIds` is not empty.
   */
  readonly estimatedCostUsd: number | null;
  readonly alreadySpentUsd: number;
  readonly ceilingUsd: number | null;
  readonly participantCount: number;
  readonly unknownParticipantIds: readonly string[];
  /** Cost of each participant, in order (conservative figures included); `null` = unpriced. */
  readonly participantCostsUsd: ReadonlyArray<number | null>;
}

/** What a strategy does with the round it was about to open. */
export interface RoundBudgetDecision {
  /** False: do not open the round. */
  readonly proceed: boolean;
  /** How many of the described participants may run (all of them when nothing was trimmed). */
  readonly keep: number;
  readonly assessment?: RoundBudgetAssessment;
}

export interface GuardRoundOptions {
  /**
   * Fan-out wave: trim to the participants that fit instead of skipping the
   * round, never below `minParticipants` while nothing has been spent yet (the
   * strategy must still be able to answer). Absent: the round runs whole or
   * not at all.
   */
  readonly minParticipants?: number;
}

// ─── Metric ─────────────────────────────────────────────────────────────

const COUNTER_NAME = 'ci_collective_cost_guard_total';

const roundBudgetGuardTotal: Counter<'strategy' | 'outcome'> =
  (register.getSingleMetric(COUNTER_NAME) as Counter<'strategy' | 'outcome'> | undefined) ??
  new Counter({
    name: COUNTER_NAME,
    help: 'Round budget decisions for collective strategies (within, exceeds, unknown_cost, no_ceiling, trimmed, stopped)',
    labelNames: ['strategy', 'outcome'],
  });

// ─── Mode ───────────────────────────────────────────────────────────────

let warnedUnrecognizedMode = false;

/**
 * Read on every call so an operator can flip the flag without a restart.
 * `shadow` and `off` are the rollbacks; anything else, including an unset or
 * misspelt value, is `enforce`: the safe reading of a misconfiguration is the
 * one that does not spend past the ceiling.
 */
export function getRoundBudgetGuardMode(
  env: Record<string, string | undefined> = process.env
): RoundBudgetGuardMode {
  const raw = (env[ROUND_BUDGET_GUARD_MODE_ENV] ?? env[LEGACY_ROUND_BUDGET_GUARD_MODE_ENV])
    ?.trim()
    .toLowerCase();
  if (raw === 'shadow' || raw === 'off') return raw;
  if (raw && raw !== 'enforce' && !warnedUnrecognizedMode) {
    warnedUnrecognizedMode = true;
    log.warn(
      { envVar: ROUND_BUDGET_GUARD_MODE_ENV },
      'Unrecognized round budget guard mode, treating it as enforce (supported: enforce, shadow, off)'
    );
  }
  return 'enforce';
}

// ─── Pure helpers ───────────────────────────────────────────────────────

const isNonNegativeFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

const isPositiveFinite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Tightest finite, non-negative cap declared on the request context. */
export function resolveRoundCeilingUsd(
  context: Pick<OrchestrationContext, 'budget' | 'maxCost' | 'cogsBudgetUsd'>
): number | undefined {
  const caps = [context.budget, context.maxCost, context.cogsBudgetUsd].filter(isNonNegativeFinite);
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

/**
 * Per-1k prices when they are real, `null` otherwise. Zero is a price only
 * when the catalog says the model is genuinely free.
 */
function knownPricesPer1k(model: RoundPricedModel): { input: number; output: number } | null {
  if (model.pricingProvenance === 'unknown') return null;
  const input = model.inputCostPer1k;
  const output = model.outputCostPer1k;
  if (!isNonNegativeFinite(input) || !isNonNegativeFinite(output)) return null;
  if (input === 0 && output === 0 && model.pricingProvenance !== 'genuinely_free') return null;
  return { input, output };
}

/** The engine's conservative stand-in price for an unproven row, when it wrote a positive one. */
function standInPricesPer1k(model: RoundPricedModel): { input: number; output: number } | null {
  if (model.pricingProvenance !== 'unknown') return null;
  const input = model.inputCostPer1k;
  const output = model.outputCostPer1k;
  if (!isNonNegativeFinite(input) || !isNonNegativeFinite(output)) return null;
  return input > 0 || output > 0 ? { input, output } : null;
}

/**
 * Completion ceiling of one call: the request's `max_tokens`, bounded by the
 * model's declared output limit. `undefined` when neither is known, so the
 * caller reports `unknown_cost` instead of inventing a number.
 */
export function declaredOutputCap(
  model: Pick<Model, 'maxOutputTokens'>,
  requestMaxTokens?: number
): number | undefined {
  const fromRequest = isPositiveFinite(requestMaxTokens) ? requestMaxTokens : undefined;
  const fromModel = isPositiveFinite(model.maxOutputTokens) ? model.maxOutputTokens : undefined;
  if (fromRequest !== undefined && fromModel !== undefined) return Math.min(fromRequest, fromModel);
  return fromRequest ?? fromModel;
}

/** Sum of token counts; `undefined` as soon as one part is unknown. */
export function sumTokens(...parts: ReadonlyArray<number | undefined>): number | undefined {
  let total = 0;
  for (const part of parts) {
    if (!isNonNegativeFinite(part)) return undefined;
    total += part;
  }
  return total;
}

/** Same input-token rule of thumb the coordination guardrail uses. */
export function estimateInputTokens(request: Pick<ChatRequest, 'messages'>): number {
  return estimateRequestInputTokens(request);
}

/** A call that sends `request` as-is to `model`. */
export function participantForRequest(
  model: RoundPricedModel,
  request: Pick<ChatRequest, 'messages' | 'max_tokens'>
): RoundParticipant {
  return {
    model,
    inputTokens: estimateInputTokens(request),
    outputTokens: declaredOutputCap(model, request.max_tokens),
  };
}

function costAt(prices: { input: number; output: number }, participant: RoundParticipant): number | null {
  const { inputTokens, outputTokens } = participant;
  if (!isNonNegativeFinite(inputTokens) || !isNonNegativeFinite(outputTokens)) return null;
  return (inputTokens / 1000) * prices.input + (outputTokens / 1000) * prices.output;
}

function priceParticipant(participant: RoundParticipant): number | null {
  const prices = knownPricesPer1k(participant.model);
  return prices ? costAt(prices, participant) : null;
}

/**
 * Conservative cost of the participants without a known price: the stand-in
 * catalog price when there is one, else their token share of the ceiling (an
 * equal share when tokens are unknown too). Never zero for a positive ceiling.
 */
function conservativeCosts(
  participants: readonly RoundParticipant[],
  known: ReadonlyArray<number | null>,
  ceilingUsd: number
): number[] {
  const costs = known.map((cost, i) => {
    if (cost !== null) return cost;
    const standIn = standInPricesPer1k(participants[i].model);
    return standIn ? costAt(standIn, participants[i]) : null;
  });
  const unpriced = costs.map((cost, i) => (cost === null ? i : -1)).filter((i) => i >= 0);
  if (unpriced.length === 0) return costs as number[];

  const tokensOf = (p: RoundParticipant): number | undefined => sumTokens(p.inputTokens, p.outputTokens);
  const tokenTotal = participants.reduce((sum, p) => sum + (tokensOf(p) ?? 0), 0);
  const allTokensKnown = participants.every((p) => tokensOf(p) !== undefined);
  for (const i of unpriced) {
    const tokens = tokensOf(participants[i]);
    costs[i] =
      allTokensKnown && tokenTotal > 0 && tokens !== undefined
        ? ceilingUsd * (tokens / tokenTotal)
        : ceilingUsd / participants.length;
  }
  return costs as number[];
}

// ─── Assessment ─────────────────────────────────────────────────────────

/**
 * Compare a round's estimated cost with the request ceiling.
 *
 * - `no_ceiling`: nothing to compare against (checked first).
 * - `exceeds`: spent so far plus the priced part of the round is already over
 *   the ceiling. Unknown participants can only add to it, so this holds even
 *   when some prices are unknown.
 * - `unknown_cost`: the priced part fits, but at least one price, token count
 *   or spend figure is unknown (or there is nothing to price). Never returned
 *   with `conservativeUnknownPricing`, which prices every participant.
 * - `within`: everything priced, total at or under the ceiling.
 */
export function assessRoundBudget(input: AssessRoundBudgetInput): RoundBudgetAssessment {
  const ceilingUsd = isNonNegativeFinite(input.ceilingUsd) ? input.ceilingUsd : null;
  const spentValid =
    input.alreadySpentUsd === undefined || isNonNegativeFinite(input.alreadySpentUsd);
  const alreadySpentUsd = isNonNegativeFinite(input.alreadySpentUsd) ? input.alreadySpentUsd : 0;
  const conservative = input.conservativeUnknownPricing === true && ceilingUsd !== null;

  let pricedCostUsd = 0;
  let pricedCount = 0;
  let participantCount = 0;
  const unknownParticipantIds: string[] = [];
  let participantCostsUsd: Array<number | null> = [];
  let estimateUnknown = false;

  if (input.participants !== undefined) {
    participantCount = input.participants.length;
    estimateUnknown = participantCount === 0;
    const known = input.participants.map(priceParticipant);
    input.participants.forEach((participant, i) => {
      if (known[i] === null) unknownParticipantIds.push(participant.model.id);
    });
    participantCostsUsd = conservative
      ? conservativeCosts(input.participants, known, ceilingUsd as number)
      : known;
    for (const cost of participantCostsUsd) {
      if (cost !== null) {
        pricedCostUsd += cost;
        pricedCount += 1;
      }
    }
  } else if (isNonNegativeFinite(input.estimatedCostUsd)) {
    pricedCostUsd = input.estimatedCostUsd;
    pricedCount = 1;
    participantCostsUsd = [pricedCostUsd];
  } else {
    estimateUnknown = true;
  }

  const stillUnknown = conservative ? false : unknownParticipantIds.length > 0;
  let outcome: RoundBudgetOutcome;
  if (ceilingUsd === null) {
    outcome = 'no_ceiling';
  } else if (alreadySpentUsd + pricedCostUsd > ceilingUsd) {
    outcome = 'exceeds';
  } else if (estimateUnknown || stillUnknown || !spentValid) {
    outcome = 'unknown_cost';
  } else {
    outcome = 'within';
  }

  return {
    strategy: input.strategy,
    outcome,
    estimatedCostUsd: pricedCount > 0 ? pricedCostUsd : null,
    alreadySpentUsd,
    ceilingUsd,
    participantCount,
    unknownParticipantIds,
    participantCostsUsd,
  };
}

/**
 * How many leading participants fit under the ceiling given what is already
 * spent. Pure.
 */
export function participantsWithinCeiling(assessment: RoundBudgetAssessment): number {
  if (assessment.ceilingUsd === null) return assessment.participantCount;
  let total = assessment.alreadySpentUsd;
  let fit = 0;
  for (const cost of assessment.participantCostsUsd) {
    if (cost === null) break;
    if (total + cost > assessment.ceilingUsd) break;
    total += cost;
    fit += 1;
  }
  return fit;
}

// ─── Decision ───────────────────────────────────────────────────────────

const PROCEED_ALL: RoundBudgetDecision = { proceed: true, keep: Number.POSITIVE_INFINITY };

/**
 * Strategy entry point: may the round described by `describeRound` open, and
 * with how many participants? With the flag `off` it returns before
 * evaluating `describeRound`. In `shadow` it assesses and records, and always
 * proceeds. In `enforce` an `exceeds` round is skipped (or, for a fan-out wave
 * with `minParticipants`, trimmed). Never throws: a failure lets the round run.
 *
 * `describeRound` is lazy on purpose: building participants walks request
 * messages, which should only happen when the guard is on.
 */
export function guardRoundBudget(
  strategy: RoundBudgetStrategy,
  context: Pick<OrchestrationContext, 'budget' | 'maxCost' | 'cogsBudgetUsd' | 'requestId'>,
  describeRound: () => RoundDescription,
  options: GuardRoundOptions = {}
): RoundBudgetDecision {
  try {
    const mode = getRoundBudgetGuardMode();
    if (mode === 'off') return PROCEED_ALL;

    const round = describeRound();
    const enforce = mode === 'enforce';
    const assessment = assessRoundBudget({
      strategy,
      ceilingUsd: resolveRoundCeilingUsd(context),
      participants: round.participants,
      alreadySpentUsd: round.alreadySpentUsd,
      conservativeUnknownPricing: enforce,
    });

    let decision: RoundBudgetDecision = { proceed: true, keep: assessment.participantCount, assessment };
    let recorded: RecordedOutcome = assessment.outcome;
    if (enforce && assessment.outcome === 'exceeds') {
      const minimum = options.minParticipants;
      if (minimum === undefined) {
        decision = { proceed: false, keep: 0, assessment };
        recorded = 'stopped';
      } else {
        const fit = participantsWithinCeiling(assessment);
        const floor = assessment.alreadySpentUsd > 0 ? 0 : Math.max(0, minimum);
        const keep = Math.min(assessment.participantCount, Math.max(fit, floor));
        decision = { proceed: keep > 0, keep, assessment };
        recorded = keep > 0 ? 'trimmed' : 'stopped';
      }
    }

    roundBudgetGuardTotal.inc({ strategy, outcome: recorded });
    const level = recorded === 'within' || recorded === 'no_ceiling' || recorded === 'unknown_cost' ? 'debug' : 'info';
    log[level](
      {
        requestId: context.requestId,
        strategy,
        mode,
        outcome: recorded,
        keep: decision.keep,
        estimatedCostUsd: assessment.estimatedCostUsd,
        alreadySpentUsd: assessment.alreadySpentUsd,
        ceilingUsd: assessment.ceilingUsd,
        participantCount: assessment.participantCount,
        unknownParticipantIds: assessment.unknownParticipantIds.slice(0, 5),
      },
      'Round budget guard'
    );
    return decision;
  } catch (error) {
    reportGuardFailure(strategy, error);
    return PROCEED_ALL;
  }
}

function reportGuardFailure(strategy: RoundBudgetStrategy, error: unknown): void {
  try {
    log.warn(
      { strategy, error: error instanceof Error ? error.message : String(error) },
      'Round budget guard failed, letting the round run'
    );
  } catch {
    /* a broken logger must not surface in a strategy */
  }
}
