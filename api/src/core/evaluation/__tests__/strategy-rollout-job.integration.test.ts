// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integration (real Postgres) — the strategy rollout job (R2-09) end to end:
 * logged bandit decisions with propensities and admitted rewards start a
 * canary at 1%; a canary that beats its control advances; one that loses is
 * rolled back with a rollback_events row, and its niche is not re-entered
 * during the cooldown.
 *
 * Niches are canonical (the bandit's key): `analysis|complex` and
 * `creative|complex`. Every row this file writes carries a request id with a
 * unique prefix or is tracked by id, and is deleted in afterAll.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/database/client';
import { runStrategyRolloutPass } from '../strategy-rollout-job';
import { activeRolloutFor, rolloutNicheKey } from '@/core/learning/strategy-rollouts';

const PREFIX = `rollout-${randomUUID().slice(0, 8)}`;
const WINNER = { task: 'analysis', complexity: 'complex' };
const LOSER = { task: 'creative', complexity: 'complex' };
let orgId = '';
const rolloutIds: string[] = [];

interface Pick {
  action: string;
  p: number;
  reward: number;
  bucket?: string;
}

async function insertLogged(niche: { task: string; complexity: string }, n: number, pick: (i: number) => Pick, rolloutId?: string) {
  for (let i = 0; i < n; i += 1) {
    const { action, p, reward, bucket } = pick(i);
    const id = `${PREFIX}-${randomUUID()}`;
    await prisma.$executeRaw`
      INSERT INTO decision_audit (request_id, organization_id, task_type, complexity, strategy_scores, selected_strategy,
        selection_reason, models_considered, models_selected, logging_policy, propensity, candidate_propensities,
        rollout_id, rollout_bucket)
      VALUES (${id}, ${orgId}::uuid, ${niche.task}, ${niche.complexity}, '{}'::jsonb, ${action}, 'bandit',
        ARRAY[]::text[], ARRAY[]::text[], 'thompson-mc', ${p},
        ${JSON.stringify({ single: 0.6, debate: 0.2, consensus: 0.2 })}::jsonb,
        ${rolloutId ?? null}::uuid, ${bucket ?? null})`;
    await prisma.$executeRaw`
      INSERT INTO execution_outcomes (decision_trace_id, strategy, started_at, finished_at, latency_ms, cost_usd, total_tokens,
        success, retries, fallback_used, escalation_used, feedback_iterations, models_used, observed_metrics)
      VALUES (${id}, ${action}, NOW(), NOW(), 100, 0, 10, true, 0, false, false, 1, ARRAY[]::text[],
        ${JSON.stringify({ learning: { reward } })}::jsonb)`;
  }
}

const logging = (i: number): Pick => {
  const k = i % 10;
  const noise = ((i % 7) - 3) * 0.01;
  if (k < 6) return { action: 'single', p: 0.6, reward: 0.6 + noise };
  if (k < 8) return { action: 'debate', p: 0.2, reward: 0.8 + noise };
  return { action: 'consensus', p: 0.2, reward: 0.5 + noise };
};

async function rolloutIn(niche: { task: string; complexity: string }, status?: string) {
  const rows = await prisma.$queryRaw<Array<{ id: string; challenger: string; stage: string; status: string; fraction: number }>>`
    SELECT id::text AS id, challenger, stage, status, fraction FROM strategy_rollouts
    WHERE task_type = ${niche.task} AND complexity = ${niche.complexity} AND (${status ?? null}::text IS NULL OR status = ${status ?? null})
    ORDER BY created_at DESC`;
  for (const r of rows) if (!rolloutIds.includes(r.id)) rolloutIds.push(r.id);
  return rows[0];
}

beforeAll(async () => {
  process.env.STRATEGY_ROLLOUT_ENABLED = 'true';
  const org = await prisma.organization.create({
    data: { name: PREFIX, slug: PREFIX, tier: 'free', status: 'active' },
  });
  orgId = org.id;
  await insertLogged(WINNER, 400, logging);
});

afterAll(async () => {
  delete process.env.STRATEGY_ROLLOUT_ENABLED;
  await prisma.$executeRaw`DELETE FROM execution_outcomes WHERE decision_trace_id LIKE ${`${PREFIX}-%`}`;
  await prisma.$executeRaw`DELETE FROM decision_audit WHERE request_id LIKE ${`${PREFIX}-%`}`;
  await rolloutIn(WINNER);
  await rolloutIn(LOSER);
  if (rolloutIds.length > 0) {
    await prisma.$executeRaw`DELETE FROM strategy_rollouts WHERE id = ANY(${rolloutIds}::uuid[])`;
  }
  await prisma.$executeRaw`DELETE FROM rollback_events WHERE scope_type = 'strategy_rollout' AND scope_key = ${`${LOSER.task}|${LOSER.complexity}|consensus`}`;
  await prisma.organization.deleteMany({ where: { id: orgId } });
});

describe('strategy rollout job (real database)', () => {
  it('starts a 1% canary for the strategy whose off-policy improvement is above zero', async () => {
    const result = await runStrategyRolloutPass();
    expect(result.ran).toBe(true);
    expect(result.started).toContainEqual({ taskType: WINNER.task, complexity: WINNER.complexity, challenger: 'debate' });
    const rollout = await rolloutIn(WINNER, 'active');
    expect(rollout).toMatchObject({ challenger: 'debate', stage: 'canary_1', status: 'active' });
    expect(Number(rollout.fraction)).toBe(0.01);
    // The selection path sees it after the pass refreshed the active set.
    expect(activeRolloutFor(rolloutNicheKey(WINNER.task, WINNER.complexity))?.challenger).toBe('debate');
  });

  it('a canary better than its control advances to 10%', async () => {
    const rollout = await rolloutIn(WINNER, 'active');
    await prisma.$executeRaw`UPDATE strategy_rollouts SET stage_started_at = NOW() - INTERVAL '1 minute' WHERE id = ${rollout.id}::uuid`;
    await insertLogged(
      WINNER,
      120,
      (i) => {
        const canary = i % 2 === 0;
        return { action: canary ? 'debate' : 'single', p: 0.5, reward: (canary ? 0.8 : 0.6) + ((i % 5) - 2) * 0.01, bucket: canary ? 'canary' : 'control' };
      },
      rollout.id
    );
    const result = await runStrategyRolloutPass();
    expect(result.decided).toContainEqual(expect.objectContaining({ id: rollout.id, action: 'advance' }));
    expect(await rolloutIn(WINNER, 'active')).toMatchObject({ stage: 'canary_10' });
  });

  it('a canary worse than its control is rolled back, audited, and its niche cools down', async () => {
    const inserted = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO strategy_rollouts (task_type, complexity, challenger, stage, fraction, stage_started_at)
      VALUES (${LOSER.task}, ${LOSER.complexity}, 'consensus', 'canary_1', 0.01, NOW() - INTERVAL '1 minute')
      RETURNING id::text AS id`;
    const id = inserted[0].id;
    rolloutIds.push(id);
    await insertLogged(
      LOSER,
      400,
      (i) => {
        const canary = i % 2 === 0;
        return { action: canary ? 'consensus' : 'single', p: 0.5, reward: (canary ? 0.4 : 0.7) + ((i % 5) - 2) * 0.01, bucket: canary ? 'canary' : 'control' };
      },
      id
    );
    const result = await runStrategyRolloutPass();
    expect(result.decided).toContainEqual(expect.objectContaining({ id, action: 'rollback' }));
    expect(await rolloutIn(LOSER)).toMatchObject({ id, status: 'rolled_back' });
    const events = await prisma.$queryRaw<Array<{ scope_type: string }>>`
      SELECT scope_type FROM rollback_events WHERE scope_type = 'strategy_rollout' AND scope_key = ${`${LOSER.task}|${LOSER.complexity}|consensus`}`;
    expect(events.length).toBeGreaterThanOrEqual(1);
    // The log of this niche would support a new candidate (single beats the
    // mixture), but the niche is cooling down: nothing restarts.
    expect(result.started.find((s) => s.taskType === LOSER.task)).toBeUndefined();
    expect(activeRolloutFor(rolloutNicheKey(LOSER.task, LOSER.complexity))).toBeUndefined();
  });
});
