// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Strategy rollout job (R2-09): the only path by which a strategy is promoted
 * in a niche.
 *
 * One pass:
 *  1. decides every active rollout's stage from its canary-vs-control rewards
 *     (strategy-rollout-policy.ts) and writes the decision, with a
 *     `rollback_events` row on rollback;
 *  2. looks for new candidates: for each niche whose bandit decisions were
 *     logged with propensities, the off-policy estimate (SNIPS and DR) of
 *     "always choose A" against the logging policy, for each candidate A; a
 *     candidate whose improvement interval is above zero for both, and that
 *     is not worse than `single` when the log supports the comparison, starts
 *     at canary 1%;
 *  3. reloads the active set the selection path reads.
 *
 * The reward is the one the bandit learned from, recorded by the learning
 * tail in `execution_outcomes.observed_metrics.learning.reward`. Decisions
 * without an admitted reward are not evidence.
 *
 * Off by default (STRATEGY_ROLLOUT_ENABLED). Nothing here touches
 * `strategy_weights`.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import {
  refreshActiveRollouts,
  rolloutNicheKey,
  rolloutsEnabled,
  type RolloutStage,
} from '@/core/learning/strategy-rollouts';
import { normalizeComplexity } from '@/core/learning/strategy-bandit';
import { ROUTER_GATE, type RouterGate } from './component-gates';
import {
  estimateTargetPolicy,
  passesOffPolicyGate,
  type LoggedDecision,
  type OffPolicyEstimate,
} from './off-policy-estimators';
import { decideStage, firstStage, type StageDecision } from './strategy-rollout-policy';

const log = logger.child({ component: 'strategy-rollout-job' });

const LOOKBACK_DAYS = 14;
/** A niche whose rollout was rolled back waits this long before a new one may start. */
const ROLLBACK_COOLDOWN_DAYS = 7;
const MAX_NEW_ROLLOUTS_PER_PASS = 2;
const SINGLE_MODEL_BASELINE = 'single';

export interface RolloutRow {
  id: string;
  task_type: string;
  complexity: string;
  challenger: string;
  stage: RolloutStage;
  stage_started_at: Date;
}

export interface RolloutPassResult {
  ran: boolean;
  decided: Array<{ id: string; action: StageDecision['action']; reason: string }>;
  started: Array<{ taskType: string; complexity: string; challenger: string }>;
  rejected: Array<{ taskType: string; complexity: string; target: string; reasons: string[] }>;
}

interface LoggedRow {
  task_type: string;
  complexity: string;
  selected_strategy: string;
  propensity: number | string;
  candidate_propensities: Record<string, number> | null;
  reward: number | string | null;
}

/** Bandit decisions with propensities and an admitted reward, per niche. */
async function loadLoggedDecisions(since: Date): Promise<Map<string, { rows: LoggedRow[] }>> {
  const rows = await prisma.$queryRaw<LoggedRow[]>`
    SELECT da.task_type, da.complexity, da.selected_strategy, da.propensity, da.candidate_propensities,
           (eo.observed_metrics->'learning'->>'reward')::float AS reward
    FROM decision_audit da
    JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id
    WHERE da.created_at >= ${since}
      AND da.logging_policy LIKE 'thompson%'
      AND da.propensity > 0
      AND eo.observed_metrics->'learning'->>'reward' IS NOT NULL
  `;
  // Grouped by the niche the bandit itself uses (canonical task type and complexity).
  const byNiche = new Map<string, { rows: LoggedRow[] }>();
  for (const row of rows) {
    const niche = rolloutNicheKey(row.task_type, normalizeComplexity(row.complexity));
    const entry = byNiche.get(niche) ?? { rows: [] };
    entry.rows.push(row);
    byNiche.set(niche, entry);
  }
  return byNiche;
}

function toLogged(rows: readonly LoggedRow[]): LoggedDecision[] {
  return rows.map((r) => ({ action: r.selected_strategy, propensity: Number(r.propensity), reward: Number(r.reward) }));
}

