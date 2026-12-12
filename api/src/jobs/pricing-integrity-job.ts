// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pricing Integrity Job — catalog-wide safeguard against silent pricing
 * corruption (2026-09 remediation).
 *
 * Closes the gap documented in the vertex-ai/openai pricing incidents: this
 * repo had NO automated integrity check on catalog pricing at all — only two
 * narrow per-fetcher unit tests (alibaba, bedrock) with synthetic inputs that
 * never touched the real DB, and openai/vertex-ai had no pricing tests
 * whatsoever. Two concrete bugs shipped to production undetected on the same
 * day because of this gap (see vertex-ai-model-fetcher.ts and
 * openai-model-fetcher.ts for the fixes). This job is the missing safeguard.
 *
 * Four independent checks run on every tick:
 *
 *  1. STALENESS QUARANTINE — a model whose `lastSyncedAt` predates
 *     PRICING_STALENESS_THRESHOLD_MS (or is NULL) has not been reconfirmed by
 *     any live discovery source recently. Its pricing may be correct, or it
 *     may be a "phantom row" for a model the provider delisted long ago whose
 *     wrong price can never self-correct because central-model-discovery-
 *     service's INSERT ... ON CONFLICT only touches rows the provider's
 *     current live listing still returns (see central-model-discovery-service.ts
 *     bulkUpsertModels for the fix that makes `lastSyncedAt` mean something —
 *     before that fix, discovery NEVER wrote it, so every row looked equally
 *     "fresh" or "stale" regardless of reality; that alone was a live bug this
 *     job's threshold depends on). Rather than silently keep trusting an
 *     unconfirmed price, we tag `metadata.pricingSource = 'stale-unverified'`
 *     so downstream cost-accounting/display can flag it. This is additive and
 *     non-destructive: it never changes the price numbers themselves, only
 *     whether they're presented as confirmed.
 *
 *     This is also the mechanism that retroactively closes the two concrete
 *     stale-pricing instances found in the 2026-09 audit (AWS Bedrock's
 *     gpt-oss-120b/gpt-oss-safeguard-120b/nvidia.nemotron-super-3-120b priced
 *     at Anthropic-flagship rates, and ~10 Alibaba qwen rows priced above any
 *     real frontier model): both sets have a `lastSyncedAt` far older than
 *     the threshold (Bedrock: NULL since 2026-05-10), so the very first tick
 *     after this job ships flags them without any separate data migration.
 *
 *  2. CROSS-TIER SANITY — delegates to cross-tier-pricing-check.ts to find any
 *     cheap/fast-tier-named model priced at or above its own family's
 *     flagship price. Violations are logged loudly (not auto-corrected — a
 *     wrong "fix" applied blind is its own risk) so an operator or a follow-up
 *     fetcher fix can act on them.
 *
 *  3. AUTO-DISABLE DELISTED MODELS (2026-09 follow-up) — sweep 1 above is
 *     additive and non-destructive by design: it tags a row, but the model
 *     stays fully selectable forever with a stale price, even for a provider
 *     that stopped listing it months ago. This sweep closes that gap: a model
 *     unconfirmed by ANY discovery source for MODEL_AUTO_DISABLE_THRESHOLD_MS
 *     (default 14 days — deliberately ~4.7x sweep 1's 72h flag threshold, so
 *     an ordinary multi-day provider outage cannot trip this on its own) gets
 *     `status` flipped from 'active' to 'disabled' via a real UPDATE, which
 *     `models.status: { not: 'disabled' }` catalog queries already exclude
 *     everywhere that matters. This is safely reversible: central-model-
 *     discovery-service.ts's write paths (bulkUpsertModels's ON CONFLICT SET
 *     and updateExistingModel's per-field diff) unconditionally set
 *     `status = 'active'` on every successful upsert, so a model this sweep
 *     disables auto-re-enables itself the moment a provider lists it again —
 *     no manual intervention, no separate "undo" code path to keep in sync.
 *     Every disable/re-enable is logged structurally (this file for disable;
 *     central-model-discovery-service.ts for re-enable) so catalog-membership
 *     changes stay auditable. Threshold override: MODEL_AUTO_DISABLE_THRESHOLD_MS.
 *     Kill-switch: MODEL_AUTO_DISABLE_DISABLED.
 *
 *     2026-09-08 INCIDENT + FIX: this sweep mass-disabled 19,875 models
 *     (17% of the catalog) in one run because several discovery sources
 *     (openai-native, anthropic-native, aws-bedrock-hub, orqai-hub,
 *     edenai-hub, ai302-hub, routeway-hub, and more) had zero working
 *     credentials in the process that runs this job — the worker
 *     entrypoint never loaded GCP secrets into process.env (fixed in
 *     workers/queue-runner.ts) — so `last_synced_at` staleness looked
 *     identical to genuine delisting for every model under those
 *     providers. `autoDisableDelistedModels()` now consults
 *     central-model-discovery-service.ts's
 *     `getProvidersWithoutHealthyDiscovery()` circuit breaker and skips
 *     disabling any row whose provider has NO currently-healthy discovery
 *     source, logging loudly (ERROR level) every tick that fires so a
 *     persistently-broken source cannot hide behind the exemption.
 *
 *     2026-09-24 FOLLOW-UP: that breaker only knows providers a complete
 *     discovery round covered in the SAME process, and with the fleet-wide
 *     discovery lease and no boot round on the api the process running this
 *     tick often has no data at all (empty exemption set). The sweep now
 *     requires a fresh verdict (local or published by the fleet on redis-lease,
 *     see discovery-fleet-health.ts) and disables nothing without one.
 *
 *     2026-09-25/26 INCIDENT: this sweep STILL mass-disabled 17,311 models in
 *     one 05:00 UTC tick — 13k+ of them huggingface. Neither breaker fix
 *     above applied: huggingface-hub's discovery WAS completing successfully
 *     (99.7% of its active rows were reconfirmed within the prior 24h,
 *     confirmed by direct query), so it correctly never tripped the "provider
 *     has no healthy discovery source" exemption. The real cause was one
 *     level down, in the fetcher itself: the HF Hub API sorts results by
 *     trendingScore DESC and this fetcher's pagination ALWAYS restarts at
 *     page 1 of that same order — raising `maxModels` (2026-09-08 fix) only
 *     removed a hardcoded 60k ceiling, it did not change that every run
 *     retraces the same head. With ~65 pages to walk and a 120s aggregator
 *     timeout, a slow window or rate-limiting cuts the walk short at roughly
 *     the same page on every run, so the low-trending tail below that point
 *     is structurally never reconfirmed, no matter how many times discovery
 *     retries — indistinguishable from genuine delisting to this sweep's
 *     `last_synced_at` check. Fixed in hf-hub-model-fetcher.ts: pagination
 *     now persists a resume cursor (redis-lease) after every page, so a
 *     truncated run continues past its own cutoff point next time instead of
 *     re-covering the same head forever; the aggregator timeout was also
 *     raised 120s -> 300s to reduce how often truncation happens at all. The
 *     already-disabled rows self-heal via the existing unconditional
 *     re-enable-on-upsert path (central-model-discovery-service.ts) once
 *     discovery actually reaches them again — no separate backfill needed.
 *     Other affected providers from this same tick (orqai, aiml, aihubmix,
 *     nanogpt, and ~15 more, all much smaller shares) were NOT root-caused as
 *     part of this fix — most are `cloud_hub`/native sources with materially
 *     smaller catalogs and different fetch shapes, so the same trending-order
 *     pagination-truncation mechanism does not obviously apply; worth a
 *     separate look if their disabled counts do not shrink after this fix
 *     ships and discovery has had a few days to run.
 *
 *  4. ZERO-PRICE PROVENANCE CLASSIFICATION (2026-10 pricing backfill) — the
 *     catalog has ~70k active rows priced at exactly 0 whose
 *     `metadata.pricingSource` is unset, which read-time provenance (see
 *     services/catalog-effective-cost.ts, Task 1 of the pricing backfill)
 *     cannot distinguish from genuinely free: a huggingface inference row
 *     and an ollama row look identical. This sweep classifies them IN the
 *     DB using the same taxonomy: self-hosted provider →
 *     `metadata.pricingSource = 'genuinely-free'` (PRICING_SOURCE_FREE,
 *     imported from catalog-effective-cost so reader and writer can never
 *     drift), everything else zero-priced without evidence → 'unknown'.
 *     Like sweep 1 it is additive metadata-only: price NUMBERS are never
 *     touched, priced rows are never selected, and rows already carrying a
 *     known tag ('genuinely-free' / 'unknown' / 'stale-unverified') are
 *     left alone, which also makes it idempotent and self-draining — after
 *     the initial backfill tick, only newly-landed untagged rows match.
 *     Unknown classifications are counted per provider and exported as the
 *     ci_pricing_unknown_classified_total counter (ci-metrics.ts).
 *
 * Why a cron and not just a one-time backfill: new rows land wrong tomorrow
 * the same way they did on 2026-09-04 unless something keeps checking. See
 * metadata-backfill-job.ts for the identical idempotent-sweep argument.
 */

import { logger } from '@/utils/logger';
import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import {
  findCrossTierPricingViolations,
  type PricedModel,
  type CrossTierViolation,
} from '@/services/pricing-integrity/cross-tier-pricing-check';
import { getCentralModelDiscoveryService } from '@/services/central-model-discovery-service';
import type { AutoDisableDiscoverySignal } from '@/services/discovery-fleet-health';
import { PRICING_SOURCE_FREE } from '@/services/catalog-effective-cost';
import { getProviderOperabilityHub } from '@/core/provider-operability-hub';
import {
  pricingUnknownClassifiedTotal,
  pricingUnknownStock,
} from '@/observability/ci-metrics';

const log = logger.child({ component: 'pricing-integrity-job' });

const BATCH_SIZE = 500;

/**
 * Staleness threshold, justified against this repo's own discovery cadence
 * (model-discovery-scheduler.ts): `daily-full-discovery` runs once every 24h
 * and is the schedule guaranteed to sweep every provider end-to-end (the
 * 4-hourly schedule is incremental). 3x that interval (72h) gives headroom
 * for a missed run or two from transient provider/API outages — which are
 * common enough to be routine, not exceptional — while still catching a
 * genuinely delisted model within a few days instead of leaving it stale
 * forever, which is what happened before this job existed (Bedrock's
 * affected rows had `last_synced_at` NULL for 4+ months).
 */
export const PRICING_STALENESS_THRESHOLD_MS = 72 * 60 * 60 * 1000;

export function isPricingIntegrityCheckEnabled(): boolean {
  return process.env.PRICING_INTEGRITY_CHECK_DISABLED !== 'true';
}

/**
 * Auto-disable threshold — the point at which "unconfirmed by discovery"
 * stops meaning "flag as unverified" (PRICING_STALENESS_THRESHOLD_MS, 72h)
 * and starts meaning "this provider has very likely delisted the model;
 * stop offering it." Default is deliberately ~4.7x the staleness-flag
 * threshold: a provider would need to be unreachable across roughly TWO FULL
 * WEEKS of daily discovery runs (not just one or two missed cycles, which the
 * 72h flag already tolerates) before this fires, keeping the same kind of
 * transient-outage headroom PRICING_STALENESS_THRESHOLD_MS documents, scaled
 * up for a much higher-consequence action (catalog membership, not just a
 * metadata tag). 14 days is also comfortably shorter than the status quo
 * this closes: the Bedrock/Alibaba phantom rows PRICING_STALENESS_THRESHOLD_MS's
 * own comment describes went unconfirmed for MONTHS with zero enforcement.
 *
 * Env-overridable (MODEL_AUTO_DISABLE_THRESHOLD_MS, milliseconds) so an
 * operator can tune it without a redeploy — e.g. widen it further if a
 * legitimately slow provider trips false positives, or confirm the blast
 * radius with a shorter value in a staging environment first. An invalid or
 * non-positive override falls back to the 14-day default rather than
 * disabling the threshold entirely.
 */
export const MODEL_AUTO_DISABLE_THRESHOLD_MS = (() => {
  const override = Number(process.env.MODEL_AUTO_DISABLE_THRESHOLD_MS);
  const DEFAULT_MS = 14 * 24 * 60 * 60 * 1000;
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_MS;
})();

/**
 * 2026-09-13 INCIDENT + FIX: a bulk data-correction UPDATE (retroactively
 * reversing the 2026-09-08 incident above, plus later false-positive
 * corrections) flipped `status` back to 'active' on ~18,470 rows WITHOUT
 * setting `last_synced_at` — so those rows carried `last_synced_at: NULL`
 * forward. This sweep's own candidate query below matches `last_synced_at IS
 * NULL` unconditionally (no threshold applies to NULL), so any of those rows
 * that ordinary discovery didn't happen to re-touch in the following two days
 * got disabled AGAIN the very next time this sweep's cursor reached them —
 * 13,569 rows, 13,179 of them `huggingface`, all disabled in the single
 * 2026-09-13 05:00 UTC tick. Confirmed 100% correlated: every one of those
 * rows had `metadata.manualReEnabledAt` set and `last_synced_at IS NULL`.
 * This was not a new credential/discovery outage — HF discovery had a clean
 * <7-day `last_synced_at` for every other active row the whole time — it was
 * this sweep faithfully doing exactly what a manual reactivation that skips
 * `last_synced_at` sets it up to do.
 *
 * Fix: a row manually reactivated recently is exempted from THIS sweep for
 * `MODEL_MANUAL_REENABLE_GRACE_MS` after `metadata.manualReEnabledAt`,
 * whether or not `last_synced_at` is null — giving ordinary discovery (or an
 * operator's explicit live-check) a real window to either genuinely
 * reconfirm the row or correct it back to 'disabled' with evidence, instead
 * of this sweep silently redoing that judgment call from a NULL alone. This
 * does not replace fixing the root cause (any future manual reactivation
 * SQL/script MUST set `last_synced_at = now()` at the same time it flips
 * `status`) — it is the row-level analogue of `getProvidersWithoutHealthy
 * Discovery()`'s provider-level circuit breaker, for exactly the failure
 * mode that breaker cannot see (the provider's discovery is healthy; these
 * specific rows just were never individually reconfirmed).
 */
export const MODEL_MANUAL_REENABLE_GRACE_MS = (() => {
  const override = Number(process.env.MODEL_MANUAL_REENABLE_GRACE_MS);
  const DEFAULT_MS = 14 * 24 * 60 * 60 * 1000;
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_MS;
})();

export function isModelAutoDisableEnabled(): boolean {
  return process.env.MODEL_AUTO_DISABLE_DISABLED !== 'true';
}

export interface PricingIntegrityStats {
  staleCandidatesFound: number;
  staleRowsFlagged: number;
  crossTierViolations: number;
  crossTierViolationSamples: CrossTierViolation[];
  autoDisableCandidatesFound: number;
  modelsAutoDisabled: number;
  autoDisableSkippedUnhealthySource: number;
  /** Auto-disable candidates held back because no fresh discovery verdict existed. */
  autoDisableSkippedNoDiscoverySignal: number;
  /** Sweep 4 — zero-price provenance classification results (2026-10 pricing backfill). */
  classifiedPricing: ClassifiedPricingStats;
  elapsedMs: number;
}

const STALE_PRICING_SOURCE = 'stale-unverified';
const AUTO_DISABLE_REASON = 'delisted-unconfirmed';

/**
 * Every pricingSource value the taxonomy already owns. Rows carrying any of
 * these are settled — the classify sweep (sweep 4) must never re-judge them,
 * which is what makes it idempotent and lets sweep 1's 'stale-unverified'
 * verdict win over a blind classification on the same tick.
 */
const KNOWN_PRICING_SOURCES = [PRICING_SOURCE_FREE, 'unknown', STALE_PRICING_SOURCE] as const;

export interface ClassifiedPricingStats {
  found: number;
  classified: number;
  /** Rows tagged 'unknown' in this run, by provider — the counter's source. */
  classifiedUnknownByProvider: Record<string, number>;
}

/**
 * Sweep 1 — quarantine rows discovery hasn't reconfirmed within the
 * staleness threshold. Cursor-paginated on `uid` (the PK) for the same
 * reason as metadata-backfill-job.ts: OFFSET pagination re-scans the batch
 * prefix on every page (O(n^2)), `WHERE uid > $cursor` is an index seek.
 */
async function quarantineStaleModels(): Promise<{ found: number; flagged: number }> {
  const cutoff = new Date(Date.now() - PRICING_STALENESS_THRESHOLD_MS);

  const totalRow = await prisma.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*)::bigint AS count
    FROM models
    WHERE status = 'active'
      AND (last_synced_at IS NULL OR last_synced_at < ${cutoff})
      AND (metadata->>'pricingSource') IS DISTINCT FROM ${STALE_PRICING_SOURCE}
  `;
  const found = Number(totalRow[0]?.count ?? 0n);

  if (found === 0) {
    return { found: 0, flagged: 0 };
  }

  log.warn(
    { found, cutoff: cutoff.toISOString() },
    'Pricing integrity: found models not reconfirmed by discovery within the staleness threshold — quarantining'
  );

  let flagged = 0;
  let cursor: string | null = null;

  // eslint-disable-next-line no-constant-condition -- exits via `break` on empty batch.
  while (true) {
    const batch: Array<{ uid: string; metadata: unknown; id: string; provider_id: string }> =
      await prisma.$queryRawUnsafe(
        `SELECT uid, metadata, id, provider_id
           FROM models
          WHERE status = 'active'
            AND (last_synced_at IS NULL OR last_synced_at < $1)
            AND (metadata->>'pricingSource') IS DISTINCT FROM $2
            ${cursor ? 'AND uid > $3' : ''}
          ORDER BY uid ASC
          LIMIT ${BATCH_SIZE}`,
        ...(cursor ? [cutoff, STALE_PRICING_SOURCE, cursor] : [cutoff, STALE_PRICING_SOURCE])
      );

    if (batch.length === 0) break;

    for (const row of batch) {
      const meta =
        row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
          ? (row.metadata as Record<string, unknown>)
          : {};

      const newMeta: Record<string, unknown> = {
        ...meta,
        pricingSource: STALE_PRICING_SOURCE,
        staleDetectedAt: new Date().toISOString(),
        // Preserve whatever the fetcher originally reported, if any, so a
        // future reconciliation can tell "was never priced" apart from "was
        // priced but discovery stopped confirming it".
        priorPricingSource: meta.pricingSource ?? null,
      };

      try {
        await prisma.model.update({
          where: { uid: row.uid },
          data: { metadata: newMeta as Prisma.InputJsonValue },
        });
        flagged++;
      } catch (error) {
        log.warn(
          { uid: row.uid, id: row.id, providerId: row.provider_id, error },
          'Pricing integrity: failed to quarantine one stale model row'
        );
      }
    }

    cursor = batch[batch.length - 1].uid;
    if (batch.length < BATCH_SIZE) break;
  }

  return { found, flagged };
}

/**
 * Sweep 2 — disables a model that no discovery source has reconfirmed within
 * MODEL_AUTO_DISABLE_THRESHOLD_MS. Real catalog-membership change:
 * `status: 'active' → 'disabled'`. Cursor-paginated on `uid` for the same
 * reason as quarantineStaleModels above (sweep 1).
 *
 * Deliberately independent of the `stale-unverified` metadata tag sweep 1
 * writes: this queries `last_synced_at` directly rather than requiring the
 * tag to be present first, so it cannot be silently skipped by a row whose
 * sweep-1 UPDATE happened to fail on an earlier tick (see the try/catch in
 * quarantineStaleModels above — that failure path already logs a warning,
 * this sweep does not additionally depend on its success).
 *
 * Race guard (2026-09, adversarial-review fix): the candidate SELECT and the
 * per-row disable are two separate round-trips, and `model-discovery-hourly`
 * runs on the SAME `0 * * * *`-aligned tick this daily sweep's 05:00 UTC run
 * lands on — so a row can legitimately be reconfirmed by a live discovery
 * source (bulkUpsertModels/updateExistingModel bump `last_synced_at` and set
 * `status='active'`) in the gap between this sweep's SELECT and its UPDATE
 * for that same row. Unlike sweep 1 (a metadata tag — a stale write there is
 * a harmless, self-correcting label), this sweep's write is a real
 * catalog-membership change, so a stale write here would wrongly disable a
 * model discovery just reconfirmed, leaving it unselectable until the next
 * hourly tick's re-enable. The per-row write below is therefore a
 * conditional `updateMany` that re-asserts `status='active' AND
 * last_synced_at` staleness at write time (not just at SELECT time) and only
 * counts/logs a row as disabled when that guard actually matched — a
 * concurrent reconfirmation makes it match zero rows instead of clobbering
 * the fresh state.
 */
export async function autoDisableDelistedModels(): Promise<{
  found: number;
  disabled: number;
  skippedUnhealthySource: number;
  skippedManualReenableGrace: number;
  /** Candidates left alone because no fresh discovery verdict existed (fail closed). */
  skippedNoDiscoverySignal: number;
}> {
  if (!isModelAutoDisableEnabled()) {
    log.info(
      'MODEL_AUTO_DISABLE_DISABLED=true — skipping delisted-model auto-disable sweep'
    );
    return {
      found: 0,
      disabled: 0,
      skippedUnhealthySource: 0,
      skippedManualReenableGrace: 0,
      skippedNoDiscoverySignal: 0,
    };
  }

  const cutoff = new Date(Date.now() - MODEL_AUTO_DISABLE_THRESHOLD_MS);

  const totalRow = await prisma.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*)::bigint AS count
    FROM models
    WHERE status = 'active'
      AND (last_synced_at IS NULL OR last_synced_at < ${cutoff})
  `;
  const found = Number(totalRow[0]?.count ?? 0n);

  if (found === 0) {
    return {
      found: 0,
      disabled: 0,
      skippedUnhealthySource: 0,
      skippedManualReenableGrace: 0,
      skippedNoDiscoverySignal: 0,
    };
  }

  // Circuit breaker (2026-09-08 incident fix): a provider whose discovery
  // coverage is CURRENTLY fully broken (every covering source reporting
  // zero models, e.g. a credential-loading bug) must not have its entire
  // stale-candidate catalog silently marched to 'disabled' — that conflates
  // "the provider delisted these" with "our pipeline can't see any of this
  // provider's models right now". See central-model-discovery-service.ts's
  // getProvidersWithoutHealthyDiscovery() for the full rationale.
  //
  // Fail CLOSED without a fresh verdict (2026-09-24 review fix): the breaker
  // can only flag providers it has data for, and that data comes from a
  // complete discovery round. This tick runs on whichever process BullMQ
  // picked; with the discovery lease (one round fleet-wide) and no boot
  // round on the api, that process often never ran one, and an empty
  // exemption set used to mean "disable everything stale". The sweep now
  // requires a recent complete round, from this process or published by
  // the fleet (getAutoDisableDiscoverySignal()), and disables NOTHING this
  // tick otherwise. Failing to compute the verdict at all is the same case.
  // A skipped tick only delays a disable by a day; the 72h staleness flag
  // (sweep 1) still applies meanwhile.
  let signal: AutoDisableDiscoverySignal;
  try {
    const discoveryService = await getCentralModelDiscoveryService();
    signal = await discoveryService.getAutoDisableDiscoverySignal();
  } catch (error) {
    signal = {
      trusted: false,
      reason: `could not compute the discovery health verdict: ${
        error instanceof Error ? error.message : String(error)
      }`,
      newestCompletedAt: null,
    };
  }

  if (!signal.trusted) {
    log.error(
      {
        found,
        reason: signal.reason,
        newestCompleteRoundAt: signal.newestCompletedAt?.toISOString() ?? null,
      },
      'Model auto-disable: SKIPPED this tick (fail closed): no recent complete discovery ' +
        'round vouches for provider health, so stale rows cannot be told apart from a ' +
        'discovery outage. If this repeats daily, model discovery itself is not completing.'
    );
    return {
      found,
      disabled: 0,
      skippedUnhealthySource: 0,
      skippedManualReenableGrace: 0,
      skippedNoDiscoverySignal: found,
    };
  }

  const unhealthyProviders = signal.unhealthyProviders;
  log.info(
    {
      basis: signal.basis,
      completeRoundAt: signal.completedAt.toISOString(),
      ageMinutes: Math.round(signal.ageMs / 60_000),
    },
    'Model auto-disable: circuit breaker verdict from a recent complete discovery round'
  );

  if (unhealthyProviders.size > 0) {
    // Loud and ERROR-level on purpose: this exemption existing at all means
    // some provider's discovery is currently blind, and if this keeps firing
    // for the SAME provider across many days it means the underlying source
    // is still broken and needs a real fix — this log line (repeated every
    // tick it applies) is the mechanism that stops the exemption from
    // silently masking a genuinely broken source forever.
    log.error(
      { providers: Array.from(unhealthyProviders) },
      'Model auto-disable: provider(s) have NO currently-healthy discovery source — ' +
        'their stale-candidate rows are EXEMPTED from auto-disable this tick. If this ' +
        'persists across multiple days, the discovery source(s) covering these providers ' +
        'are broken and need investigation, not a permanent exemption.'
    );
  }

  log.warn(
    {
      found,
      cutoff: cutoff.toISOString(),
      thresholdDays: MODEL_AUTO_DISABLE_THRESHOLD_MS / (24 * 60 * 60 * 1000),
    },
    'Model auto-disable: found models unconfirmed by any discovery source past the delisted threshold — disabling'
  );

  let disabled = 0;
  let skippedUnhealthySource = 0;
  let skippedManualReenableGrace = 0;
  let cursor: string | null = null;
  const disabledSample: Array<{
    uid: string;
    id: string;
    providerId: string;
    lastSyncedAt: string | null;
  }> = [];

  // eslint-disable-next-line no-constant-condition -- exits via `break` on empty batch.
  while (true) {
    const batch: Array<{
      uid: string;
      id: string;
      provider_id: string;
      metadata: unknown;
      last_synced_at: Date | null;
    }> = await prisma.$queryRawUnsafe(
      `SELECT uid, id, provider_id, metadata, last_synced_at
         FROM models
        WHERE status = 'active'
          AND (last_synced_at IS NULL OR last_synced_at < $1)
          ${cursor ? 'AND uid > $2' : ''}
        ORDER BY uid ASC
        LIMIT ${BATCH_SIZE}`,
      ...(cursor ? [cutoff, cursor] : [cutoff])
    );

    if (batch.length === 0) break;

    for (const row of batch) {
      if (unhealthyProviders.has(row.provider_id)) {
        skippedUnhealthySource++;
        log.info(
          { uid: row.uid, id: row.id, providerId: row.provider_id },
          'Model auto-disable: skipped — provider has no currently-healthy discovery source ' +
            '(circuit breaker; see the ERROR-level summary log for this tick)'
        );
        continue;
      }

      const meta =
        row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
          ? (row.metadata as Record<string, unknown>)
          : {};

      // Row-level exemption (2026-09-13 incident fix, see the doc comment on
      // MODEL_MANUAL_REENABLE_GRACE_MS above): a row manually reactivated
      // recently gets a grace window before this sweep can re-disable it,
      // even if `last_synced_at` is still null — a real discovery pass or an
      // explicit re-verification gets to make the call, not a bare NULL.
      const manualReEnabledAtRaw = meta.manualReEnabledAt;
      if (typeof manualReEnabledAtRaw === 'string') {
        const manualReEnabledAtMs = Date.parse(manualReEnabledAtRaw);
        if (
          Number.isFinite(manualReEnabledAtMs) &&
          Date.now() - manualReEnabledAtMs < MODEL_MANUAL_REENABLE_GRACE_MS
        ) {
          skippedManualReenableGrace++;
          log.info(
            { uid: row.uid, id: row.id, providerId: row.provider_id, manualReEnabledAtRaw },
            'Model auto-disable: skipped — row was manually reactivated recently, still inside ' +
              'MODEL_MANUAL_REENABLE_GRACE_MS (grace period; see the 2026-09-13 doc comment)'
          );
          continue;
        }
      }

      const lastSyncedAtIso = row.last_synced_at ? row.last_synced_at.toISOString() : null;
      const newMeta: Record<string, unknown> = {
        ...meta,
        autoDisabledReason: AUTO_DISABLE_REASON,
        autoDisabledAt: new Date().toISOString(),
        autoDisabledLastSyncedAt: lastSyncedAtIso,
      };

      try {
        // Conditional write (race guard): re-assert staleness at UPDATE time,
        // not just at SELECT time. If a concurrent discovery run reconfirmed
        // this row (bumped last_synced_at and/or flipped status back to
        // 'active') between our SELECT above and this UPDATE, `count` comes
        // back 0 and we correctly skip disabling a model that is no longer
        // actually stale — see the doc comment above this function.
        const result = await prisma.model.updateMany({
          where: {
            uid: row.uid,
            status: 'active',
            OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: cutoff } }],
          },
          data: {
            status: 'disabled',
            metadata: newMeta as Prisma.InputJsonValue,
            updatedAt: new Date(),
          },
        });

        if (result.count > 0) {
          disabled++;
          if (disabledSample.length < 50) {
            disabledSample.push({
              uid: row.uid,
              id: row.id,
              providerId: row.provider_id,
              lastSyncedAt: lastSyncedAtIso,
            });
          }
          log.warn(
            {
              uid: row.uid,
              id: row.id,
              providerId: row.provider_id,
              lastSyncedAt: lastSyncedAtIso,
              cutoff: cutoff.toISOString(),
            },
            'Model auto-disable: model unconfirmed by discovery past the delisted threshold — status flipped to disabled'
          );
        } else {
          log.info(
            { uid: row.uid, id: row.id, providerId: row.provider_id },
            'Model auto-disable: skipped — row was reconfirmed by discovery between scan and write (race avoided)'
          );
        }
      } catch (error) {
        log.warn(
          { uid: row.uid, id: row.id, providerId: row.provider_id, error },
          'Model auto-disable: failed to disable one delisted model row'
        );
      }
    }

    cursor = batch[batch.length - 1].uid;
    if (batch.length < BATCH_SIZE) break;
  }

  log.warn(
    { found, disabled, skippedUnhealthySource, skippedManualReenableGrace, sample: disabledSample },
    'Model auto-disable sweep complete — see central-model-discovery-service.ts for the matching auto-re-enable path'
  );

  return {
    found,
    disabled,
    skippedUnhealthySource,
    skippedManualReenableGrace,
    skippedNoDiscoverySignal: 0,
  };
}

