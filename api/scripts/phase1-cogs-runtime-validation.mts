/**
 * Phase 1 runtime validation (Task 8) — drives the REAL service modules
 * against the real disposable Postgres (DATABASE_URL) in one live process.
 *
 *   S1. COGS-ceiling admission: calibrated ceiling < estimate <= budget →
 *       evaluateAdmission rejects with reason_label 'cogs_ceiling' and the
 *       real prom counter ci_admission_rejected_total increments.
 *   S2. Kill-switch A/B: CFM_CONTEXTUAL_ADMISSION=false on the SAME gate →
 *       verbatim evaluateAutoPolicy decision, NO counter increment.
 *   S3. strategy_invoke guards: STRATEGY_TOOL_ENABLED default-on (no env),
 *       depth-2 refusal, 9th-invocation refusal carrying the delegation
 *       ledger summary (inherited budget minus actual spend visible).
 *   S4. Calibration: fixture execution_outcomes → real job writes p95 into
 *       cogs_calibration → resolveRequestCogsBudgetUsd returns a TIGHTER
 *       ceiling on the subsequent request-path read.
 */

import type { PrismaClient } from '../src/generated/prisma/index.js';

async function main(): Promise<void> {
  const db = await import('@/database/client');
  const prisma = (db as unknown as { prisma: PrismaClient }).prisma;

  const pricing = await import('@/services/pricing-tiers');
  const admission = await import('@/core/orchestration/strategy-admission');
  const autoPolicy = await import('@/core/orchestration/strategy-auto-policy');
  const metrics = await import('@/observability/ci-metrics');
  const nested = await import('@/core/orchestration/nested-execution-context');
  const ledgerMod = await import('@/core/orchestration/delegation-ledger');
  const calibration = await import('@/services/cogs-calibration');
  const job = await import('@/jobs/cogs-calibration-job');

  const CONTEXT_SIZE = 2000;
  const STRATEGY = 'debate';
  const COMPLEXITY = 'simple';

  console.log('=== Phase 1 runtime validation ===');
  console.log('DATABASE_URL =', (process.env.DATABASE_URL ?? '').replace(/\/\/[^@/]*@/, '//<redacted>@'));
  console.log(
    'CFM_CONTEXTUAL_ADMISSION =',
    process.env.CFM_CONTEXTUAL_ADMISSION ?? '(unset → default ON)',
    '| isContextualAdmissionEnabled =',
    admission.isContextualAdmissionEnabled()
  );

  // ── S4: pre-calibration baseline ──────────────────────────────────────
  await prisma.$executeRawUnsafe('DELETE FROM cogs_calibration');
  await prisma.$executeRawUnsafe(
    "DELETE FROM execution_outcomes WHERE decision_trace_id LIKE 'phase1-rt-%'"
  );

  const staticCeiling = pricing.resolveRequestCogsBudgetUsd('tiny', CONTEXT_SIZE, undefined, {
    strategy: STRATEGY,
    complexity: COMPLEXITY,
  });
  console.log('[S4a] static COGS ceiling (cold calibration):', staticCeiling);

  // ── S4: fixture outcomes (real rows, real table) ──────────────────────
  for (let i = 1; i <= 25; i++) {
    await prisma.$executeRawUnsafe(
      `INSERT INTO execution_outcomes
         (decision_trace_id, strategy, started_at, finished_at, latency_ms,
          cost_usd, success, models_used, observed_metrics, created_at)
       VALUES ($1, 'debate', NOW(), NOW(), 100, $2, true,
               ARRAY['phase1-local-model']::text[],
               '{"complexity":"simple"}'::jsonb, NOW())`,
      `phase1-rt-${String(i).padStart(3, '0')}`,
      i * 1e-6
    );
  }
  console.log('[S4b] inserted 25 fixture execution_outcomes (debate/simple)');

  // ── S4: run the REAL calibration job ──────────────────────────────────
  process.env.COGS_CALIBRATION_MIN_SAMPLES = '5';
  const stats = await job.runCogsCalibrationNow();
  console.log('[S4c] job stats:', JSON.stringify(stats));
  if (stats.cellsCalibrated < 1) throw new Error('S4 FAIL: job calibrated no cells');

  const rows = await prisma.$queryRawUnsafe<Array<{ p95_cost_usd: string }>>(
    "SELECT p95_cost_usd::text FROM cogs_calibration WHERE strategy='debate' AND complexity='simple'"
  );
  const p95 = Number(rows[0]?.p95_cost_usd);
  console.log('[S4c] cogs_calibration row p95_cost_usd =', p95);

  // ── S4: request-path ceiling CHANGES on the subsequent read ───────────
  calibration.clearCogsCalibrationCache();
  await calibration.refreshCogsCalibrationCache();
  const readerP95 = calibration.getCachedCogsCalibratedP95(STRATEGY, COMPLEXITY);
  console.log('[S4d] reader cached p95 (debate/simple):', readerP95);
  const calibratedCeiling = pricing.resolveRequestCogsBudgetUsd('tiny', CONTEXT_SIZE, undefined, {
    strategy: STRATEGY,
    complexity: COMPLEXITY,
  });
  console.log('[S4d] request-path ceiling AFTER calibration:', calibratedCeiling);
  if (!(calibratedCeiling === p95 && calibratedCeiling < (staticCeiling ?? Infinity))) {
    throw new Error(
      `S4 FAIL: ceiling did not tighten (static=${staticCeiling}, calibrated=${calibratedCeiling}, p95=${p95})`
    );
  }
  console.log('[S4] PASS — effective ceiling is min(static budget, calibrated p95)');

  // ── S1: admission with the calibrated ceiling ─────────────────────────
  interface CounterRow {
    strategy?: string;
    reason_label?: string;
    value: number;
  }
  const counterValues = async (): Promise<CounterRow[]> =>
    (await metrics.admissionRejectedTotal.get()).values.map((v) => ({
      strategy: v.labels.strategy === undefined ? undefined : String(v.labels.strategy),
      reason_label: v.labels.reason_label === undefined ? undefined : String(v.labels.reason_label),
      value: v.value,
    }));

  const before = await counterValues();
  console.log('[S1] counter before:', JSON.stringify(before));

  // debate is auto-level: evaluateAutoPolicy allows regardless of budget, so
  // only the contextual COGS pre-flight can reject this exact gate.
  const gate = {
    budgetUsd: 0.01,
    estimatedCostUsd: 0.005,
    complexity: COMPLEXITY,
    qualityTarget: undefined,
    cogsCeilingUsd: calibratedCeiling,
    preferSpeed: false,
  };
  const decisionOn = admission.evaluateAdmission(STRATEGY, gate);
  console.log('[S1] flag ON decision:', JSON.stringify(decisionOn));
  console.log(
    '[S1] reason label:',
    admission.admissionReasonLabel(decisionOn.reason, decisionOn.level)
  );
  const after = await counterValues();
  console.log('[S1] counter after:', JSON.stringify(after));
  const rejectedEntry = after.find(
    (v: CounterRow) => v.strategy === STRATEGY && v.reason_label === 'cogs_ceiling'
  );
  if (decisionOn.allowed !== false || !rejectedEntry || rejectedEntry.value !== 1) {
    throw new Error('S1 FAIL: cogs_ceiling rejection/counter did not fire');
  }
  const legacy = autoPolicy.evaluateAutoPolicy(STRATEGY, gate);
  console.log('[S1] evaluateAutoPolicy (pre-phase baseline) on same gate:', JSON.stringify(legacy), '→ the downgrade IS introduced by the calibrated ceiling');
  console.log('[S1] PASS');

  // ── S2: kill-switch A/B on the SAME gate ──────────────────────────────
  process.env.CFM_CONTEXTUAL_ADMISSION = 'false';
  const beforeOff = await counterValues();
  const decisionOff = admission.evaluateAdmission(STRATEGY, gate);
  const afterOff = await counterValues();
  const verbatim =
    JSON.stringify(decisionOff) === JSON.stringify(autoPolicy.evaluateAutoPolicy(STRATEGY, gate));
  console.log('[S2] flag OFF decision:', JSON.stringify(decisionOff));
  console.log('[S2] identical to evaluateAutoPolicy:', verbatim);
  console.log('[S2] counter unchanged:', JSON.stringify(beforeOff) === JSON.stringify(afterOff));
  if (decisionOff.allowed !== true || !verbatim || JSON.stringify(beforeOff) !== JSON.stringify(afterOff)) {
    throw new Error('S2 FAIL: kill-switch did not restore legacy behavior');
  }
  delete process.env.CFM_CONTEXTUAL_ADMISSION;
  const decisionBackOn = admission.evaluateAdmission(STRATEGY, gate);
  console.log('[S2] flag unset again (default ON):', JSON.stringify(decisionBackOn));
  if (decisionBackOn.allowed !== false) {
    throw new Error('S2 FAIL: default flag did not restore contextual admission');
  }
  console.log('[S2] PASS — same request, different decisions, metric only under the flag');

  // ── S3: strategy_invoke guards (real modules, NO extra env) ───────────
  console.log('[S3] STRATEGY_TOOL_ENABLED default-on:', nested.isStrategyToolEnabled());
  console.log('[S3] invocation cap default:', ledgerMod.strategyToolMaxInvocationsPerRun());

  const runId = 'phase1-rt-run';
  const root = nested.enterOrInheritExecution({
    requestId: runId,
    deadlineAt: Date.now() + 60_000,
    budgetUsd: 0.05,
  });
  const rootGuard = nested.checkStrategyToolGuards();
  console.log('[S3] root guard (depth', root.depth, '):', JSON.stringify({ allowed: rootGuard.allowed }));
  if (!rootGuard.allowed) throw new Error('S3 FAIL: root guard refused a legal invocation');

  const depthGuard = nested.runWithNestedExecution(root, () =>
    nested.checkStrategyToolGuards()
  );
  console.log('[S3] depth-2 (nested) guard:', depthGuard.reason);
  if (depthGuard.allowed !== false || !depthGuard.reason?.includes('max nesting depth 1')) {
    throw new Error('S3 FAIL: depth refusal did not fire');
  }

  const ledger = root.delegationLedger;
  for (let i = 1; i <= 8; i++) {
    ledger.record({
      id: `phase1-rt-del-${i}`,
      runId,
      strategyName: 'single',
      depth: 1,
      status: 'completed',
      resultContent: `nested result ${i}`,
      costUsd: 0.005,
    });
  }
  const capGuard = nested.checkStrategyToolGuards();
  console.log('[S3] 9th-invocation guard:', capGuard.reason);
  if (
    capGuard.allowed !== false ||
    !capGuard.reason?.includes('invocation cap 8 reached') ||
    !capGuard.reason?.includes('$0.0400 spent')
  ) {
    throw new Error('S3 FAIL: invocation-cap refusal / ledger summary did not fire');
  }
  const remaining = ledgerMod.effectiveRemainingBudgetUsd(root.budgetRemainingUsd, ledger, runId);
  console.log('[S3] effective remaining budget (inherited 0.05 - ledger spend):', remaining);
  if (remaining === undefined || Math.abs(remaining - 0.01) > 1e-9) {
    throw new Error('S3 FAIL: budget inheritance math wrong');
  }
  console.log('[S3] PASS — depth cap, per-run invocation cap, inherited-budget visibility');

  // ── cleanup (disposable DB anyway) ────────────────────────────────────
  await prisma.$executeRawUnsafe(
    "DELETE FROM execution_outcomes WHERE decision_trace_id LIKE 'phase1-rt-%'"
  );
  await prisma.$executeRawUnsafe('DELETE FROM cogs_calibration');
  await prisma.$disconnect();
  console.log('=== ALL SCENARIOS PASS (runtime, real DB, real modules) ===');
}

main().catch((err: unknown) => {
  console.error('RUNTIME VALIDATION FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
