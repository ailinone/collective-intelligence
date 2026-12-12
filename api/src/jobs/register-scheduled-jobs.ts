// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Scheduled Jobs Registry — BullMQ Repeatable Jobs
 * C2 fix: Replaces node-cron with BullMQ upsertJobScheduler for distributed single-execution.
 * ADR-002: node-cron is prohibited for new jobs. All scheduling MUST use this module.
 *
 * BullMQ repeatable jobs guarantee single-execution across multiple instances via Redis
 * lock, unlike node-cron which executes independently per-process.
 */

import { Queue, Worker, type Job } from 'bullmq';
import { createRedisClient } from '@/cache/redis-client';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { SURVEILLANCE_JOB_DEFS, SURVEILLANCE_JOB_HANDLERS } from './learning-surveillance-jobs';

const log = logger.child({ component: 'scheduled-jobs' });

/**
 * Single source of truth for whether BullMQ distributed crons are the active
 * scheduler (REL-01 split-brain fix).
 *
 * BullMQ distributed crons are the DEFAULT and — after removal of the legacy
 * node-cron fallback — the ONLY scheduler. A BullMQ repeatable job fires
 * exactly once per tick across every replica via a Redis lock, whereas the
 * old in-process node-cron scheduler executed independently in each process
 * and therefore duplicated every scheduled run across replicas.
 *
 * Semantics of USE_BULLMQ_CRONS:
 *   - unset / any value except "false" → enabled (default-on)
 *   - "false"                          → explicit opt-out. There is no
 *     node-cron fallback to opt into, so index.ts treats this as a fatal
 *     misconfiguration and fails fast rather than booting with zero crons.
 *     Here (and in the worker process) it degrades to a defensive no-op.
 *
 * Both index.ts and this module derive the flag from THIS function so the two
 * entrypoints can never diverge again.
 */
export function isBullmqCronsEnabled(): boolean {
  return process.env.USE_BULLMQ_CRONS !== 'false';
}

// ── Metric imports (lazily resolved to avoid circular deps) ──
let cronExecutionTotal: { inc: (labels: Record<string, string>) => void } | null = null;
let cronExecutionDuration: {
  observe: (labels: Record<string, string>, value: number) => void;
} | null = null;
let cronExecutionErrors: { inc: (labels: Record<string, string>) => void } | null = null;

async function ensureMetrics() {
  if (cronExecutionTotal) return;
  try {
    const promClient = await import('prom-client');
    cronExecutionTotal = new promClient.Counter({
      name: 'ailin_dev_cron_execution_total',
      help: 'Total cron job executions',
      labelNames: ['job_name', 'status'],
    });
    cronExecutionDuration = new promClient.Histogram({
      name: 'ailin_dev_cron_execution_duration_seconds',
      help: 'Cron job execution duration',
      labelNames: ['job_name'],
    });
    cronExecutionErrors = new promClient.Counter({
      name: 'ailin_dev_cron_execution_errors_total',
      help: 'Cron job execution errors',
      labelNames: ['job_name'],
    });
  } catch {
    // Metrics unavailable — non-fatal
  }
}

// ── Job Handler Registry ──
// Each handler is a lazy import to avoid loading all job modules at startup.
// Handlers are resolved only when the job fires.
export interface ScheduledJobContext {
  /**
   * Aborted when the job's enforced deadline passes or the process shuts
   * down (only for jobs with `enforceTimeout`; never aborted otherwise).
   */
  signal: AbortSignal;
}
type JobHandler = (ctx: ScheduledJobContext) => Promise<void>;