/**
 * Sweep 3 — cross-tier sanity check across the whole active catalog. Read-only:
 * violations are logged, not auto-corrected.
 */
async function checkCrossTierPricing(): Promise<CrossTierViolation[]> {
  const rows: Array<{
    id: string;
    provider_id: string;
    input_cost_per_1k: Prisma.Decimal;
    output_cost_per_1k: Prisma.Decimal;
  }> = await prisma.$queryRaw`
    SELECT id, provider_id, input_cost_per_1k, output_cost_per_1k
    FROM models
    WHERE status = 'active'
  `;

  const models: PricedModel[] = rows.map((r) => ({
    id: r.id,
    providerId: r.provider_id,
    inputCostPer1M: Number(r.input_cost_per_1k) * 1000,
    outputCostPer1M: Number(r.output_cost_per_1k) * 1000,
  }));

  const violations = findCrossTierPricingViolations(models);

  if (violations.length > 0) {
    log.error(
      {
        violationCount: violations.length,
        // Cap the inline sample so a catalog-wide regression doesn't flood
        // the log line; the full count above is still visible either way.
        sample: violations.slice(0, 20),
      },
      'Pricing integrity: cross-tier violations found — a cheap/fast-tier model is priced at or above its own family flagship price'
    );
  }

  return violations;
}

