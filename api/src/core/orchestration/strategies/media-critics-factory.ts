// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * buildMediaCritics: turns resolved vision-capable judge model(s) into
 * 3 role-differentiated `MediaJudgeEvaluator` critics
 * (`spec_compliance` / `artifact_quality` / `tone`), ready to hand to
 * `MediaConsensusStrategy`'s `critics` constructor field. Section A of the
 * MediaPlanner completion design (2026-09-23) — this is the single piece
 * both production call sites (capabilities-routes.ts,
 * chat-request-processor.ts) import so the wiring logic exists in exactly
 * one place.
 *
 * Non-silent-degradation: when no vision-capable judge model resolves —
 * whether because resolution legitimately came back empty OR because the
 * resolve call itself threw (e.g. a transient catalog/DB error) — this
 * returns an EMPTY critics array (MediaConsensusStrategy's existing,
 * tested degrade path) plus a labeled `qualityJudgingUnavailableReason` —
 * callers thread that reason into the persisted plan audit trail (see
 * media-planner-strategy.ts's `qualityJudgingUnavailableReason` handling)
 * instead of letting the degrade happen invisibly. Neither production call
 * site wraps this factory in its own try/catch, so an uncaught exception
 * here would hard-fail an entire `media-plan/execute` or `generate_media`
 * request instead of gracefully proceeding without judging — the try/catch
 * below is what keeps that promise for the "resolution threw" case, the
 * same way `llm-judge-evaluator.ts` / `media-judge-evaluator.ts` degrade
 * instead of throwing on a failed provider call.
 *
 * Role diversity: the 3 critic roles get distinct judge models when the
 * catalog has them. `resolveMediaJudgeModelIds` is asked for up to
 * `MEDIA_CRITIC_ROLES.length` distinct eligible models (dynamically, off the
 * live catalog, nothing hardcoded) and they are round-robined across the
 * roles, so the "3 independent voices" do not share one model's bias. With a
 * single eligible model every role reuses it, which is the behavior before
 * diversification and not a degrade.
 *
 * The production default path calls the plural `resolveMediaJudgeModelIds`;
 * the singular `resolveMediaJudgeModelId` injection point is kept for callers
 * and tests that override resolution with a single id, which all 3 roles then
 * reuse.
 */
import { config } from '@/config';
import { logger } from '@/utils/logger';
import type { ProviderRegistry } from '@/providers/provider-registry';
import { MediaJudgeEvaluator } from './evaluation/media-judge-evaluator';
import { ProviderMediaJudgeClient } from './evaluation/provider-media-judge-client';
import { MEDIA_CRITIC_ROLES } from './evaluation/media-judge-evaluator.types';
import {
  resolveMediaJudgeModelIds as defaultResolveMediaJudgeModelIds,
  type MediaJudgeModelResolutionDeps,
} from './evaluation/media-judge-model-resolution';
import type { MediaCriticConfig } from './media-consensus-strategy';

const log = logger.child({ component: 'media-critics-factory' });

export const QUALITY_JUDGING_UNAVAILABLE_REASON =
  'quality judging unavailable: no vision-capable judge model configured';

/**
 * Reason recorded as `qualityJudgingUnavailableReason` when
 * `config.mediaPlanner.judgeEnabled` is false. In that case the call sites
 * (`capabilities-routes.ts`, `orchestration-engine.ts`,
 * `chat-request-processor.ts`) never call `buildMediaCritics()`, so no critic
 * runs and the deterministic gate (dimensions, format, duration) is the only
 * check: a provider's "successful" blocked/refused placeholder can be picked
 * as `bestArtifact`. Setting this reason makes that visible in
 * `MediaConsensusResult`, the persisted turn log and the `quality_assessment`
 * observer event (see media-planner-strategy.ts) instead of leaving the field
 * `undefined`.
 *
 * Production runs with the flag on (`docker/docker-compose.production.yml`),
 * so this only fires for OSS/self-hosted configurations (the code default is
 * false) or if the flag is rolled back.
 */
export const QUALITY_JUDGING_DISABLED_REASON =
  'quality judging unavailable: judge disabled via config.mediaPlanner.judgeEnabled=false';

export interface MediaCriticsFactoryDeps extends MediaJudgeModelResolutionDeps {
  readonly providerRegistry: ProviderRegistry;
  /** Injectable for tests that want a SINGLE fixed judge id reused across
   *  all 3 roles (pre-existing override point, kept for backward
   *  compatibility). When both this and `resolveMediaJudgeModelIds` are
   *  omitted, the real plural resolver is used and roles are diversified. */
  readonly resolveMediaJudgeModelId?: (
    deps: MediaJudgeModelResolutionDeps
  ) => Promise<string | undefined>;
  /** Injectable for tests; defaults to the real
   *  `resolveMediaJudgeModelIds`. Takes precedence over
   *  `resolveMediaJudgeModelId` when both are supplied. */
  readonly resolveMediaJudgeModelIds?: (
    deps: MediaJudgeModelResolutionDeps,
    count: number
  ) => Promise<string[]>;
}

export interface MediaCriticsFactoryResult {
  readonly critics: readonly MediaCriticConfig[];
  readonly qualityJudgingUnavailableReason?: string;
  /** The SAME `spec_compliance`-role evaluator already present in `critics`
   *  above, surfaced here with its concrete `MediaJudgeEvaluator` type
   *  (which `MediaCriticConfig.evaluator: StrategyOutputEvaluator` widens
   *  away) so callers can pass it as `MediaPlannerStrategy`'s
   *  `imageEditJudge` (Section D) without a second judge-model resolution —
   *  `MediaJudgeEvaluator.evaluateImageEdit` already satisfies that shape.
   *  `undefined` under the exact same degrade conditions as `critics: []`. */
  readonly imageEditJudge?: MediaJudgeEvaluator;
}

export async function buildMediaCritics(
  deps: MediaCriticsFactoryDeps
): Promise<MediaCriticsFactoryResult> {
  const roleCount = MEDIA_CRITIC_ROLES.length;
  const resolutionDeps: MediaJudgeModelResolutionDeps = {
    resolver: deps.resolver,
    listCatalogModels: deps.listCatalogModels,
  };

  let judgeModelIds: string[];
  try {
    if (deps.resolveMediaJudgeModelIds) {
      judgeModelIds = await deps.resolveMediaJudgeModelIds(resolutionDeps, roleCount);
    } else if (deps.resolveMediaJudgeModelId) {
      // Backward-compatible single-id override: reuse that one id for
      // every role, exactly as this factory behaved before the
      // diversification fix.
      const id = await deps.resolveMediaJudgeModelId(resolutionDeps);
      judgeModelIds = id ? [id] : [];
    } else {
      judgeModelIds = await defaultResolveMediaJudgeModelIds(resolutionDeps, roleCount);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ error: message }, 'resolveMediaJudgeModelId(s) threw; degrading without critics');
    return {
      critics: [],
      qualityJudgingUnavailableReason: `${QUALITY_JUDGING_UNAVAILABLE_REASON} (resolution failed: ${message})`,
    };
  }

  if (judgeModelIds.length === 0) {
    return { critics: [], qualityJudgingUnavailableReason: QUALITY_JUDGING_UNAVAILABLE_REASON };
  }

  if (judgeModelIds.length < roleCount) {
    log.debug(
      { eligibleModels: judgeModelIds.length, roles: roleCount },
      'fewer eligible judge models than critic roles; some roles will share a model'
    );
  }

  const mediaClient = new ProviderMediaJudgeClient({ registry: deps.providerRegistry });
  const evaluatorsByRole = new Map<string, MediaJudgeEvaluator>(
    MEDIA_CRITIC_ROLES.map((role, index): [string, MediaJudgeEvaluator] => [
      role,
      new MediaJudgeEvaluator(
        {
          enabled: true,
          // Round-robin distinct models across roles to decorrelate the "3
          // independent voices" when the catalog currently has more than 1
          // eligible judge model; naturally collapses to reusing the single
          // eligible model when judgeModelIds.length === 1.
          judgeModelId: judgeModelIds[index % judgeModelIds.length],
          maxCostUsd: config.mediaPlanner.judgeMaxCostUsd,
          timeoutMs: config.mediaPlanner.judgeTimeoutMs,
          rubricVersion: config.mediaPlanner.judgeRubricVersion,
          criticRole: role,
        },
        mediaClient
      ),
    ])
  );
  const critics: MediaCriticConfig[] = MEDIA_CRITIC_ROLES.map((role) => ({
    role,
    evaluator: evaluatorsByRole.get(role)!,
  }));

  return { critics, imageEditJudge: evaluatorsByRole.get('spec_compliance') };
}