const JOB_HANDLERS: Record<string, () => Promise<JobHandler>> = {
  ...SURVEILLANCE_JOB_HANDLERS, // R4-11: distribution shift, judge anchors, RBAC audit
  'revoke-expired-keys': async () => {
    const m = await import('./api-key-maintenance.js');
    return async () => {
      await m.manualRevokeExpired();
    };
  },
  'auto-rotation-check': async () => {
    const m = await import('./api-key-maintenance.js');
    return async () => {
      await m.manualAutoRotation();
    };
  },
  'billing-reconciliation': async () => {
    const m = await import('./billing-usage-reconciliation-job.js');
    return () => m.runUsageReconciliationCycle();
  },
  // R1-12: cost vs revenue per organization and price-catalog age (daily), and
  // a synthetic hold/debit/balance cycle on the canary organization (hourly).
  'billing-margin-reconciliation': async () => {
    const m = await import('./billing-margin-reconciliation-job.js');
    return () => m.runBillingReconciliationNow();
  },
  'billing-canary': async () => {
    const m = await import('./billing-margin-reconciliation-job.js');
    return async () => {
      await m.runBillingCanary();
    };
  },
  'stripe-catalog-sync': async () => {
    // stripe-catalog-sync-job.ts only exports startStripeCatalogSyncJob which schedules node-cron.
    // The actual sync logic is inline. We import from billing-plan-service directly.
    const m = await import('@/services/billing-plan-service.js');
    return async () => {
      await m.syncStripeCatalog();
    };
  },
  'secret-rotation': async () => {
    // secret-rotation-job.ts only exports startSecretRotationJob which schedules node-cron.
    // The rotation logic is inline. We'll call start which schedules, but under BullMQ
    // the job is already scheduled. So we need to extract the logic.
    // For now, use the start function as a no-op guard and let the inline logic run.
    const m = await import('./secret-rotation-job.js');
    return async () => {
      m.startSecretRotationJob();
    };
  },
  'security-audit-retention': async () => {
    const m = await import('./security-audit-retention-job.js');
    return async () => {
      m.startSecurityAuditRetentionJob();
    };
  },
  'log-retention': async () => {
    const m = await import('./log-retention-job.js');
    return () => m.runLogRetentionCleanupNow();
  },
  'memory-retention': async () => {
    const m = await import('./memory-retention-job.js');
    return async () => {
      await m.runMemoryRetentionPurgeNow();
    };
  },
  'context-cache-cleanup': async () => {
    const m = await import('./context-cache-cleanup-job.js');
    return async () => {
      await m.runContextCacheCleanupNow();
    };
  },
  'continuous-benchmark': async () => {
    const m = await import('./continuous-benchmark-job.js');
    return async () => {
      await m.runContinuousBenchmarkNow();
    };
  },
  'ci-reflection': async () => {
    const m = await import('./collective-intelligence-reflection-job.js');
    return () => m.runCollectiveIntelligenceReflectionNow();
  },
  'strategy-weight-decay': async () => {
    const m = await import('./collective-intelligence-reflection-job.js');
    return () => m.runStrategyWeightsDecayNow();
  },
  'training-data-export': async () => {
    const m = await import('./training-data-export-job.js');
    return async () => {
      await m.runTrainingDataExport();
    };
  },
  'evaluation-pipeline': async () => {
    const m = await import('./evaluation-cron-job.js');
    return async () => {
      await m.runEvaluationPipeline();
    };
  },
  // R7 fix: Outbox table cleanup — delete published events older than 7 days
  'outbox-cleanup': async () => {
    const { prisma } = await import('@/database/client.js');
    return async () => {
      const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const { count } = await prisma.domainEventOutbox.deleteMany({
        where: { publishedAt: { not: null, lt: cutoff } },
      });
      if (count > 0) log.info({ deleted: count }, 'Outbox cleanup: removed published events');
    };
  },
  // R8 fix: Webhook events cleanup — delete processed events older than 90 days
  'webhook-events-cleanup': async () => {
    const { prisma } = await import('@/database/client.js');
    return async () => {
      const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const { count } = await prisma.processedWebhookEvent.deleteMany({
        where: { processedAt: { lt: cutoff } },
      });
      if (count > 0)
        log.info({ deleted: count }, 'Webhook events cleanup: removed old processed events');
    };
  },
  // Chip 5: Embedding refresh — populates HCRA L3 vectors so semantic rerank
  // can contribute. Idempotent: no-op when no rows are stale.
  'embedding-refresh': async () => {
    const m = await import('./embedding-refresh-job.js');
    return () => m.runEmbeddingRefreshNow();
  },
  // Capability materialise — rebuilds models.capability_uris/confidence/sources
  // from append-only model_capability_assertions. Closes the structural gap
  // where assertions accumulated but the canonical projection never updated.
  'capability-materialise': async () => {
    const m = await import('./capability-materialise-job.js');
    return () => m.runCapabilityMaterialiseNow();
  },
  // Structural capability derivation — writes modality-derived assertions for
  // capabilities implied by combinations of already-materialised base
  // capabilities (analysis←reasoning, qa←chat+reasoning, coding←any code
  // capability, visual_question_answering←vision+chat, ...). Was previously
  // reachable only from the one-shot `scripts/hcra-close-coverage.ts`; this
  // closes the same "manual script, never wired" gap the ontology seed had.
  'structural-derivation': async () => {
    const m = await import('./structural-derivation-job.js');
    return async () => {
      await m.runStructuralDerivationNow();
    };
  },
  // Metadata backfill — idempotent drift-catcher for metadata.endpoint and
  // metadata.tools. Steady-state cost is two indexed COUNT queries; the
  // first run after deploy is the only one that does meaningful UPDATEs.
  'metadata-backfill': async () => {
    const m = await import('./metadata-backfill-job.js');
    return async () => {
      await m.runMetadataBackfillNow();
    };
  },
  // Provider balance probe — hourly snapshot of every adapter's billing
  // balance. Emits provider_balance gauges (scraped via /metrics) and
  // optionally pushes the snapshot to Ailin Systems for durable history.
  'provider-balance-probe': async () => {
    const m = await import('./provider-balance-probe-job.js');
    return async () => {
      await m.runProviderBalanceProbeNow();
    };
  },
  // Pricing integrity — quarantines catalog rows discovery hasn't reconfirmed
  // within the staleness threshold (metadata.pricingSource = 'stale-unverified'),
  // auto-disables (status='disabled') a model unconfirmed for much longer
  // (MODEL_AUTO_DISABLE_THRESHOLD_MS, default 14d — a real, reversible
  // catalog-membership change; see central-model-discovery-service.ts for the
  // matching auto-re-enable path), and logs any cheap/fast-tier model priced
  // at or above its own family's flagship price. See pricing-integrity-job.ts
  // for the 2026-09 incident this closes.
  'pricing-integrity-check': async () => {
    const m = await import('./pricing-integrity-job.js');
    return async () => {
      await m.runPricingIntegrityCheckNow();
    };
  },
  // Price, source and date per catalog route, with a tamper guard (R1-07).
  'price-refresh': async () => async () => void (await (await import('./price-refresh-job.js')).runPriceRefreshNow()),
  // COGS ceiling calibration — aggregates 7d of successful
  // execution_outcomes into per-(strategy, complexity) p95 cost cells
  // (cogs_calibration) that tighten the internal COGS ceiling to
  // min(static budget, calibrated p95). See cogs-calibration-job.ts and
  // services/cogs-calibration.ts for the write/read pair.
  'cogs-calibration': async () => {
    const m = await import('./cogs-calibration-job.js');
    return async () => {
      await m.runCogsCalibrationNow();
    };
  },
  // Catalog cache refresh-ahead: the
  // single fleet-wide writer for the full-catalog hot-path cache (all
  // non-disabled models — 111k+ rows and growing, no static cap). This
  // job's Redis-locked repeatable schedule is what guarantees exactly ONE
  // process (any of the 2 `ci_api` replicas or `ci_worker` — whichever wins
  // this tick's claim) runs the real Postgres findMany and publishes the
  // result to Redis; every other replica hydrates from that Redis snapshot
  // instead of repeating the query. See model-catalog-service.ts's
  // refreshCatalogCacheAhead()/hydrateCatalogCacheFromRedis() for the
  // publish/hydrate halves, and cache-refresh-ahead.ts for the per-process
  // timer that now only does the cheap Redis-hydrate side.
  'catalog-cache-refresh': async () => {
    const m = await import('@/services/model-catalog-service.js');
    return async () => {
      await m.refreshCatalogCacheAhead();
    };
  },
  // Model discovery fleet-dedup fix (2026-09): the ~95 provider fetchers used
  // to run on a plain per-process `setInterval` in EVERY `ci_api` replica AND
  // `ci_worker` (services/model-discovery-runner.ts) — real outbound HTTP
  // calls against every provider's live API, tripled across the fleet every
  // hour. This job is now the single fleet-wide trigger for that recurring
  // sweep; BullMQ's Redis lock elects exactly one process per tick, same
  // mechanism as catalog-cache-refresh above. The one-time at-boot discovery
  // (still per-process, deliberately — see model-discovery-runner.ts's
  // top-of-file comment) is unaffected.
  'model-discovery-hourly': async () => {
    const m = await import('@/services/model-discovery-runner.js');
    return async ({ signal }) => {
      await m.runScheduledModelDiscovery(signal);
    };
  },
  // Tiered Capability Fingerprint (TCF) — empirical, tiered capability
  // discovery across the full catalog. See capability-fingerprint-job.ts's
  // module doc for the tier design and cost/safety guardrails. Two handlers,
  // one per bucket: 'curated' gets a full daily sweep, 'aggregated' (the
  // HuggingFace hub-index long tail) gets a bounded, rotating daily slice.
  // Both are opt-in (CAPABILITY_FINGERPRINT_JOB_ENABLED — see `enabled`
  // below AND the job's own internal re-check) — registered so the schedule
  // exists, deliberately NOT defaulted on, so a production sweep is a
  // decision an operator makes explicitly.
  'capability-fingerprint-daily': async () => {
    const m = await import('./capability-fingerprint-job.js');
    return async () => {
      await m.runCapabilityFingerprintDailyNow();
    };
  },
  'capability-fingerprint-rotation': async () => {
    const m = await import('./capability-fingerprint-job.js');
    return async () => {
      await m.runCapabilityFingerprintRotationNow();
    };
  },
  // Shadow evidence and off-policy strategy rollouts (R2-09): the shadow pass proposes rollouts
  // from paired, measured comparisons; the rollout pass decides canary stages and starts rollouts
  // from logged propensities. Each re-checks its own flag (SHADOW_PROMOTION_ENABLED, STRATEGY_ROLLOUT_ENABLED).
  'shadow-promotion': async () => {
    const m = await import('@/core/evaluation/shadow-promotion.js');
    const rollouts = await import('@/core/evaluation/strategy-rollout-job.js');
    return async () => {
      await m.runShadowPromotionNow();
      await rollouts.runStrategyRolloutPass();
    };
  },
};