/**
 * Self-hosted classification with the same fail-safe catalog-effective-cost
 * (Task 1) uses at read time: an unavailable hub must never hand out a
 * "free" verdict — the row falls through to 'unknown', which is billed
 * conservatively, exactly like an unclassified zero price.
 */
function isSelfHostedProviderFailSafe(providerId: string): boolean {
  try {
    return getProviderOperabilityHub().isSelfHostedProvider(providerId);
  } catch {
    return false;
  }
}

/**
 * Sweep 4 — classify zero-priced active rows into the pricing-provenance
 * taxonomy (see the file header, item 4, and services/catalog-effective-
 * cost.ts). Self-hosted provider → 'genuinely-free'; anything else
 * zero-priced without evidence → 'unknown'. Metadata-only and idempotent:
 * priced rows, non-active rows, and rows already carrying a known
 * pricingSource tag are never selected. Cursor-paginated on `uid` for the
 * same reason as quarantineStaleModels (sweep 1); the per-row UPDATE keeps
 * sweep 1's try/catch so one locked row cannot abort the batch.
 *
 * Runs AFTER quarantineStaleModels in the tick, so a zero-priced stale row
 * gets sweep 1's 'stale-unverified' verdict first and is then excluded
 * here by KNOWN_PRICING_SOURCES — staleness is the stronger signal and
 * must not be silently overwritten with a provenance guess.
 */
