// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Learning under surveillance (R4-11): scheduled checks that the learned selection, the input it
 * learns from, the judge that scores it and the access model around it have not moved silently.
 *
 *   learning-distribution-shift (hourly, LEARNING_SURVEILLANCE_ENABLED, default on)
 *     PSI of the strategy chosen per task type and of the task-type mix, last 24 h against the
 *     7 days before; KS of decision and triage confidence. Read-only aggregates on decision_audit.
 *   judge-anchor-check (every 6 h, JUDGE_ANCHOR_CHECK_ENABLED, default off: 24 paid judge calls
 *     per run) scores the anchor set (judge-anchor-monitor.ts) with JUDGE_ANCHOR_MODEL_ID and
 *     compares it with the pinned run; a swapped judge is reported at the next run, within 6 h.
 *   rbac-audit (every 6 h, RBAC_AUDIT_ENABLED, default on) see services/rbac-audit.ts.
 *
 * Alerts are metrics (`ci_learning_surveillance_alerts_total`, `ci_rbac_audit_findings_total`)
 * read by monitoring/learning-surveillance-alerts.yml. The per-tenant influence ceiling on what is
 * learned is the bandit admission of R1-26 (learning-admission.ts), not a job.
 */

import promClient from 'prom-client';
import { logger } from '@/utils/logger';
import {
  countBy,
  kolmogorovSmirnov,
  populationStabilityIndex,
  psiLevel,
  PSI_SIGNIFICANT,
} from '@/core/evaluation/distribution-shift';
import {
  JUDGE_ANCHOR_SET_VERSION,
  runJudgeAnchorCheck,
  type AnchorScorer,
  type AnchorScores,
} from '@/core/evaluation/judge-anchor-monitor';

const log = logger.child({ component: 'learning-surveillance' });

const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_WINDOW_OBSERVATIONS = 100;
export const KS_ALERT_P_VALUE = 0.001;
export const MIN_KS_SAMPLES = 200;

const shiftGauge =
  (promClient.register.getSingleMetric('ci_learning_distribution_shift') as promClient.Gauge<string> | undefined) ??
  new promClient.Gauge({
    name: 'ci_learning_distribution_shift',
    help: 'Latest distribution shift of learned decisions and of their input (PSI or KS statistic), by kind and scope',
    labelNames: ['kind', 'scope', 'statistic'],
  });

const alertsTotal =
  (promClient.register.getSingleMetric('ci_learning_surveillance_alerts_total') as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_learning_surveillance_alerts_total',
    help: 'Learning surveillance alerts: decision or input shift, judge anchor failures',
    labelNames: ['kind'],
  });

export interface DecisionCountRow {
  taskType: string;
  strategy: string;
  current: boolean;
  n: number;
}

export interface ConfidenceSample {
  decisionConfidence: number | null;
  triageConfidence: number | null;
  current: boolean;
}

export interface SurveillanceFinding {
  kind: 'decision_shift' | 'input_shift' | 'decision_confidence_shift' | 'triage_confidence_shift';
  scope: string;
  statistic: 'psi' | 'ks';
  value: number;
  alert: boolean;
}

function psiFinding(kind: SurveillanceFinding['kind'], scope: string, base: Record<string, number>, cur: Record<string, number>): SurveillanceFinding | null {
  const nb = Object.values(base).reduce((s, v) => s + v, 0);
  const nc = Object.values(cur).reduce((s, v) => s + v, 0);
  if (nb < MIN_WINDOW_OBSERVATIONS || nc < MIN_WINDOW_OBSERVATIONS) return null;
  const value = populationStabilityIndex(base, cur);
  return { kind, scope, statistic: 'psi', value, alert: psiLevel(value) === 'significant' };
}

function ksFinding(kind: SurveillanceFinding['kind'], base: number[], cur: number[]): SurveillanceFinding | null {
  if (base.length < MIN_KS_SAMPLES || cur.length < MIN_KS_SAMPLES) return null;
  const ks = kolmogorovSmirnov(base, cur);
  return { kind, scope: 'all', statistic: 'ks', value: ks.statistic, alert: ks.pValue < KS_ALERT_P_VALUE };
}