// ── Schedule Definitions ──
interface ScheduledJobDef {
  name: string;
  /** Standard 5-field cron expression (UTC) */
  pattern: string;
  /** env var to override schedule, or null */
  envOverride?: string;
  /** Guard: if this returns false, the job is not registered */
  enabled?: () => boolean;
  /**
   * Timeout in ms for long-running jobs. BullMQ does not implement a job
   * timeout (the option is passed through but ignored), so it is only
   * enforced for jobs that also set `enforceTimeout`.
   */
  timeout?: number;
  /**
   * Enforce `timeout` in the processor and fail the job promptly on graceful
   * shutdown: the handler's signal is aborted and the job is marked failed
   * (attempts: 1, so no retry). Without this, a job still active when the
   * process is SIGKILLed is re-dispatched by BullMQ's stalled-job check to
   * another process ~30 s later, mid-rollout.
   */
  enforceTimeout?: boolean;
}

const SCHEDULED_JOBS: ScheduledJobDef[] = [
  ...SURVEILLANCE_JOB_DEFS,
  { name: 'revoke-expired-keys', pattern: '0 * * * *' },
  // NOTE: ttft-probe is NOT a BullMQ cron — the TTFT tracker is in-memory
  // per replica, so each API replica runs its own in-process poller
  // (index.ts → startTtftProbePoller). A BullMQ job would execute once on
  // the ci_worker process and seed a tracker the API never reads.
  { name: 'auto-rotation-check', pattern: '0 2 * * *' },
  {
    name: 'billing-reconciliation',
    pattern: '0 2 * * *',
    enabled: () => config.payments?.stripe?.enabled ?? false,
  },
  // Daily 06:50 UTC, after the nightly catalog and billing crons. Opt-in
  // (BILLING_MARGIN_RECONCILIATION_ENABLED=true): read-only, but its alerts
  // page someone, so turning it on is an operator decision.
  {
    name: 'billing-margin-reconciliation',
    pattern: '50 6 * * *',
    envOverride: 'BILLING_MARGIN_RECONCILIATION_CRON',
    timeout: 600_000,
    enabled: () => process.env.BILLING_MARGIN_RECONCILIATION_ENABLED === 'true',
  },
  // Hourly at :43. Writes to the wallet of BILLING_CANARY_ORGANIZATION_ID only
  // (net zero), so it needs both the flag and that organization.
  {
    name: 'billing-canary',
    pattern: '43 * * * *',
    envOverride: 'BILLING_CANARY_CRON',
    timeout: 120_000,
    enabled: () =>
      process.env.BILLING_CANARY_ENABLED === 'true' &&
      Boolean(process.env.BILLING_CANARY_ORGANIZATION_ID?.trim()),
  },
  {
    name: 'stripe-catalog-sync',
    pattern: '15 * * * *',
    enabled: () => config.payments?.stripe?.enabled ?? false,
  },
  { name: 'secret-rotation', pattern: '0 3 * * *' },
  { name: 'security-audit-retention', pattern: '0 4 * * *' },
  { name: 'log-retention', pattern: '0 2 * * *', timeout: 3_600_000 },
  // Daily 02:40 UTC: end-user memory past its TTL or MEMORY_RETENTION_DAYS.
  { name: 'memory-retention', pattern: '40 2 * * *', timeout: 1_800_000 },
  { name: 'context-cache-cleanup', pattern: '0 * * * *' },
  {
    name: 'continuous-benchmark',
    pattern: '0 3 * * *',
    timeout: 1_800_000,
    enabled: () => process.env.CI_BENCHMARK_JOB_ENABLED !== 'false',
  },
  {
    name: 'ci-reflection',
    pattern: '15 */6 * * *',
    enabled: () => process.env.CI_REFLECTION_JOB_ENABLED !== 'false',
  },
  // Daily temporal decay of strategy weights. The decay factor is
  // age-based — 2^(-ageDays / halfLife), see softExponentialDecayFactor in
  // auto-learning-system.ts — so the accumulated decay depends only on each
  // row's staleness, not on this cron's cadence (daily vs weekly converge to
  // the same result; daily just spreads the work into small idempotent
  // UPDATEs and closes deploy-gap recovery). Floor 0.1 + the
  // sample_count stability threshold bound the erosion in SQL. 05:10 UTC:
  // after pricing-integrity (05:00), before cogs-calibration (05:35), both
  // of which also read strategy/outcome tables.
  {
    name: 'strategy-weight-decay',
    pattern: '10 5 * * *',
    envOverride: 'CI_DECAY_CRON',
    enabled: () => process.env.CI_REFLECTION_JOB_ENABLED !== 'false',
  },
  {
    name: 'training-data-export',
    pattern: '0 2 * * *',
    enabled: () => process.env.FEEDBACK_EXPORT_ENABLED !== 'false',
  },
  {
    name: 'evaluation-pipeline',
    pattern: '0 4 * * *',
    enabled: () => process.env.EVAL_CRON_ENABLED !== 'false',
  },
  { name: 'outbox-cleanup', pattern: '30 3 * * *' }, // R7: daily 03:30 UTC
  { name: 'webhook-events-cleanup', pattern: '45 3 * * 0' }, // R8: weekly Sunday 03:45 UTC
  // Chip 5: Every 6 hours. First-deploy backfill of 64K rows takes ~3 ticks
  // at the default 5K maxRowsPerRun cap (~12-18h to fully warm). Steady-state
  // is near-zero work — only newly discovered/updated models get re-embedded.
  // Gated by HCRA_EMBEDDER_URL: missing config means the search service
  // already runs lexical-only; embedding the data would be wasted work.
  {
    name: 'embedding-refresh',
    pattern: '15 */6 * * *',
    timeout: 1_800_000, // 30 min
    enabled: () => Boolean(process.env.HCRA_EMBEDDER_URL),
  },
  // Every 6 hours, 30 min offset from embedding-refresh so the two heavy
  // capability-table writers don't contend. Fusion is idempotent and reads
  // assertions written by discovery, helicone-oracle, llm-extracted, and
  // operator overrides — without this the canonical capability_uris column
  // drifts from the assertion log indefinitely. Default-on: opt out via
  // HCRA_MATERIALISE_DISABLED=true if a migration needs to quiesce writes.
  {
    name: 'capability-materialise',
    pattern: '45 */6 * * *',
    timeout: 1_800_000, // 30 min
    enabled: () => process.env.HCRA_MATERIALISE_DISABLED !== 'true',
  },
  // Every 6 hours at :30 — between embedding-refresh (:15, reads
  // capability_uris) and capability-materialise (:45, re-fuses assertions).
  // Writing here means the derived assertions (analysis, qa, coding, ...)
  // land in time for the SAME cycle's materialise tick to project them into
  // capability_uris, instead of lagging a full 6-hour cycle behind.
  {
    name: 'structural-derivation',
    pattern: '30 */6 * * *',
    timeout: 1_800_000, // 30 min
    enabled: () => process.env.HCRA_STRUCTURAL_DERIVATION_DISABLED !== 'true',
  },
  // Daily 04:30 UTC — runs after the heavy nightly crons (log-retention,
  // billing-reconciliation at 02:00, secret-rotation at 03:00, outbox
  // 03:30) so it doesn't pile on. Idempotent: a no-op tick is two COUNT
  // queries. First run after deploy clears the legacy 64K-row backlog;
  // subsequent runs catch drift from any code path that bypasses
  // withNormalizedMetadata (legacy seeds, hand-rolled INSERTs, etc.).
  {
    name: 'metadata-backfill',
    pattern: '30 4 * * *',
    timeout: 1_800_000, // 30 min — first run is the long one
    enabled: () => process.env.METADATA_BACKFILL_DISABLED !== 'true',
  },
  // Hourly at :20 (offset from the heavy nightly crons). Probes are cheap
  // but hit every provider's billing API, so hourly with in-run jitter is
  // the ceiling — do not lower this without checking provider rate limits.
  {
    name: 'provider-balance-probe',
    pattern: '20 * * * *',
    timeout: 600_000, // 10 min — ~60 providers × ~1s each
    enabled: () => process.env.CI_PROVIDER_BALANCE_JOB_DISABLED !== 'true',
  },
  // Daily 05:00 UTC — after daily-full-discovery-adjacent crons (metadata-backfill
  // at 04:30) so it sees that tick's writes. Idempotent: a no-op tick is one
  // COUNT query plus a catalog-wide read for the cross-tier check.
  {
    name: 'pricing-integrity-check',
    pattern: '0 5 * * *',
    timeout: 1_800_000, // 30 min
    enabled: () => process.env.PRICING_INTEGRITY_CHECK_DISABLED !== 'true',
  },
  // 05:20 UTC: after pricing-integrity-check (05:00), before cogs-calibration (05:35).
  { name: 'price-refresh', pattern: '20 5 * * *', timeout: 1_800_000, enabled: () => process.env.PRICE_REFRESH_JOB_DISABLED !== 'true' },
  // Daily 05:35 UTC — 35 min after pricing-integrity-check so the two nightly
  // catalog/outcome writers don't contend for the same window. One aggregate
  // GROUP BY over a 7d slice of execution_outcomes plus a handful of cell
  // upserts — bounded and fast, hence the small timeout. A no-op tick is one
  // aggregate returning zero rows. Kill-switch: COGS_CALIBRATION_DISABLED.
  {
    name: 'cogs-calibration',
    pattern: '35 5 * * *',
    timeout: 300_000, // 5 min
    enabled: () => process.env.COGS_CALIBRATION_DISABLED !== 'true',
  },
  // Every 4 minutes — matches the pre-existing CACHE_REFRESH_AHEAD_INTERVAL_MS
  // default (4 * 60_000ms) that services/cache-refresh-ahead.ts's per-process
  // timer used before this job existed. Deliberately its own env override
  // (CATALOG_CACHE_REFRESH_CRON) rather than reusing CACHE_REFRESH_AHEAD_INTERVAL_MS:
  // that ms-based var still controls the per-process keep-warm timer's cadence
  // (selection prewarm + local Redis-hydrate), a genuinely different, still
  // per-replica concern from this fleet-wide, cron-scheduled Postgres refresh.
  // Gated by the SAME kill-switch as the per-process timer (both are part of
  // one feature) so CACHE_REFRESH_AHEAD_ENABLED=false disables refresh-ahead
  // entirely rather than leaving one half running.
  {
    name: 'catalog-cache-refresh',
    pattern: '*/4 * * * *',
    envOverride: 'CATALOG_CACHE_REFRESH_CRON',
    enabled: () => process.env.CACHE_REFRESH_AHEAD_ENABLED !== 'false',
  },
  // Hourly by default — matches the prior per-process MODEL_DISCOVERY_INTERVAL_MINUTES=60
  // default (verified unused/un-overridden in docker-compose.production.yml,
  // so this is a no-op change for the standard deployment). Override the
  // cadence via MODEL_DISCOVERY_CRON. Gated by the SAME kill-switch
  // (MODEL_DISCOVERY_AUTO_SYNC) as the per-process at-boot discovery in
  // model-discovery-runner.ts, so =false disables discovery entirely rather
  // than leaving one half running. Timeout generous: ~95 provider fetchers,
  // some hitting slow or rate-limited upstream APIs. Enforced (2026-09-24):
  // the job used to stay active for hours behind the equivalence rebuild,
  // blocking worker shutdown until SIGKILL and then being re-dispatched.
  {
    name: 'model-discovery-hourly',
    pattern: '0 * * * *',
    envOverride: 'MODEL_DISCOVERY_CRON',
    timeout: 1_800_000, // 30 min
    enforceTimeout: true,
    enabled: () => process.env.MODEL_DISCOVERY_AUTO_SYNC !== 'false',
  },
  // Tiered Capability Fingerprint — curated bucket (full daily sweep).
  // Daily 06:00 UTC — after every other nightly/early-morning cron in this
  // list (log-retention 02:00, billing 02:00, secret-rotation 03:00, outbox
  // 03:30, embedding-refresh/materialise/structural-derivation :15/:30/:45
  // past various 6-hour marks, metadata-backfill 04:30, pricing-integrity
  // 05:00) so the heaviest new job in this file runs when the least other
  // scheduled work is competing for DB/Redis/network. Opt-in: default OFF
  // (`enabled` below) — see capability-fingerprint-job.ts's module doc for
  // why a catalog-wide probing job's first production run must be an
  // explicit operator decision, never a side effect of merging this change.
  // Timeout is generous (curated bucket can be 37k+ real, growing models
  // across ~95 provider lanes, one of which alone carries ~22k rows) —
  // the job's own bounded concurrency (global + per-lane caps) and shared
  // daily probe budget are the real pacing controls, not this timeout.
  {
    name: 'capability-fingerprint-daily',
    pattern: '0 6 * * *',
    envOverride: 'CAPABILITY_FINGERPRINT_DAILY_CRON',
    timeout: 6 * 60 * 60 * 1000, // 6h
    enabled: () => process.env.CAPABILITY_FINGERPRINT_JOB_ENABLED === 'true',
  },
  // Tiered Capability Fingerprint — aggregated/long-tail bucket (bounded,
  // rotating daily slice — see capability-fingerprint-job.ts's module doc).
  // Offset 30 min after the curated sweep starts; both share ONE daily
  // probe budget (Redis-backed, see the job module), so running this after
  // curated means curated's real, larger sweep claims its budget first and
  // the rotation only spends whatever curated didn't need. Same opt-in gate
  // as the sibling job above — NOT a separate on/off switch, deliberately,
  // so enabling TCF is one decision, not two half-enabled jobs.
  {
    name: 'capability-fingerprint-rotation',
    pattern: '30 6 * * *',
    envOverride: 'CAPABILITY_FINGERPRINT_ROTATION_CRON',
    timeout: 60 * 60 * 1000, // 1h — bounded slice (~2,500 models default)
    enabled: () => process.env.CAPABILITY_FINGERPRINT_JOB_ENABLED === 'true',
  },
  {
    // Hourly at :17 — off the busy :00/:30 grid; each comparison is consumed once.
    name: 'shadow-promotion',
    pattern: '17 * * * *',
    envOverride: 'SHADOW_PROMOTION_CRON',
    timeout: 300_000, // 5 min — bounded by the aggregation lookback
    enabled: () => process.env.SHADOW_PROMOTION_ENABLED === 'true' || process.env.STRATEGY_ROLLOUT_ENABLED === 'true',
  },
];

