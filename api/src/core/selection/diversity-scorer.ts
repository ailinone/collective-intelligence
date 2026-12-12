// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * diversity-scorer.ts — Multi-axis diversity selection (audit A08b §5, remediation I3)
 *
 * ONE pure implementation replacing the 6 copy-pasted provider-only
 * round-robin selectors in the collective strategies
 * (diversity-ensemble / blind-debate / consensus / sensitivity-consensus /
 * research-synthesize / massive-parallel).
 *
 * Axes are derived from metadata — ZERO hardcoded model or provider names:
 *
 *   provider           ← m.provider (today's only axis; always available)
 *   model_family       ← classifyModelById's resolution chain, mirrored
 *                        synchronously: metadata.originalProvider
 *                        → PROVIDER_CATALOG[providerId].providerFamily
 *                        → providerId (fallback).
 *                        `classifyModelById` itself is DB-backed (async, 5-min
 *                        cache) and cannot run inside the sync selection hot
 *                        path; the in-memory `Model` already carries the same
 *                        `metadata` the DB row would provide. Callers holding
 *                        a precomputed classification (from
 *                        `classifyModelsByIds`) can inject it via
 *                        `opts.classifiedOf`.
 *   capability_profile ← structural tier from `inferCapabilityTier`
 *                        (contextWindow + capabilities + cost + providerId —
 *                        model-classification.ts, no name patterns).
 *   behavioral         ← reserved. No data source at the required volume yet
 *                        (A08b §4.3: ~283 trainable rows vs ~25k needed);
 *                        stays unavailable and its weight is renormalized
 *                        away. Phase 2.
 *
 * Selection semantics (per A08b §5.4):
 *   - greedy marginal diversity: each step picks the candidate maximizing
 *     α·normalizedQuality + (1−α)·Σ_axis w_axis·newGroupBonus(axis)
 *     where newGroupBonus = 1/(1+representatives of the candidate's group
 *     already selected) — a soft round-robin per axis.
 *   - unavailable axes (fewer than 2 distinct groups, or a partition that
 *     carries no information beyond the provider axis) are dropped and the
 *     remaining weights are RENORMALIZED to 1.
 *   - cold-start (no family metadata, homogeneous tiers) degrades exactly to
 *     provider + quality — the behavior the 6 copied selectors had.
 *   - deterministic for a given pool: candidates are iterated in a stable
 *     (quality desc, pool order) sort — the SAME pool always yields the SAME
 *     selection, and full quality ties resolve in pool insertion order,
 *     matching the legacy round-robin queues the copied selectors built
 *     (their queues kept insertion order on quality ties).
 */

import type { Model } from '@/types';
import {
  inferCapabilityTier,
  resolveProviderFamily,
} from '../experiment/policy/model-classification';

// ─── Axis model ───────────────────────────────────────────────────────────

export type DiversityAxisId = 'provider' | 'model_family' | 'capability_profile' | 'behavioral';

export type DiversityAxisWeights = Partial<Record<DiversityAxisId, number>>;

/** Mirrors `AliasProfile.diversity_mode` (ailin-alias-resolver.ts). */
export type DiversityMode = 'max-provider' | 'max-architecture' | 'any';

export interface ClassifiedModelKey {
  readonly modelFamily: string;
  readonly capabilityTier: string;
}

export interface DiversitySelectionOptions {
  /** Max models to return (k). Fewer are returned when the pool is smaller. */
  readonly count: number;
  /** Axis weight overrides (e.g. from a diversity_mode). Renormalized in runtime. */
  readonly axes?: DiversityAxisWeights;
  /** Quality extractor. Default: `m.performance?.quality ?? 0.5`. */
  readonly qualityOf?: (m: Model) => number;
  /**
   * Optional precomputed classification (from `classifyModelsByIds`).
   * When it returns a value for a model, its `modelFamily`/`capabilityTier`
   * take precedence over the synchronous metadata/catalog resolution.
   */
  readonly classifiedOf?: (m: Model) => ClassifiedModelKey | undefined;
  /** α — quality share of the score. Default 0.35 (diversity-first). */
  readonly qualityWeight?: number;
}

export interface DiversityStepTrace {
  readonly step: number;
  readonly modelId: string;
  readonly score: number;
  readonly qualityTerm: number;
  readonly diversityTerm: number;
  /** Axes where this model opened a NEW group among the already-selected. */
  readonly newGroups: ReadonlyArray<{ axis: DiversityAxisId; group: string }>;
  /** Axes where this model repeated an existing group (with repeat count). */
  readonly repeatedGroups: ReadonlyArray<{ axis: DiversityAxisId; group: string; repeat: number }>;
  /** Human-readable why-this-model-entered line (audit). */
  readonly reason: string;
}

export interface DiversityAxisDrop {
  readonly axis: DiversityAxisId;
  readonly reason: string;
}

export interface DiversitySelectionResult {
  /** Ordered by selection preference (best-diversity picks first). */
  readonly selected: readonly Model[];
  readonly scoreTrace: readonly DiversityStepTrace[];
  /** Distinct group count per ACTIVE axis among the selected models. */
  readonly axisCoverage: Readonly<Partial<Record<DiversityAxisId, number>>>;
  readonly activeAxes: readonly DiversityAxisId[];
  readonly droppedAxes: readonly DiversityAxisDrop[];
  /** Weights after availability filtering + renormalization (sum = 1). */
  readonly normalizedWeights: Readonly<DiversityAxisWeights>;
}

// ─── Defaults & diversity_mode mapping ────────────────────────────────────

export const DEFAULT_AXIS_WEIGHTS: Readonly<DiversityAxisWeights> = Object.freeze({
  provider: 0.5,
  model_family: 0.3,
  capability_profile: 0.2,
  behavioral: 0,
});

/**
 * diversity_mode → axis weights (makes the alias config LIVE end-to-end):
 *   max-provider     — provider axis dominant (the legacy intent)
 *   max-architecture — family/capability axes dominant (the closest data-
 *                      driven proxy for "architecture" available today;
 *                      true architecture data is not persisted — A08b §2.7)
 *   any              — engine default
 */
export const DIVERSITY_MODE_AXIS_WEIGHTS: Readonly<Record<DiversityMode, DiversityAxisWeights>> =
  Object.freeze({
    'max-provider': Object.freeze({ provider: 0.7, model_family: 0.15, capability_profile: 0.15 }),
    'max-architecture': Object.freeze({
      provider: 0.15,
      model_family: 0.5,
      capability_profile: 0.35,
    }),
    any: DEFAULT_AXIS_WEIGHTS,
  });

/** ChatRequest.metadata key carrying the propagated diversity preferences. */
export const DIVERSITY_REQUEST_METADATA_KEY = 'ailin_diversity';

export interface DiversityRequestPrefs {
  readonly mode: DiversityMode;
  readonly axis_weights: DiversityAxisWeights;
}

/** Reads the diversity_mode propagated by `applyAliasToRequest`. */
export function resolveDiversityAxisWeightsFromRequest(request: {
  metadata?: Record<string, unknown> | null;
}): DiversityAxisWeights | undefined {
  const raw = request.metadata?.[DIVERSITY_REQUEST_METADATA_KEY];
  if (!raw || typeof raw !== 'object') return undefined;
  const mode = (raw as { mode?: unknown }).mode;
  if (mode === 'max-provider' || mode === 'max-architecture' || mode === 'any') {
    return DIVERSITY_MODE_AXIS_WEIGHTS[mode];
  }
  return undefined;
}

// ─── Group key resolvers (data-driven, shared) ─────────────────────────────

/**
 * Opaque family key for a model. Mirrors `classifyModelById`'s family chain
 * (model-classification.ts L206–218) without the DB hop:
 * metadata.originalProvider → catalog providerFamily → providerId.
 */
export function resolveModelFamilyKey(model: Model): string {
  const meta = model.metadata;
  if (meta && typeof meta === 'object') {
    const original = (meta as Record<string, unknown>).originalProvider;
    if (typeof original === 'string' && original.trim().length > 0) {
      return original.trim().toLowerCase();
    }
  }
  const providerId = safeProviderId(model);
  return (resolveProviderFamily(providerId) ?? providerId).toLowerCase();
}

/** providerId with a provider-name fallback (fixtures may omit providerId). */
function safeProviderId(model: Model): string {
  if (typeof model.providerId === 'string' && model.providerId.length > 0) {
    return model.providerId;
  }
  return typeof model.provider === 'string' ? model.provider : '';
}

/** Structural capability tier key (contextWindow + caps + cost + providerId). */
export function resolveCapabilityTierKey(
  model: Model,
  classified?: ClassifiedModelKey
): string {
  if (classified?.capabilityTier) return classified.capabilityTier;
  return inferCapabilityTier(
    model.contextWindow,
    model.capabilities ?? [],
    model.inputCostPer1k,
    safeProviderId(model)
  );
}

/** Distinct-group counts per axis for an arbitrary model set (audit/output). */
export function axisCoverageOf(
  models: readonly Model[]
): Readonly<Partial<Record<DiversityAxisId, number>>> {
  return {
    provider: new Set(models.map((m) => m.provider || 'unknown')).size,
    model_family: new Set(models.map((m) => resolveModelFamilyKey(m))).size,
    capability_profile: new Set(models.map((m) => resolveCapabilityTierKey(m))).size,
  };
}

// ─── Selection ─────────────────────────────────────────────────────────────

const DEFAULT_QUALITY_WEIGHT = 0.35;

interface ResolvedAxis {
  readonly id: DiversityAxisId;
  weight: number;
  readonly groupOf: (m: Model) => string;
}

export function selectDiverseExecutors(
  candidates: readonly Model[],
  opts: DiversitySelectionOptions
): DiversitySelectionResult {
  const count = Math.max(0, Math.floor(opts.count));
  const qualityOf = opts.qualityOf ?? ((m: Model) => m.performance?.quality ?? 0.5);
  const alpha =
    opts.qualityWeight === undefined ? DEFAULT_QUALITY_WEIGHT : Math.max(0, Math.min(1, opts.qualityWeight));

  const pool = [...candidates];
  if (count === 0 || pool.length === 0) {
    return {
      selected: [],
      scoreTrace: [],
      axisCoverage: {},
      activeAxes: [],
      droppedAxes: [],
      normalizedWeights: {},
    };
  }

  const providerGroup = (m: Model) => m.provider || 'unknown';
  const familyGroup = (m: Model) =>
    opts.classifiedOf?.(m)?.modelFamily ?? resolveModelFamilyKey(m);
  const tierGroup = (m: Model) => resolveCapabilityTierKey(m, opts.classifiedOf?.(m));

  const providerKeys = pool.map(providerGroup);

  const dropped: DiversityAxisDrop[] = [{ axis: 'behavioral', reason: 'no-data-source-phase-2' }];
  const consider: Array<{ id: DiversityAxisId; groupOf: (m: Model) => string }> = [
    { id: 'provider', groupOf: providerGroup },
  ];
  const familyKeys = pool.map(familyGroup);
  if (distinctCount(familyKeys) >= 2 && !samePartition(familyKeys, providerKeys)) {
    consider.push({ id: 'model_family', groupOf: familyGroup });
  } else {
    dropped.push({
      axis: 'model_family',
      reason:
        distinctCount(familyKeys) < 2
          ? 'single-family-pool'
          : 'family-partition-identical-to-provider',
    });
  }
  const tierKeys = pool.map(tierGroup);
  if (distinctCount(tierKeys) >= 2 && !samePartition(tierKeys, providerKeys)) {
    consider.push({ id: 'capability_profile', groupOf: tierGroup });
  } else {
    dropped.push({
      axis: 'capability_profile',
      reason:
        distinctCount(tierKeys) < 2 ? 'single-tier-pool' : 'tier-partition-identical-to-provider',
    });
  }

  // Resolve + renormalize weights over the available axes only.
  const requested = { ...(opts.axes ?? DEFAULT_AXIS_WEIGHTS) };
  const axes: ResolvedAxis[] = consider.map((c) => ({
    id: c.id,
    groupOf: c.groupOf,
    weight: Math.max(0, requested[c.id] ?? DEFAULT_AXIS_WEIGHTS[c.id] ?? 0),
  }));
  const weightSum = axes.reduce((s, a) => s + a.weight, 0);
  if (weightSum <= 0) {
    // Degenerate override (all zeros) — degrade to provider-only.
    axes.forEach((a) => (a.weight = a.id === 'provider' ? 1 : 0));
  } else {
    axes.forEach((a) => (a.weight = a.weight / weightSum));
  }
  const normalizedWeights: DiversityAxisWeights = {};
  for (const a of axes) normalizedWeights[a.id] = a.weight;

  // Deterministic candidate order: quality desc; full ties keep the pool's
  // insertion order (stable sort) — legacy-compatible: the replaced
  // round-robins also broke quality ties by pool order.
  const ordered = pool.sort((a, b) => qualityOf(b) - qualityOf(a));

  // Quality min-max normalization (ties → constant 0.5 → diversity decides).
  const qualities = ordered.map(qualityOf);
  const qMin = Math.min(...qualities);
  const qMax = Math.max(...qualities);
  const qNorm = (m: Model) => (qMax > qMin ? (qualityOf(m) - qMin) / (qMax - qMin) : 0.5);

  const selected: Model[] = [];
  const scoreTrace: DiversityStepTrace[] = [];
  const repsPerAxis: Array<Map<string, number>> = axes.map(() => new Map<string, number>());

  while (selected.length < count && selected.length < ordered.length) {
    let best: { model: Model; score: number; qTerm: number; dTerm: number } | undefined;
    const chosen = new Set(selected.map((m) => m.id));

    for (const candidate of ordered) {
      if (chosen.has(candidate.id)) continue;
      let diversityTerm = 0;
      for (let ai = 0; ai < axes.length; ai++) {
        const axis = axes[ai];
        if (axis.weight <= 0) continue;
        const group = axis.groupOf(candidate);
        const reps = repsPerAxis[ai].get(group) ?? 0;
        diversityTerm += axis.weight * (1 / (1 + reps));
      }
      const qTerm = qNorm(candidate);
      const score = alpha * qTerm + (1 - alpha) * diversityTerm;
      // Strict > keeps the first candidate in (quality desc, stable pool
      // order) — the deterministic tie-break.
      if (!best || score > best.score) {
        best = { model: candidate, score, qTerm, dTerm: diversityTerm };
      }
    }
    if (!best) break;

    selected.push(best.model);

    const newGroups: Array<{ axis: DiversityAxisId; group: string }> = [];
    const repeatedGroups: Array<{ axis: DiversityAxisId; group: string; repeat: number }> = [];
    for (let ai = 0; ai < axes.length; ai++) {
      const axis = axes[ai];
      if (axis.weight <= 0) continue;
      const group = axis.groupOf(best.model);
      const reps = (repsPerAxis[ai].get(group) ?? 0) + 1;
      repsPerAxis[ai].set(group, reps);
      if (reps === 1) newGroups.push({ axis: axis.id, group });
      else repeatedGroups.push({ axis: axis.id, group, repeat: reps });
    }

    const parts: string[] = [];
    for (const g of newGroups) parts.push(`+${g.axis}=${g.group}`);
    for (const g of repeatedGroups) parts.push(`${g.axis}=${g.group}(repeat ${g.repeat})`);
    scoreTrace.push({
      step: selected.length,
      modelId: best.model.id,
      score: round4(best.score),
      qualityTerm: round4(alpha * best.qTerm),
      diversityTerm: round4((1 - alpha) * best.dTerm),
      newGroups,
      repeatedGroups,
      reason: `step ${selected.length}: picked ${best.model.id} (score ${round4(best.score)}) — ${parts.join(', ')}`,
    });
  }

  const axisCoverage: Partial<Record<DiversityAxisId, number>> = {};
  for (const axis of axes) {
    if (axis.weight <= 0) continue;
    axisCoverage[axis.id] = new Set(selected.map(axis.groupOf)).size;
  }

  return {
    selected,
    scoreTrace,
    axisCoverage,
    activeAxes: axes.filter((a) => a.weight > 0).map((a) => a.id),
    droppedAxes: dropped,
    normalizedWeights,
  };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function distinctCount(keys: readonly string[]): number {
  return new Set(keys).size;
}

/** True when both key arrays induce the SAME partition of the pool indexes. */
function samePartition(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const aToB = new Map<string, string>();
  const bToA = new Map<string, string>();
  for (let i = 0; i < a.length; i++) {
    const prevB = aToB.get(a[i]);
    if (prevB !== undefined && prevB !== b[i]) return false;
    const prevA = bToA.get(b[i]);
    if (prevA !== undefined && prevA !== a[i]) return false;
    aToB.set(a[i], b[i]);
    bToA.set(b[i], a[i]);
  }
  return true;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