/**
 * Refresh ci_pricing_unknown_stock from the ACTUAL current stock. Runs on
 * BOTH exits of classifyCatalogPricing — including the found===0 early
 * return, otherwise the gauge would freeze at its last non-zero value
 * precisely when the stock drains to zero (the interesting state).
 */
async function refreshPricingUnknownStockGauge(): Promise<void> {
  pricingUnknownStock.reset();
  const stockRows = await prisma.$queryRaw<Array<{ provider_id: string; n: bigint }>>`
    SELECT provider_id, COUNT(*)::bigint AS n
    FROM models
    WHERE status = 'active'
      AND metadata->>'pricingSource' = 'unknown'
    GROUP BY provider_id
  `;
  for (const row of stockRows) {
    pricingUnknownStock.set({ provider: row.provider_id }, Number(row.n));
  }
}

export async function classifyCatalogPricing(): Promise<ClassifiedPricingStats> {
  const totalRow = await prisma.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*)::bigint AS count
    FROM models
    WHERE status = 'active'
      AND input_cost_per_1k = 0
      AND output_cost_per_1k = 0
      AND (
        (metadata->>'pricingSource') IS NULL
        OR (metadata->>'pricingSource') NOT IN (${KNOWN_PRICING_SOURCES[0]}, ${KNOWN_PRICING_SOURCES[1]}, ${KNOWN_PRICING_SOURCES[2]})
      )
  `;
  const found = Number(totalRow[0]?.count ?? 0n);

  if (found === 0) {
    await refreshPricingUnknownStockGauge();
    return { found: 0, classified: 0, classifiedUnknownByProvider: {} };
  }

  log.warn(
    { found },
    'Pricing integrity: found zero-priced active rows with no pricingSource provenance — classifying (self-hosted → genuinely-free, rest → unknown)'
  );

  let classified = 0;
  let cursor: string | null = null;
  const classifiedUnknownByProvider: Record<string, number> = {};

  // eslint-disable-next-line no-constant-condition -- exits via `break` on empty batch.
  while (true) {
    const batch: Array<{ uid: string; id: string; provider_id: string; metadata: unknown }> =
      await prisma.$queryRawUnsafe(
        `SELECT uid, id, provider_id, metadata
           FROM models
          WHERE status = 'active'
            AND input_cost_per_1k = 0
            AND output_cost_per_1k = 0
            AND ((metadata->>'pricingSource') IS NULL OR (metadata->>'pricingSource') NOT IN ($1, $2, $3))
            ${cursor ? 'AND uid > $4' : ''}
          ORDER BY uid ASC
          LIMIT ${BATCH_SIZE}`,
        ...(cursor
          ? [...KNOWN_PRICING_SOURCES, cursor]
          : [...KNOWN_PRICING_SOURCES])
      );

    if (batch.length === 0) break;

    for (const row of batch) {
      const meta =
        row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
          ? (row.metadata as Record<string, unknown>)
          : {};

      const tag = isSelfHostedProviderFailSafe(row.provider_id)
        ? PRICING_SOURCE_FREE
        : 'unknown';

      const newMeta: Record<string, unknown> = {
        ...meta,
        pricingSource: tag,
        pricingClassifiedAt: new Date().toISOString(),
        // Preserve a pre-existing non-null value (e.g. a legacy fetcher
        // guess outside the taxonomy) so reconciliation can tell what the
        // row claimed before this sweep judged it — same contract as sweep
        // 1's priorPricingSource.
        priorPricingSource: meta.pricingSource ?? null,
      };

      try {
        await prisma.model.update({
          where: { uid: row.uid },
          data: { metadata: newMeta as Prisma.InputJsonValue },
        });
        classified++;
        if (tag === 'unknown') {
          classifiedUnknownByProvider[row.provider_id] =
            (classifiedUnknownByProvider[row.provider_id] ?? 0) + 1;
        }
      } catch (error) {
        log.warn(
          { uid: row.uid, id: row.id, providerId: row.provider_id, error },
          'Pricing integrity: failed to classify one zero-priced model row'
        );
      }
    }

    cursor = batch[batch.length - 1].uid;
    if (batch.length < BATCH_SIZE) break;
  }

  for (const [provider, count] of Object.entries(classifiedUnknownByProvider)) {
    pricingUnknownClassifiedTotal.inc({ provider }, count);
  }

  await refreshPricingUnknownStockGauge();

  log.info(
    {
      found,
      classified,
      unknownProviderCount: Object.keys(classifiedUnknownByProvider).length,
      // Capped inline sample so a catalog-wide first tick doesn't flood the
      // log; the counter carries the full per-provider totals.
      unknownByProviderSample: Object.entries(classifiedUnknownByProvider).slice(0, 20),
    },
    'Pricing integrity: zero-price provenance classification sweep complete'
  );

  return { found, classified, classifiedUnknownByProvider };
}

export async function runPricingIntegrityCheckNow(): Promise<PricingIntegrityStats> {
  const startedAt = Date.now();

  if (!isPricingIntegrityCheckEnabled()) {
    log.info('PRICING_INTEGRITY_CHECK_DISABLED=true — skipping pricing integrity tick');
    return {
      staleCandidatesFound: 0,
      staleRowsFlagged: 0,
      crossTierViolations: 0,
      crossTierViolationSamples: [],
      autoDisableCandidatesFound: 0,
      modelsAutoDisabled: 0,
      autoDisableSkippedUnhealthySource: 0,
      autoDisableSkippedNoDiscoverySignal: 0,
      classifiedPricing: { found: 0, classified: 0, classifiedUnknownByProvider: {} },
      elapsedMs: Date.now() - startedAt,
    };
  }

  const { found, flagged } = await quarantineStaleModels();
  const {
    found: autoDisableFound,
    disabled: autoDisabled,
    skippedUnhealthySource,
    skippedNoDiscoverySignal,
  } = await autoDisableDelistedModels();
  const violations = await checkCrossTierPricing();
  const classifiedPricing = await classifyCatalogPricing();

  const stats: PricingIntegrityStats = {
    staleCandidatesFound: found,
    staleRowsFlagged: flagged,
    crossTierViolations: violations.length,
    crossTierViolationSamples: violations.slice(0, 20),
    autoDisableCandidatesFound: autoDisableFound,
    modelsAutoDisabled: autoDisabled,
    autoDisableSkippedUnhealthySource: skippedUnhealthySource,
    autoDisableSkippedNoDiscoverySignal: skippedNoDiscoverySignal,
    classifiedPricing,
    elapsedMs: Date.now() - startedAt,
  };

  log.info(
    {
      staleCandidatesFound: stats.staleCandidatesFound,
      staleRowsFlagged: stats.staleRowsFlagged,
      crossTierViolations: stats.crossTierViolations,
      autoDisableCandidatesFound: stats.autoDisableCandidatesFound,
      modelsAutoDisabled: stats.modelsAutoDisabled,
      autoDisableSkippedUnhealthySource: stats.autoDisableSkippedUnhealthySource,
      autoDisableSkippedNoDiscoverySignal: stats.autoDisableSkippedNoDiscoverySignal,
      classifiedPricingFound: stats.classifiedPricing.found,
      classifiedPricingClassified: stats.classifiedPricing.classified,
      elapsedMs: stats.elapsedMs,
    },
    'Pricing integrity tick complete'
  );

  return stats;
}
