// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * resolveMediaJudgeModelId(s): resolves real, vision-capable judge model(s)
 * against the live catalog, via `ModelRoleResolver`'s `role: 'judge'`
 * resolution with `requireVision: true` (Section A of the MediaPlanner
 * completion design, 2026-09-23).
 *
 * Deliberately does NOT reuse `ConsensusExecutionPlanner` /
 * `ConsensusPlanDryRunService`: that stack additionally requires a live
 * `ChatRequest` and participant/synthesizer resolution, neither of which a
 * judge-only lookup needs. Instead this reuses the SAME judge-pool builder
 * (`buildConsensusRoleSpecificCandidatePools`) already used in production by
 * `chat-request-processor.ts`'s `computeConsensusPlanAndFingerprint`, then
 * wraps each `Model` into the `ModelCandidate` shape the resolver expects.
 *
 * Health: each candidate is wrapped from the provider operability hub
 * (`getProviderOperabilityHub()`, the same singleton `dead-candidate-skip.ts`
 * and `consensus-judge-model-resolution.ts` consult), so a judge whose
 * provider is down, rate-limited or out of credits is not selected. "Assume
 * healthy" is only a fallback: per candidate when the hub call throws, and for
 * the whole pool when the health-aware resolve returns nothing although the
 * raw pool was non-empty (a possibly-unhealthy judge beats no judge, in line
 * with the degrade-instead-of-throw behavior of `buildMediaCritics`).
 *
 * Count: `resolveMediaJudgeModelIds` returns up to `count` distinct eligible
 * models, ranked best-first by `ModelRoleResolver.resolve()`
 * (`constraints.count`). `buildMediaCritics` uses it to give each critic role
 * its own model. Distinct models are enough, distinct providers are not
 * required, and a pool with a single eligible model yields an array of length
 * 1. Both arities resolve dynamically off the live catalog.
 *
 * NOTE on `requireJsonOutput`: this helper intentionally does NOT set
 * `constraints.requireJsonOutput`. `ModelRoleResolver.resolve()`'s legacy
 * (non-R4D) requireJsonOutput filter hard-rejects any candidate lacking
 * the narrow `json_mode` / `function_calling` / `tool_use` capability
 * tags (see `model-role-resolver.ts` stage 9) — a constraint orthogonal
 * to "can this model see the media it's judging". Catalog rows commonly
 * carry `vision` without also carrying those structured-output tags, so
 * combining both hard filters here would silently starve the judge pool
 * of otherwise-correct vision-capable candidates. JSON-output enforcement
 * for the judge's response format belongs to the prompting/parsing layer
 * (`MediaJudgeEvaluator`), not to model *selection*.
 */
import { getAllCatalogModels } from '@/services/model-catalog-service';
import { getProviderOperabilityHub } from '@/core/provider-operability-hub';
import { buildConsensusRoleSpecificCandidatePools } from '@/core/orchestration/model-selection/role-specific-candidate-pool-builder';
import {
  ModelRoleResolver,
  isLocalProvider,
} from '@/core/orchestration/model-selection/model-role-resolver';
import type { ModelCandidate } from '@/core/orchestration/model-selection/model-role-types';
import {
  applyRequestRestrictions,
  type ModelRequestRestrictions,
} from '@/core/orchestration/request-restrictions';
import type { Model } from '@/types';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'media-judge-model-resolution' });

const HEALTHY_OPERABILITY_STATES: ReadonlySet<string> = new Set([
  'healthy',
  'degraded',
  'recovering',
  'unknown',
]);

export interface MediaJudgeModelResolutionDeps {
  readonly resolver?: ModelRoleResolver;
  /** Defaults to the real `getAllCatalogModels()` singleton. Overridden
   *  in tests to avoid touching the DB/catalog cache. */
  readonly listCatalogModels?: () => Promise<readonly Model[]>;
  /** The request's restrictions; defaults to those of the request running in this async context. */
  readonly restrictions?: ModelRequestRestrictions;
}

function estimatedCostPerCallUsd(model: Model): number {
  return Math.max(0, model.inputCostPer1k ?? 0) + Math.max(0, model.outputCostPer1k ?? 0);
}

/** "Assume healthy" wrap, used only as the fallback when the hub-aware
 *  resolve below comes back empty despite a non-empty pool. */
function wrapAssumeHealthyCandidate(model: Model): ModelCandidate {
  return {
    model,
    providerId: model.provider,
    providerHealthy: true,
    hasCredits: true,
    rateLimited: false,
    isLocal: isLocalProvider(model.provider),
    estimatedCostPerCallUsd: estimatedCostPerCallUsd(model),
  };
}