/** Pure: shift findings from the windowed counts and samples. */
export function evaluateDistributionShift(rows: readonly DecisionCountRow[], samples: readonly ConfidenceSample[]): SurveillanceFinding[] {
  const out: SurveillanceFinding[] = [];
  const mix = { base: {} as Record<string, number>, cur: {} as Record<string, number> };
  const perTask = new Map<string, { base: Record<string, number>; cur: Record<string, number> }>();
  for (const r of rows) {
    const side = r.current ? 'cur' : 'base';
    mix[side][r.taskType] = (mix[side][r.taskType] ?? 0) + r.n;
    const t = perTask.get(r.taskType) ?? { base: {}, cur: {} };
    t[side][r.strategy] = (t[side][r.strategy] ?? 0) + r.n;
    perTask.set(r.taskType, t);
  }
  const input = psiFinding('input_shift', 'task_type_mix', mix.base, mix.cur);
  if (input) out.push(input);
  for (const [taskType, t] of perTask) {
    const decision = psiFinding('decision_shift', taskType, t.base, t.cur);
    if (decision) out.push(decision);
  }
  const pick = (cur: boolean, f: (s: ConfidenceSample) => number | null) =>
    samples.filter((s) => s.current === cur).map(f).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  for (const [kind, f] of [
    ['decision_confidence_shift', (s: ConfidenceSample) => s.decisionConfidence],
    ['triage_confidence_shift', (s: ConfidenceSample) => s.triageConfidence],
  ] as const) {
    const finding = ksFinding(kind, pick(false, f), pick(true, f));
    if (finding) out.push(finding);
  }
  return out;
}

export interface DistributionSource {
  decisionCounts(baselineStart: Date, currentStart: Date): Promise<DecisionCountRow[]>;
  confidenceSamples(baselineStart: Date, currentStart: Date): Promise<ConfidenceSample[]>;
}

const postgresDistributionSource: DistributionSource = {
  async decisionCounts(baselineStart, currentStart) {
    const { prisma } = await import('@/database/client');
    const rows = await prisma.$queryRaw<Array<{ task_type: string; selected_strategy: string; current: boolean; n: number }>>`
      SELECT task_type, selected_strategy, (created_at >= ${currentStart}) AS current, count(*)::int AS n
        FROM decision_audit WHERE created_at >= ${baselineStart}
       GROUP BY 1, 2, 3`;
    return rows.map((r) => ({ taskType: r.task_type, strategy: r.selected_strategy, current: r.current, n: r.n }));
  },
  async confidenceSamples(baselineStart, currentStart) {
    const { prisma } = await import('@/database/client');
    const rows = await prisma.$queryRaw<Array<{ decision_confidence: number | null; triage_confidence: number | null; current: boolean }>>`
      (SELECT decision_confidence, triage_confidence, false AS current FROM decision_audit
        WHERE created_at >= ${baselineStart} AND created_at < ${currentStart} ORDER BY created_at DESC LIMIT 2000)
      UNION ALL
      (SELECT decision_confidence, triage_confidence, true AS current FROM decision_audit
        WHERE created_at >= ${currentStart} ORDER BY created_at DESC LIMIT 2000)`;
    return rows.map((r) => ({ decisionConfidence: r.decision_confidence, triageConfidence: r.triage_confidence, current: r.current }));
  },
};