/**
 * The best candidate of one niche that passes the gate, or the reasons none did.
 * Exported for tests.
 */
export function chooseChallenger(
  logged: readonly LoggedDecision[],
  candidates: readonly string[],
  gate: RouterGate = ROUTER_GATE
): { challenger?: string; estimate?: OffPolicyEstimate; rejected: Array<{ target: string; reasons: string[] }> } {
  const rejected: Array<{ target: string; reasons: string[] }> = [];
  const baseline = candidates.includes(SINGLE_MODEL_BASELINE)
    ? estimateTargetPolicy(logged, SINGLE_MODEL_BASELINE)
    : undefined;
  let best: { challenger: string; estimate: OffPolicyEstimate } | undefined;
  for (const target of candidates) {
    const estimate = estimateTargetPolicy(logged, target);
    const verdict = passesOffPolicyGate(estimate, gate.offPolicy);
    const reasons = [...verdict.reasons];
    if (baseline && target !== SINGLE_MODEL_BASELINE && estimate.dr.estimate < baseline.dr.estimate) {
      reasons.push('worse than the single-model baseline (DR)');
    }
    if (reasons.length > 0) {
      rejected.push({ target, reasons });
      continue;
    }
    if (!best || estimate.drImprovement.lower > best.estimate.drImprovement.lower) best = { challenger: target, estimate };
  }
  return { ...(best ?? {}), rejected };
}

/**
 * Rewards of the decisions the selection path assigned to this rollout in the
 * current stage, by bucket. A control decision whose sampled arm lacked
 * confidence falls back to the heuristic and carries no bucket, so the control
 * arm is the bandit-served part of the niche (said in the report).
 */
async function canaryEvidence(rollout: RolloutRow): Promise<{ canary: number[]; control: number[] }> {
  const rows = await prisma.$queryRaw<Array<{ bucket: string | null; reward: number | string }>>`
    SELECT da.rollout_bucket AS bucket, (eo.observed_metrics->'learning'->>'reward')::float AS reward
    FROM decision_audit da
    JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id
    WHERE da.rollout_id = ${rollout.id}::uuid
      AND da.created_at >= ${rollout.stage_started_at}
      AND eo.observed_metrics->'learning'->>'reward' IS NOT NULL
  `;
  const canary: number[] = [];
  const control: number[] = [];
  for (const r of rows) (r.bucket === 'canary' ? canary : control).push(Number(r.reward));
  return { canary, control };
}

async function applyDecision(rollout: RolloutRow, decision: StageDecision): Promise<void> {
  const entry = JSON.stringify([{ at: new Date().toISOString(), stage: rollout.stage, ...decision }]);
  if (decision.action === 'advance' && decision.nextStage) {
    await prisma.$executeRaw`
      UPDATE strategy_rollouts
      SET stage = ${decision.nextStage}, fraction = ${decision.nextFraction ?? 0},
          stage_started_at = NOW(), updated_at = NOW(), history = history || ${entry}::jsonb
      WHERE id = ${rollout.id}::uuid AND status = 'active'
    `;
    return;
  }
  if (decision.action === 'rollback') {
    await prisma.$executeRaw`
      UPDATE strategy_rollouts
      SET status = 'rolled_back', fraction = 0, updated_at = NOW(), history = history || ${entry}::jsonb
      WHERE id = ${rollout.id}::uuid AND status = 'active'
    `;
    await prisma.$executeRaw`
      INSERT INTO rollback_events (scope_type, scope_key, previous_policy, new_policy, reason, expected_recovery)
      VALUES (
        'strategy_rollout',
        ${`${rollout.task_type}|${rollout.complexity}|${rollout.challenger}`},
        ${JSON.stringify({ stage: rollout.stage, challenger: rollout.challenger })}::jsonb,
        ${JSON.stringify({ stage: 'rolled_back', fraction: 0, difference: decision.difference ?? null })}::jsonb,
        ${decision.reason},
        'the niche returns to the policy it had before the rollout'
      )
    `;
  }
}