const QUEUE_NAME = 'scheduled-tasks';

/**
 * Payload for the scheduled-tasks BullMQ queue. Only `jobName` is required;
 * BullMQ adds `id`, `attempts`, etc. via its own type.
 */
interface ScheduledJobData {
  jobName: string;
}
let scheduledQueue: Queue | null = null;
let scheduledWorker: Worker | null = null;
/** Aborted by shutdownScheduledTasks() so enforced jobs fail promptly. */
let shutdownController = new AbortController();

export class ScheduledJobDeadlineError extends Error {
  readonly jobName: string;
  readonly kind: 'timeout' | 'shutdown';

  constructor(jobName: string, kind: 'timeout' | 'shutdown', timeoutMs?: number) {
    super(
      kind === 'timeout'
        ? `Scheduled job ${jobName} exceeded its ${timeoutMs ?? '?'} ms timeout`
        : `Scheduled job ${jobName} stopped by graceful shutdown`
    );
    this.name = 'ScheduledJobDeadlineError';
    this.jobName = jobName;
    this.kind = kind;
  }
}

/**
 * Runs one scheduled job handler. For a job with `enforceTimeout`, the
 * handler races its timeout and the shutdown signal: whichever comes first
 * aborts the handler's signal and rejects, so BullMQ records the job as
 * failed (attempts: 1, no retry) instead of leaving it active until SIGKILL.
 * Other jobs run exactly as before (their signal is never aborted).
 */