/** Hub-aware wrap, mirroring `consensus-judge-model-resolution.ts`'s
 *  `wrapHubAwareCandidate`: the operability hub is the primary signal and
 *  "assume healthy" is only the fallback when the hub call throws. */
function wrapHubAwareCandidate(model: Model): ModelCandidate {
  let providerHealthy = true;
  let hasCredits = true;
  let rateLimited = false;
  try {
    const hub = getProviderOperabilityHub();
    const record = hub.getProviderState(model.provider);
    if (record) {
      providerHealthy = HEALTHY_OPERABILITY_STATES.has(record.operabilityState);
      hasCredits = record.balanceStatus !== 'no_credits';
      rateLimited = record.operabilityState === 'rate_limited';
    }
  } catch (err) {
    log.debug(
      { err: String(err), provider: model.provider },
      'media judge resolution: operability hub unreachable; assuming healthy'
    );
  }
  return {
    model,
    providerId: model.provider,
    providerHealthy,
    hasCredits,
    rateLimited,
    isLocal: isLocalProvider(model.provider),
    estimatedCostPerCallUsd: estimatedCostPerCallUsd(model),
  };
}

/**
 * Resolves up to `count` judge model ids from the live catalog, ranked
 * best-first by the judge-role policy, preferring candidates whose provider
 * the operability hub reports healthy. Returns an empty array when nothing
 * satisfies the resolver's filters (capability, context window and, when
 * `requireVision` is true, vision); never fabricates a fallback model id.
 *
 * Graceful fallback: if every candidate in a non-empty pool is filtered out
 * for health/credits/rate-limit reasons, this re-resolves once more over the
 * SAME pool with "assume healthy" wrapping rather than returning no judge at
 * all. A judge still resolves whenever the catalog has eligible candidates;
 * only the preference for a healthy provider is best-effort.
 */
export async function resolveMediaJudgeModelIds(
  deps: MediaJudgeModelResolutionDeps = {},
  count = 1,
  requireVision = true
): Promise<string[]> {
  if (!Number.isFinite(count) || count <= 0) return [];
  const resolver = deps.resolver ?? new ModelRoleResolver();
  const sourceCatalog = deps.listCatalogModels ?? getAllCatalogModels;
  const listCatalogModels = async (): Promise<readonly Model[]> =>
    applyRequestRestrictions(await sourceCatalog(), deps.restrictions);

  const pools = await buildConsensusRoleSpecificCandidatePools({
    catalog: { listCatalogModels },
  });
  const rawPool = pools.judgePool ?? [];

  const resolveOver = (candidatePool: readonly ModelCandidate[]) =>
    resolver.resolve({
      taskProfile: {},
      strategyName: 'media-consensus',
      role: 'judge',
      candidatePool,
      constraints: { requireVision, count: Math.floor(count) },
    });

  const healthAwarePool = rawPool.map(wrapHubAwareCandidate);
  let result = await resolveOver(healthAwarePool);

  if (result.selected.length === 0 && rawPool.length > 0) {
    log.debug(
      { poolSize: rawPool.length },
      'media judge resolution: no provider healthy among eligible candidates; falling back to assume-healthy'
    );
    const assumeHealthyPool = rawPool.map(wrapAssumeHealthyCandidate);
    result = await resolveOver(assumeHealthyPool);
  }

  return result.selected.map((c) => c.model.id);
}

/**
 * Resolves one judge model id: convenience wrapper over
 * `resolveMediaJudgeModelIds` for call sites that only need a single judge
 * (e.g. `resolveDocumentJudgeModelId` below).
 *
 * `requireVision` defaults to `true`, preserving this function's original
 * (Section A, media) behavior exactly. Section C's document critics judge
 * extracted PDF TEXT only (see document-judge-evaluator.types.ts's module
 * doc) and have no vision dispatch, so `resolveDocumentJudgeModelId` below
 * calls this same pool-building/resolving logic with `requireVision: false`
 * instead of duplicating it.
 */
export async function resolveMediaJudgeModelId(
  deps: MediaJudgeModelResolutionDeps = {},
  requireVision = true
): Promise<string | undefined> {
  const ids = await resolveMediaJudgeModelIds(deps, 1, requireVision);
  return ids[0];
}

/** Text-only judge model resolution for Section C's document critics —
 *  see `resolveMediaJudgeModelId`'s doc for why this delegates rather than
 *  duplicating the pool-building logic. */
export async function resolveDocumentJudgeModelId(
  deps: MediaJudgeModelResolutionDeps = {}
): Promise<string | undefined> {
  return resolveMediaJudgeModelId(deps, false);
}
