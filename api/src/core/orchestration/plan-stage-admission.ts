// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * plan-stage-admission.ts — admission for the per-stage strategies of a
 * multi-stage triage plan.
 *
 * `stage.strategy` is free text produced by the triage LLM, and the stage loop
 * (orchestration-engine executeMultiStagePlan) used to resolve it straight
 * from the registry: explicit-only strategies, families behind a disabled
 * runtime gate and, for free-tier traffic, any collective could run there
 * while the same names were refused at top-level selection. Every stage now
 * goes through the same three checks as automatic selection; a refused stage
 * degrades (it does not fail the request), and the number of stages is capped.
 */

import { FREE_TIER_ALLOWED_STRATEGIES, FREE_TIER_FALLBACK_STRATEGY } from './triage-service';
import type { ExecutionStrategyName } from '@/types';

/** Upper bound on executed stages (the triage prompt asks for 2-5). */
export const MAX_TRIAGE_PLAN_STAGES = 5;

export interface PlanStageAdmissionDeps {
  isRegistered(name: string): boolean;
  /** Per-family runtime gate (env + org canary). */
  familyGateAllows(name: string): boolean;
  /** Automatic-selection policy (explicit-only, gated, budget pre-flight). */
  admissionAllows(name: string): boolean;
  /** `request.ailin_free_tier_scope`. */
  freeTierScope: boolean;
}

export type PlanStageRefusal = 'unregistered' | 'free_tier_cap' | 'family_gate' | 'admission_policy';

export interface PlanStageAdmission {
  strategy: ExecutionStrategyName;
  refusedBecause?: PlanStageRefusal;
}

const SAFE_STAGE_STRATEGY: ExecutionStrategyName = 'single';

export function admitPlanStageStrategy(
  requested: string,
  deps: PlanStageAdmissionDeps
): PlanStageAdmission {
  const name = (requested || '').trim().toLowerCase();
  if (!name || !deps.isRegistered(name)) {
    return { strategy: SAFE_STAGE_STRATEGY, refusedBecause: 'unregistered' };
  }
  if (name === SAFE_STAGE_STRATEGY) return { strategy: SAFE_STAGE_STRATEGY };
  if (deps.freeTierScope && !FREE_TIER_ALLOWED_STRATEGIES.has(name as ExecutionStrategyName)) {
    return { strategy: FREE_TIER_FALLBACK_STRATEGY, refusedBecause: 'free_tier_cap' };
  }
  if (!deps.familyGateAllows(name)) {
    return { strategy: SAFE_STAGE_STRATEGY, refusedBecause: 'family_gate' };
  }
  if (!deps.admissionAllows(name)) {
    return { strategy: SAFE_STAGE_STRATEGY, refusedBecause: 'admission_policy' };
  }
  return { strategy: name as ExecutionStrategyName };
}