export async function runScheduledJobHandler(
  jobName: string,
  handler: JobHandler,
  options: { timeoutMs?: number; enforceTimeout?: boolean; shutdownSignal: AbortSignal }
): Promise<void> {
  const controller = new AbortController();
  if (!options.enforceTimeout) {
    await handler({ signal: controller.signal });
    return;
  }
  if (options.shutdownSignal.aborted) {
    throw new ScheduledJobDeadlineError(jobName, 'shutdown');
  }

  const { shutdownSignal, timeoutMs } = options;
  let rejectStopped!: (error: ScheduledJobDeadlineError) => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStopped = reject;
  });
  const stop = (error: ScheduledJobDeadlineError): void => {
    if (controller.signal.aborted) return;
    controller.abort(error);
    rejectStopped(error);
  };
  const onShutdown = (): void => stop(new ScheduledJobDeadlineError(jobName, 'shutdown'));
  shutdownSignal.addEventListener('abort', onShutdown, { once: true });
  const timer =
    timeoutMs !== undefined && timeoutMs > 0
      ? setTimeout(
          () => stop(new ScheduledJobDeadlineError(jobName, 'timeout', timeoutMs)),
          timeoutMs
        )
      : undefined;
  timer?.unref?.();

  try {
    await Promise.race([handler({ signal: controller.signal }), stopped]);
  } finally {
    if (timer) clearTimeout(timer);
    shutdownSignal.removeEventListener('abort', onShutdown);
  }
}

