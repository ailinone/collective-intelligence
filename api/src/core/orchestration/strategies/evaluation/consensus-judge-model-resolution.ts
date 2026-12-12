// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * resolveConsensusJudgeModelIds — dynamic, catalog-wide judge selection for
 * the consensus strategy-output evaluator (finding CI-CHAT-0002 redesign,
 * owner directive 2026-10-21: the judge must be selected dynamically and
 * semantically — capabilities, health, credits, cost — over the full model
 * catalog, never hardcoded to a single model or provider).
 *
 * Same selection process the strategies themselves use:
 * `buildConsensusRoleSpecificCandidatePools` (the exact pool builder
 * production `chat-request-processor.ts` uses for consensus planning) +
 * `ModelRoleResolver.resolve({ role: 'judge' })`, whose judge-role policy
 * ranks candidates by structured-output capability, cost, reliability and
 * independence over the whole catalog.
 *
 * Unlike `media-judge-model-resolution.ts` (which deliberately assumes all
 * candidates healthy to avoid the operability-hub dependency), this helper
 * is production wiring: it mirrors `consensus-plan-dry-run-service.ts`'s
 * `wrapAsCandidate` — hub state is the PRIMARY signal, "assume healthy" is
 * only the fallback when the hub itself is unreachable. Since
 * `providerHealthy` / `hasCredits` / `rateLimited` are hard filters inside
 * the resolver, a provider that is down / out of credits / rate-limited
 * never yields a judge here.
 *
 * NOTE on `requireJsonOutput`: intentionally NOT set, same rationale as the
 * media resolution — the legacy hard filter would starve the pool of
 * candidates lacking the narrow `json_mode`/`function_calling` tags.
 * JSON compliance belongs to the judge's prompting/parsing layer
 * (`ProviderLLMJudgeClient`), not to model selection.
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

const HEALTHY_OPERABILITY_STATES: ReadonlySet<string> = new Set([
  'healthy',
  'degraded',
  'recovering',
  'unknown',
]);

export interface ConsensusJudgeModelResolutionDeps {
  readonly resolver?: ModelRoleResolver;
  /** Defaults to the real `getAllCatalogModels()` singleton. Overridden in
   *  tests to avoid touching the DB/catalog cache. */
  readonly listCatalogModels?: () => Promise<readonly Model[]>;
  /**
   * The request's restrictions. Defaults to those of the request running in
   * this async context: the judge reads the prompt and the answer, so it may
   * not live on a provider the request excluded or above its price ceilings.
   */
  readonly restrictions?: ModelRequestRestrictions;
}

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
    logger.debug(
      { err: String(err), provider: model.provider },
      'consensus judge resolution: operability hub unreachable; assuming healthy'
    );
  }
  return {
    model,
    providerId: model.provider,
    providerHealthy,
    hasCredits,
    rateLimited,
    isLocal: isLocalProvider(model.provider),
    estimatedCostPerCallUsd:
      Math.max(0, model.inputCostPer1k ?? 0) + Math.max(0, model.outputCostPer1k ?? 0),
  };
}

/**
 * Resolves up to `count` (default 1) judge model ids from the live catalog,
 * ranked best-first by the judge-role policy. Text-only (`requireVision:
 * false`) — the strategy-output judge reads serialized text. Returns an
 * empty array when nothing satisfies the resolver's filters; never
 * fabricates a fallback model id.
 */
export async function resolveConsensusJudgeModelIds(
  deps: ConsensusJudgeModelResolutionDeps = {},
  count = 1
): Promise<string[]> {
  if (!Number.isFinite(count) || count <= 0) return [];
  const resolver = deps.resolver ?? new ModelRoleResolver();
  const sourceCatalog = deps.listCatalogModels ?? getAllCatalogModels;
  const listCatalogModels = async (): Promise<readonly Model[]> =>
    applyRequestRestrictions(await sourceCatalog(), deps.restrictions);

  const pools = await buildConsensusRoleSpecificCandidatePools({
    catalog: { listCatalogModels },
  });
  const candidatePool = (pools.judgePool ?? []).map(wrapHubAwareCandidate);

  const result = await resolver.resolve({
    taskProfile: {},
    strategyName: 'consensus',
    role: 'judge',
    candidatePool,
    constraints: { requireVision: false, count: Math.floor(count) },
  });

  return result.selected.map((c) => c.model.id);
}

/** Single-judge convenience wrapper over `resolveConsensusJudgeModelIds`. */
export async function resolveConsensusJudgeModelId(
  deps: ConsensusJudgeModelResolutionDeps = {}
): Promise<string | undefined> {
  const ids = await resolveConsensusJudgeModelIds(deps, 1);
  return ids[0];
}