/** One pass: last 24 h against the 7 days before. Returns the findings and records the metrics. */
export async function runDistributionShiftCheck(
  source: DistributionSource = postgresDistributionSource,
  now: Date = new Date()
): Promise<SurveillanceFinding[]> {
  const currentStart = new Date(now.getTime() - DAY_MS);
  const baselineStart = new Date(now.getTime() - 8 * DAY_MS);
  const findings = evaluateDistributionShift(
    await source.decisionCounts(baselineStart, currentStart),
    await source.confidenceSamples(baselineStart, currentStart)
  );
  for (const f of findings) {
    shiftGauge.set({ kind: f.kind, scope: f.scope, statistic: f.statistic }, f.value);
    if (f.alert) alertsTotal.inc({ kind: f.kind });
  }
  const alerts = findings.filter((f) => f.alert);
  if (alerts.length > 0) log.warn({ alerts, threshold: PSI_SIGNIFICANT }, 'Learning distribution shift');
  return findings;
}

export interface AnchorPinStore {
  get(): Promise<(AnchorScores & { judgeModelId: string }) | null>;
  set(value: AnchorScores & { judgeModelId: string }): Promise<void>;
}

const PIN_KEY = `learning:judge-anchors:pinned:${JUDGE_ANCHOR_SET_VERSION}`;

const redisPinStore: AnchorPinStore = {
  async get() {
    const { getRedisClient } = await import('@/cache/redis-client');
    const raw = await getRedisClient().get(PIN_KEY);
    return raw ? (JSON.parse(raw) as AnchorScores & { judgeModelId: string }) : null;
  },
  async set(value) {
    const { getRedisClient } = await import('@/cache/redis-client');
    await getRedisClient().set(PIN_KEY, JSON.stringify(value));
  },
};

/**
 * One anchor pass. The first accepted run is pinned; later runs are compared with it. A change
 * of judge model id is reported as such, and a silent change is caught by the score drift.
 * Re-pin after an intended judge change by deleting the pinned key.
 */
export async function runJudgeAnchorSurveillance(
  scorer: AnchorScorer,
  judgeModelId: string,
  store: AnchorPinStore = redisPinStore
): Promise<string[]> {
  const pinned = await store.get();
  const result = await runJudgeAnchorCheck(scorer, pinned);
  const alerts: string[] = [...result.alerts];
  if (pinned && pinned.judgeModelId !== judgeModelId) alerts.push('judge_model_changed');
  for (const kind of alerts) alertsTotal.inc({ kind: `judge_${kind}` });
  if (!pinned && result.alerts.length === 0) await store.set({ ...result.scores, judgeModelId });
  if (alerts.length > 0) {
    log.warn({ alerts, orderingAccuracy: result.orderingAccuracy, ksPValue: result.ksPValue, meanAbsoluteShift: result.meanAbsoluteShift }, 'Judge anchor check failed');
  }
  return alerts;
}

async function productionAnchorScorer(judgeModelId: string): Promise<AnchorScorer> {
  const { ProviderLLMJudgeClient } = await import('@/core/orchestration/strategies/evaluation/provider-llm-judge-client');
  const { getProviderRegistry } = await import('@/providers/provider-registry');
  const client = new ProviderLLMJudgeClient({ registry: getProviderRegistry() });
  return async (pair, answer) =>
    (
      await client.judge({
        judgeModelId,
        rubricVersion: JUDGE_ANCHOR_SET_VERSION,
        task: { taskType: pair.taskType, userMessageExcerpt: pair.task, expectedFormat: 'free_text' },
        output: answer,
        maxCostUsd: 0.02,
        timeoutMs: 30_000,
      })
    ).score;
}

/** The scheduled anchor pass: needs JUDGE_ANCHOR_MODEL_ID, otherwise it reports itself unconfigured. */
export async function runScheduledJudgeAnchorCheck(): Promise<void> {
  const judgeModelId = (process.env.JUDGE_ANCHOR_MODEL_ID ?? '').trim();
  if (!judgeModelId) {
    log.warn('JUDGE_ANCHOR_CHECK_ENABLED without JUDGE_ANCHOR_MODEL_ID: anchor check skipped');
    alertsTotal.inc({ kind: 'judge_unconfigured' });
    return;
  }
  await runJudgeAnchorSurveillance(await productionAnchorScorer(judgeModelId), judgeModelId);
}