/**
 * Register all scheduled jobs as BullMQ repeatable job schedulers.
 * BullMQ guarantees single-execution per schedule tick across all instances.
 * Safe to call multiple times (upsertJobScheduler is idempotent).
 */
export async function registerScheduledJobs(): Promise<void> {
  if (!isBullmqCronsEnabled()) {
    // Explicit opt-out (USE_BULLMQ_CRONS=false). The legacy node-cron fallback
    // has been removed, so there is nothing to fall back to — this is a
    // defensive no-op. In the API process, index.ts fails fast on this
    // misconfiguration before we are ever reached.
    log.warn(
      'BullMQ crons explicitly disabled via USE_BULLMQ_CRONS=false — registering no scheduled jobs (node-cron fallback removed)'
    );
    return;
  }

  const connection = createRedisClient('scheduled-tasks-queue');

  scheduledQueue = new Queue(QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      attempts: 1, // Cron jobs should not auto-retry via BullMQ (idempotency varies)
      removeOnComplete: { age: 86_400, count: 1000 },
      removeOnFail: false, // Keep failed jobs for DLQ routing (ADR-003)
    },
  });

  let registered = 0;
  for (const jobDef of SCHEDULED_JOBS) {
    if (jobDef.enabled && !jobDef.enabled()) {
      log.debug({ jobName: jobDef.name }, 'Scheduled job disabled by guard, skipping');
      continue;
    }

    const pattern = jobDef.envOverride
      ? process.env[jobDef.envOverride] || jobDef.pattern
      : jobDef.pattern;

    await scheduledQueue.upsertJobScheduler(
      jobDef.name,
      { pattern },
      {
        name: jobDef.name,
        data: { jobName: jobDef.name },
        opts: {
          attempts: 1,
          ...(jobDef.timeout ? { timeout: jobDef.timeout } : {}),
        },
      }
    );
    registered++;
    log.debug({ jobName: jobDef.name, pattern }, 'Scheduled job registered');
  }

  // Stale-scheduler cleanup (P0.8 follow-up, 2026-08-18): the ttft-probe
  // BullMQ cron was replaced by the in-process per-replica poller
  // (ttft-probe-job.ts), but the repeatable job persisted in Redis and kept
  // firing every 60s to "Unknown scheduled job: ttft-probe" on the worker.
  // upsertJobScheduler never deletes entries removed from SCHEDULED_JOBS, so
  // retire it explicitly here. Keep this list in sync with any future job
  // migrated OFF BullMQ.
  for (const staleName of ['ttft-probe']) {
    try {
      await scheduledQueue.removeJobScheduler(staleName);
      log.info({ jobName: staleName }, 'Removed stale BullMQ job scheduler');
    } catch {
      // Not registered (or already removed) — nothing to do.
    }
  }

  log.info({ registered, total: SCHEDULED_JOBS.length }, 'BullMQ scheduled jobs registered');
}

