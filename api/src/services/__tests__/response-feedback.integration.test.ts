// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integration (real Postgres) — explicit feedback (R2-08) and the logged
 * propensities of decision_audit (R2-09).
 *
 * Proves against the real schema (migration 20261128100000):
 *  1. writeDecisionAudit stores the logging policy, the propensity of the
 *     choice and of every candidate, and the rollout bucket;
 *  2. a rating of the caller's own decision is recorded once and updates the
 *     bandit with the composite reward (positive control);
 *  3. another organization's decision id is "not found": no row, no learning
 *     (tenant isolation; mutating the organization filter of the lookup makes
 *     this case fail);
 *  4. a second rating of the same decision is refused.
 *
 * Every row carries a unique prefix and is removed in afterAll.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/database/client';
import { writeDecisionAudit } from '@/core/orchestration/decision-audit';
import { recordOutcome } from '@/core/evaluation/outcome-measurement';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import { feedbackLearningEnabled, recordResponseFeedback, type FeedbackOutcome } from '../response-feedback-service';

const suffix = randomUUID().slice(0, 8);
const PREFIX = `rfb-${suffix}`;
let orgA = '';
let orgB = '';

async function waitForAudit(requestId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 50; i += 1) {
    const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT logging_policy, propensity, candidate_propensities, rollout_id::text AS rollout_id, rollout_bucket
      FROM decision_audit WHERE request_id = ${requestId}`;
    if (rows.length > 0) return rows[0];
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`decision_audit row ${requestId} never appeared`);
}

beforeAll(async () => {
  const a = await prisma.organization.create({
    data: { name: `${PREFIX}-A`, slug: `${PREFIX}-a`, tier: 'free', status: 'active' },
  });
  const b = await prisma.organization.create({
    data: { name: `${PREFIX}-B`, slug: `${PREFIX}-b`, tier: 'free', status: 'active' },
  });
  orgA = a.id;
  orgB = b.id;
  writeDecisionAudit({
    requestId: `${PREFIX}-decision-1`,
    organizationId: orgA,
    taskType: 'analysis',
    complexity: 'moderate',
    requestedStrategy: null,
    triageIntent: null,
    triageComplexity: null,
    triageConfidence: null,
    triageRecommendedStrategy: null,
    strategyScores: {},
    selectedStrategy: 'debate',
    selectionReason: 'bandit',
    modelsConsidered: [],
    modelsSelected: [],
    propensity: {
      loggingPolicy: 'thompson-mc+canary',
      propensity: 0.28,
      candidates: { single: 0.72, debate: 0.28 },
      samples: 256,
      rollout: { rolloutId: randomUUID(), challenger: 'debate', fraction: 0.1, bucket: 'canary' },
    },
  });
  await recordOutcome({
    decisionTraceId: `${PREFIX}-decision-1`,
    strategy: 'debate',
    startedAt: new Date(),
    finishedAt: new Date(),
    latencyMs: 15_000,
    costUsd: 0.025,
    totalTokens: 100,
    success: true,
    retries: 0,
    fallbackUsed: false,
    escalationUsed: false,
    qualityScore: 0.8,
    feedbackIterations: 1,
    modelsUsed: ['m'],
    observedMetrics: {},
  });
  await waitForAudit(`${PREFIX}-decision-1`);
});

afterAll(async () => {
  await prisma.$executeRaw`DELETE FROM execution_outcomes WHERE decision_trace_id LIKE ${`${PREFIX}%`}`;
  await prisma.$executeRaw`DELETE FROM decision_audit WHERE request_id LIKE ${`${PREFIX}%`}`;
  await prisma.$executeRaw`DELETE FROM response_feedback WHERE decision_id LIKE ${`${PREFIX}%`}`;
  await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB].filter(Boolean) } } });
});

describe('decision_audit logged propensities (R2-09)', () => {
  it('stores the logging policy, the propensities and the rollout bucket', async () => {
    const row = await waitForAudit(`${PREFIX}-decision-1`);
    expect(row.logging_policy).toBe('thompson-mc+canary');
    expect(Number(row.propensity)).toBeCloseTo(0.28, 10);
    expect(row.candidate_propensities).toEqual({ single: 0.72, debate: 0.28 });
    expect(row.rollout_bucket).toBe('canary');
    expect(typeof row.rollout_id).toBe('string');
  });

  it('a deterministic source logs propensity 1 and no candidates', async () => {
    writeDecisionAudit({
      requestId: `${PREFIX}-decision-det`,
      organizationId: orgA,
      taskType: 'analysis',
      complexity: 'moderate',
      requestedStrategy: null,
      triageIntent: null,
      triageComplexity: null,
      triageConfidence: null,
      triageRecommendedStrategy: null,
      strategyScores: {},
      selectedStrategy: 'single',
      selectionReason: 'triage',
      modelsConsidered: [],
      modelsSelected: [],
    });
    const row = await waitForAudit(`${PREFIX}-decision-det`);
    expect(row).toMatchObject({ logging_policy: 'deterministic', candidate_propensities: null, rollout_bucket: null });
    expect(Number(row.propensity)).toBe(1);
  });
});

describe('POST /v1/feedback service (R2-08)', () => {
  it('another organization cannot rate (or teach the bandit through) this decision', async () => {
    const update = vi.spyOn(strategyBandit, 'update');
    const outcome = await recordResponseFeedback({
      organizationId: orgB,
      decisionId: `${PREFIX}-decision-1`,
      rating: 0,
    });
    expect(outcome).toEqual({ status: 'decision_not_found' });
    expect(update).not.toHaveBeenCalled();
    const rows = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT COUNT(*) AS n FROM response_feedback WHERE decision_id = ${`${PREFIX}-decision-1`}`;
    expect(Number(rows[0].n)).toBe(0);
    update.mockRestore();
  });

  it('the owner rates once; the rating becomes the composite reward of the served strategy', async () => {
    const update = vi.spyOn(strategyBandit, 'update');
    const outcome = await recordResponseFeedback({
      organizationId: orgA,
      decisionId: `${PREFIX}-decision-1`,
      rating: 1,
      comment: 'right answer',
    });
    expect(outcome).toMatchObject({ status: 'recorded', learningApplied: true });
    expect(update).toHaveBeenCalledTimes(1);
    const call = update.mock.calls[0][0];
    expect(call).toMatchObject({ taskType: 'analysis', complexity: 'moderate', strategy: 'debate', organizationId: orgA });
    // 1 - 0.15 * (0.025 / 0.05) - 0.05 * (15000 / 30000) = 0.9
    expect(call.qualityScore).toBeCloseTo(0.9, 6);
    const rows = await prisma.$queryRaw<Array<{ rating: number; learning: Record<string, unknown> }>>`
      SELECT rating, learning FROM response_feedback WHERE organization_id = ${orgA}::uuid AND decision_id = ${`${PREFIX}-decision-1`}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].learning).toMatchObject({ source: 'human', applied: true });
    update.mockRestore();
  });

  it('RESPONSE_FEEDBACK_LEARNING=off stores the rating and learns nothing', async () => {
    expect(feedbackLearningEnabled({})).toBe(true);
    expect(feedbackLearningEnabled({ RESPONSE_FEEDBACK_LEARNING: 'off' })).toBe(false);
    writeDecisionAudit({
      requestId: `${PREFIX}-decision-off`,
      organizationId: orgA,
      taskType: 'analysis',
      complexity: 'moderate',
      requestedStrategy: null,
      triageIntent: null,
      triageComplexity: null,
      triageConfidence: null,
      triageRecommendedStrategy: null,
      strategyScores: {},
      selectedStrategy: 'single',
      selectionReason: 'heuristic',
      modelsConsidered: [],
      modelsSelected: [],
    });
    await waitForAudit(`${PREFIX}-decision-off`);
    process.env.RESPONSE_FEEDBACK_LEARNING = 'off';
    const update = vi.spyOn(strategyBandit, 'update');
    try {
      const outcome: FeedbackOutcome = await recordResponseFeedback({
        organizationId: orgA,
        decisionId: `${PREFIX}-decision-off`,
        rating: 0.5,
      });
      expect(outcome).toMatchObject({ status: 'recorded', learningApplied: false });
      expect(update).not.toHaveBeenCalled();
    } finally {
      delete process.env.RESPONSE_FEEDBACK_LEARNING;
      update.mockRestore();
    }
  });

  it('a second rating of the same decision is refused and learns nothing', async () => {
    const update = vi.spyOn(strategyBandit, 'update');
    const outcome = await recordResponseFeedback({ organizationId: orgA, decisionId: `${PREFIX}-decision-1`, rating: 0 });
    expect(outcome).toEqual({ status: 'already_recorded' });
    expect(update).not.toHaveBeenCalled();
    update.mockRestore();
  });
});
