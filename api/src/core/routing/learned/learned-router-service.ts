// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The learned router in shadow (R2-07): loads the traces, answers
 * `POST /v1/ensemble/decide` and logs every decision with its propensity in
 * `decision_audit`, so the off-policy estimators (R2-09) can score it before
 * it ever routes a request.
 *
 *   LEARNED_ROUTER_MODE
 *     off    (default) the route answers 503 `learned_router_disabled`.
 *     shadow the route returns the recommendation (learned policy, no
 *            exploration) and the exploration draw (Thompson, with its
 *            propensity). Nothing is executed and no provider is called; no
 *            request is routed by it.
 *
 * There is no enforcing mode on purpose: promotion is a decision of the
 * off-policy gate and of an A/B, neither of which has run.
 *
 * LEARNED_ROUTER_TRACES_FILE is a JSON file of traces produced offline (from
 * `training_trace_v2`, consented organizations only); it is validated whole
 * and synthetic rows are dropped. No database is read on the request path.
 */

import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod/v3';
import { readMode, readText } from '@/config/env-registry';
import { writeDecisionAudit } from '@/core/orchestration/decision-audit';
import type { ExecutionStrategyName } from '@/types';
import { logger } from '@/utils/logger';
import { KnnRouter, type ArmEstimate, type RouterArm, type RouterTrace } from './knn-router';
import { FEATURE_DIMENSIONS, featuresOf } from './router-features';

const log = logger.child({ component: 'learned-router' });

export const ROUTER_VERSION = 'knn-thompson-v1';

const traceSchema = z
  .object({
    at: z.string().min(1),
    taskClass: z.string().min(1),
    complexity: z.enum(['low', 'medium', 'high']),
    lengthBucket: z.number().int().min(0).max(3),
    vector: z.array(z.number()).length(FEATURE_DIMENSIONS),
    model: z.string().min(1),
    strategy: z.string().min(1),
    success: z.number().min(0).max(1),
    costUsd: z.number().min(0),
    synthetic: z.boolean().default(false),
  })
  .strict();

const fileSchema = z.object({ version: z.string().min(1), traces: z.array(traceSchema) }).strict();

export function learnedRouterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readMode('LEARNED_ROUTER_MODE', env) === 'shadow';
}

let cached: { key: string; router: KnnRouter; arms: RouterArm[] } | undefined;

function armsSeenIn(traces: readonly RouterTrace[]): RouterArm[] {
  const byKey = new Map<string, { model: string; strategy: string; cost: number; n: number }>();
  for (const t of traces) {
    const key = `${t.model}|${t.strategy}`;
    const entry = byKey.get(key) ?? { model: t.model, strategy: t.strategy, cost: 0, n: 0 };
    entry.cost += t.costUsd;
    entry.n += 1;
    byKey.set(key, entry);
  }
  return [...byKey.values()].map((e) => ({ model: e.model, strategy: e.strategy, priorCostUsd: e.cost / e.n }));
}

/** The router built from the configured file, rebuilt when the file changes; empty without one. */
export function loadLearnedRouter(env: NodeJS.ProcessEnv = process.env): { router: KnnRouter; arms: RouterArm[] } {
  const path = readText('LEARNED_ROUTER_TRACES_FILE', env);
  const empty = { router: new KnnRouter([]), arms: [] };
  if (!path) return empty;
  try {
    const key = `${path}:${statSync(path).mtimeMs}`;
    if (cached?.key === key) return cached;
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) {
      log.error({ path, issues: parsed.error.issues.slice(0, 5) }, 'LEARNED_ROUTER_TRACES_FILE rejected: invalid shape');
      return empty;
    }
    const traces = parsed.data.traces.filter((t) => !t.synthetic);
    cached = { key, router: new KnnRouter(traces), arms: armsSeenIn(traces) };
    return cached;
  } catch (error) {
    log.error({ path, err: error instanceof Error ? error.message : String(error) }, 'LEARNED_ROUTER_TRACES_FILE unreadable');
    return empty;
  }
}

export function resetLearnedRouter(): void {
  cached = undefined;
}

interface ShadowDecision {
  recommendation: ArmEstimate;
  exploration: { arm: ArmEstimate; propensity: number };
  estimates: ArmEstimate[];
  traces: number;
}

export function decideInShadow(input: {
  requestId: string;
  organizationId: string;
  lastUserText: string;
  totalChars: number;
  arms: readonly RouterArm[];
  router: KnnRouter;
  rng?: () => number;
}): ShadowDecision {
  const features = featuresOf(input.lastUserText, input.totalChars);
  const recommendation = input.router.exploit(features, input.arms, input.rng);
  const decision = input.router.decide(features, input.arms, input.rng);
  writeDecisionAudit({
    requestId: input.requestId,
    organizationId: input.organizationId,
    taskType: features.taskClass,
    complexity: features.complexity,
    requestedStrategy: null,
    triageIntent: features.taskClass,
    triageComplexity: features.complexity,
    triageConfidence: null,
    triageRecommendedStrategy: null,
    strategyScores: Object.fromEntries(decision.estimates.map((e) => [e.key, e.pSuccess])),
    selectedStrategy: decision.chosen.strategy as ExecutionStrategyName,
    selectionReason: 'learned_router_shadow',
    modelsConsidered: decision.estimates.map((e) => e.model),
    modelsSelected: [decision.chosen.model],
    decisionSource: ROUTER_VERSION,
    decisionConfidence: decision.chosen.pSuccess,
    expectedQuality: recommendation.pSuccess,
    propensity: decision.propensity,
  });
  return {
    recommendation,
    exploration: { arm: decision.chosen, propensity: decision.propensity.propensity },
    estimates: decision.estimates,
    traces: input.router.size,
  };
}