/**
 * Start the scheduled tasks worker.
 * Should be called from both index.ts (API process) and queue-runner.ts (worker process).
 */
export async function startScheduledTasksWorker(): Promise<void> {
  if (!isBullmqCronsEnabled()) return;
  if (scheduledWorker) return;

  await ensureMetrics();

  const connection = createRedisClient('scheduled-tasks-worker');

  scheduledWorker = new Worker<ScheduledJobData>(
    QUEUE_NAME,
    async (job: Job<ScheduledJobData>) => {
      const jobName = job.data?.jobName;
      if (!jobName || !JOB_HANDLERS[jobName]) {
        throw new Error(`Unknown scheduled job: ${jobName}`);
      }

      const start = Date.now();
      const jobLog = log.child({ jobName, jobId: job.id });
      jobLog.info('Scheduled job starting');

      cronExecutionTotal?.inc({ job_name: jobName, status: 'started' });

      try {
        const handlerFactory = JOB_HANDLERS[jobName];
        const handler = await handlerFactory();
        const jobDef = SCHEDULED_JOBS.find((def) => def.name === jobName);
        await runScheduledJobHandler(jobName, handler, {
          timeoutMs: jobDef?.timeout,
          enforceTimeout: jobDef?.enforceTimeout,
          shutdownSignal: shutdownController.signal,
        });

        const durationS = (Date.now() - start) / 1000;
        cronExecutionDuration?.observe({ job_name: jobName }, durationS);
        cronExecutionTotal?.inc({ job_name: jobName, status: 'completed' });
        jobLog.info({ durationS: durationS.toFixed(2) }, 'Scheduled job completed');
      } catch (err) {
        const durationS = (Date.now() - start) / 1000;
        cronExecutionErrors?.inc({ job_name: jobName });
        cronExecutionTotal?.inc({ job_name: jobName, status: 'failed' });
        jobLog.error({ err, durationS: durationS.toFixed(2) }, 'Scheduled job failed');
        throw err; // Let BullMQ mark as failed → DLQ
      }
    },
    {
      connection,
      concurrency: 3, // Allow up to 3 cron jobs to run in parallel
    }
  );

  // BullMQ erases the Job<TData> generic on the 'failed' event, so we
  // re-narrow to the runtime shape.
  scheduledWorker.on('failed', (job: Job<ScheduledJobData> | undefined, err: Error) => {
    log.error(
      { jobId: job?.id, jobName: job?.data.jobName, err: err.message },
      'Scheduled task failed'
    );
  });

  log.info('Scheduled tasks worker started');
}

/**
 * Graceful shutdown for scheduled tasks infrastructure.
 *
 * Aborts the shutdown signal FIRST: worker.close() waits for every active
 * job, and a job with `enforceTimeout` then fails at once instead of holding
 * the close (and the process) until SIGKILL.
 */
export async function shutdownScheduledTasks(): Promise<void> {
  shutdownController.abort();
  try {
    await closeScheduledTasks();
  } finally {
    shutdownController = new AbortController();
  }
}

async function closeScheduledTasks(): Promise<void> {
  if (scheduledWorker) {
    await scheduledWorker.close();
    scheduledWorker = null;
  }
  if (scheduledQueue) {
    await scheduledQueue.close();
    scheduledQueue = null;
  }
}