/** Start a rollout at the first canary stage. Exported for the shadow-promotion entry path. */
export async function startRollout(args: {
  taskType: string;
  complexity: string;
  challenger: string;
  evidence: Record<string, unknown>;
  gate?: RouterGate;
}): Promise<boolean> {
  const { stage, fraction } = firstStage((args.gate ?? ROUTER_GATE).canary);
  const inserted = await prisma.$executeRaw`
    INSERT INTO strategy_rollouts (task_type, complexity, challenger, stage, fraction, entry_evidence)
    VALUES (${args.taskType}, ${args.complexity}, ${args.challenger}, ${stage}, ${fraction},
            ${JSON.stringify(args.evidence)}::jsonb)
    ON CONFLICT DO NOTHING
  `;
  return Number(inserted) > 0;
}

async function decideActive(result: RolloutPassResult, gate: RouterGate): Promise<Set<string>> {
  const active = await prisma.$queryRaw<RolloutRow[]>`
    SELECT id::text AS id, task_type, complexity, challenger, stage, stage_started_at
    FROM strategy_rollouts WHERE status = 'active'
  `;
  const busy = new Set<string>();
  for (const rollout of active) {
    const { canary, control } = await canaryEvidence(rollout);
    const decision = decideStage({
      stage: rollout.stage,
      stageStartedAt: new Date(rollout.stage_started_at),
      now: new Date(),
      canaryRewards: canary,
      controlRewards: control,
      gate: gate.canary,
    });
    if (decision.action !== 'hold') await applyDecision(rollout, decision);
    busy.add(rolloutNicheKey(rollout.task_type, normalizeComplexity(rollout.complexity)));
    result.decided.push({ id: rollout.id, action: decision.action, reason: decision.reason });
  }
  const cooling = await prisma.$queryRaw<Array<{ task_type: string; complexity: string }>>`
    SELECT DISTINCT task_type, complexity FROM strategy_rollouts
    WHERE status = 'rolled_back' AND updated_at >= NOW() - make_interval(days => ${ROLLBACK_COOLDOWN_DAYS})
  `;
  for (const r of cooling) busy.add(rolloutNicheKey(r.task_type, normalizeComplexity(r.complexity)));
  return busy;
}

async function startNew(result: RolloutPassResult, busy: Set<string>, gate: RouterGate): Promise<void> {
  const byNiche = await loadLoggedDecisions(new Date(Date.now() - LOOKBACK_DAYS * 86_400_000));
  for (const [niche, { rows }] of byNiche) {
    if (result.started.length >= MAX_NEW_ROLLOUTS_PER_PASS) break;
    if (busy.has(niche)) continue;
    const [taskType, complexity] = niche.split('|');
    const candidates = [...new Set(rows.flatMap((r) => Object.keys(r.candidate_propensities ?? {})))];
    const choice = chooseChallenger(toLogged(rows), candidates, gate);
    for (const r of choice.rejected) result.rejected.push({ taskType, complexity, ...r });
    if (!choice.challenger || !choice.estimate) continue;
    const started = await startRollout({
      taskType,
      complexity,
      challenger: choice.challenger,
      evidence: { kind: 'off_policy', estimate: choice.estimate },
      gate,
    });
    if (started) result.started.push({ taskType, complexity, challenger: choice.challenger });
  }
}

/** One rollout pass. `force` runs it with STRATEGY_ROLLOUT_ENABLED unset (admin trigger). */
export async function runStrategyRolloutPass(
  options: { force?: boolean; gate?: RouterGate } = {}
): Promise<RolloutPassResult> {
  const result: RolloutPassResult = { ran: false, decided: [], started: [], rejected: [] };
  if (!rolloutsEnabled() && options.force !== true) return result;
  result.ran = true;
  const gate = options.gate ?? ROUTER_GATE;
  const busy = await decideActive(result, gate);
  await startNew(result, busy, gate);
  await refreshActiveRollouts();
  log.info(
    { decided: result.decided.length, started: result.started.length, rejected: result.rejected.length },
    'Strategy rollout pass completed'
  );
  return result;
}
