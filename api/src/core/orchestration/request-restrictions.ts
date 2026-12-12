// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-request model restrictions that hold on EVERY selection path (R0-23).
 *
 * `excludedProviders` and the per-1k price ceilings of `ailin_constraints` are
 * a promise to the caller (data governance, spend): no call made on behalf of
 * the request may reach an excluded provider or a model above the ceiling. The
 * orchestration engine applied them to the pool it builds for the strategies,
 * but the calls a request triggers on the side — the post-response judge, the
 * consensus / safety-quorum / media judges, the synthesis coordinator, the
 * self-critique model, the triage fallback, a retry on another provider —
 * chose their model from the whole catalog and sent the prompt or the answer to
 * a provider the caller had excluded.
 *
 * The engine now stamps the restrictions on the request's execution state
 * (`enterOrInheritExecution`), so any code running under that request reads
 * them with `currentRequestRestrictions()` without a parameter being threaded
 * through every layer. A path that holds the request's context can pass its own
 * restrictions instead (`restrictionsFromContext`).
 *
 * The filters FAIL CLOSED: when a restriction leaves no candidate, the helpers
 * return an empty list and the caller must not fall back to the unrestricted
 * catalog.
 */

import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import { getNestedExecutionState } from '@/core/orchestration/nested-execution-context';

export interface ModelRequestRestrictions {
  /** Lower-cased provider names and ids the request excludes. */
  readonly excludedProviders: readonly string[];
  readonly maxInputCostPer1k?: number;
  readonly maxOutputCostPer1k?: number;
  readonly maxAverageCostPer1k?: number;
}

/** The slice of a model the restrictions read. */
export type RestrictableModel = Pick<Model, 'provider'> &
  Partial<Pick<Model, 'providerId' | 'inputCostPer1k' | 'outputCostPer1k'>>;

type RestrictionSource = {
  excludedProviders?: readonly string[];
  maxInputCostPer1k?: number;
  maxOutputCostPer1k?: number;
  maxAverageCostPer1k?: number;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalize(source: RestrictionSource | undefined): ModelRequestRestrictions | undefined {
  if (!source) return undefined;
  const excluded = Array.from(
    new Set(
      (source.excludedProviders ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0)
    )
  );
  const maxInputCostPer1k = finiteNumber(source.maxInputCostPer1k);
  const maxOutputCostPer1k = finiteNumber(source.maxOutputCostPer1k);
  const maxAverageCostPer1k = finiteNumber(source.maxAverageCostPer1k);
  if (
    excluded.length === 0 &&
    maxInputCostPer1k === undefined &&
    maxOutputCostPer1k === undefined &&
    maxAverageCostPer1k === undefined
  ) {
    return undefined;
  }
  return {
    excludedProviders: excluded,
    ...(maxInputCostPer1k !== undefined ? { maxInputCostPer1k } : {}),
    ...(maxOutputCostPer1k !== undefined ? { maxOutputCostPer1k } : {}),
    ...(maxAverageCostPer1k !== undefined ? { maxAverageCostPer1k } : {}),
  };
}

/** Restrictions a request carries (alias constraints are already merged into `ailin_constraints`). */
export function restrictionsFromRequest(
  request: Pick<ChatRequest, 'ailin_constraints'> | undefined
): ModelRequestRestrictions | undefined {
  return normalize(request?.ailin_constraints);
}

/** Restrictions the engine copied onto the built orchestration context. */
export function restrictionsFromContext(
  context: Partial<
    Pick<
      OrchestrationContext,
      'excludedProviders' | 'maxInputCostPer1k' | 'maxOutputCostPer1k' | 'maxAverageCostPer1k'
    >
  > | undefined
): ModelRequestRestrictions | undefined {
  return normalize(context);
}

/** The stricter of two restrictions: excluded providers unite, every ceiling takes the minimum. */
export function mergeRestrictions(
  a: ModelRequestRestrictions | undefined,
  b: ModelRequestRestrictions | undefined
): ModelRequestRestrictions | undefined {
  if (!a) return b;
  if (!b) return a;
  const min = (x: number | undefined, y: number | undefined): number | undefined =>
    x === undefined ? y : y === undefined ? x : Math.min(x, y);
  return normalize({
    excludedProviders: [...a.excludedProviders, ...b.excludedProviders],
    maxInputCostPer1k: min(a.maxInputCostPer1k, b.maxInputCostPer1k),
    maxOutputCostPer1k: min(a.maxOutputCostPer1k, b.maxOutputCostPer1k),
    maxAverageCostPer1k: min(a.maxAverageCostPer1k, b.maxAverageCostPer1k),
  });
}

/** What the request running in this async context restricts, if anything. */
export function currentRequestRestrictions(): ModelRequestRestrictions | undefined {
  return getNestedExecutionState()?.restrictions;
}

function providerKeys(model: RestrictableModel): string[] {
  const keys: string[] = [];
  if (typeof model.provider === 'string') keys.push(model.provider.toLowerCase());
  if (typeof model.providerId === 'string') keys.push(model.providerId.toLowerCase());
  return keys;
}

export function isProviderExcluded(
  provider: string | undefined,
  restrictions: ModelRequestRestrictions | undefined = currentRequestRestrictions()
): boolean {
  if (!restrictions || !provider) return false;
  return restrictions.excludedProviders.includes(provider.toLowerCase());
}

/** True when the model breaks a restriction (excluded provider or price ceiling). */
export function violatesRequestRestrictions(
  model: RestrictableModel,
  restrictions: ModelRequestRestrictions | undefined = currentRequestRestrictions()
): boolean {
  if (!restrictions) return false;
  if (providerKeys(model).some((key) => restrictions.excludedProviders.includes(key))) return true;
  const input = model.inputCostPer1k;
  const output = model.outputCostPer1k;
  if (
    restrictions.maxInputCostPer1k !== undefined &&
    typeof input === 'number' &&
    input > restrictions.maxInputCostPer1k
  ) {
    return true;
  }
  if (
    restrictions.maxOutputCostPer1k !== undefined &&
    typeof output === 'number' &&
    output > restrictions.maxOutputCostPer1k
  ) {
    return true;
  }
  if (
    restrictions.maxAverageCostPer1k !== undefined &&
    typeof input === 'number' &&
    typeof output === 'number' &&
    (input + output) / 2 > restrictions.maxAverageCostPer1k
  ) {
    return true;
  }
  return false;
}

/**
 * The models a request may use. No restrictions in force returns the input
 * untouched; otherwise the result can be empty, and an empty result means
 * "nothing allowed", never "ignore the restrictions".
 */
export function applyRequestRestrictions<T extends RestrictableModel>(
  models: readonly T[],
  restrictions: ModelRequestRestrictions | undefined = currentRequestRestrictions()
): T[] {
  if (!restrictions) return [...models];
  return models.filter((model) => !violatesRequestRestrictions(model, restrictions));
}

/**
 * Catalog entries a retry of the same model may move to after `failedProvider`
 * failed: every other provider that the request's restrictions still allow.
 */
export function alternativeProviderEntries<T extends RestrictableModel>(
  entries: readonly T[],
  failedProvider: string,
  restrictions: ModelRequestRestrictions | undefined = currentRequestRestrictions()
): T[] {
  const failed = failedProvider.toLowerCase();
  return entries.filter(
    (entry) =>
      String(entry.provider ?? '').toLowerCase() !== failed &&
      !violatesRequestRestrictions(entry, restrictions)
  );
}

