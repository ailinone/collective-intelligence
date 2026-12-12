// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { ChatRequest, OrchestrationResult } from '@/types';
import { recordUsageEvents } from '@/services/usage-analytics-service';
import { recordQuotaUsage } from '@/services/quota-service';
import {
  debitChatRequest,
  isWalletTotalOnlyDebitEnabled,
} from '@/services/prepaid-wallet-gate';
import {
  isBillingUsageReportEnabled,
  reportUsageToBilling,
} from '@/services/billing-usage-report-client';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'billing-usage-tracker' });

interface ModelUsageSummary {
  modelId: string;
  modelName: string;
  costUsd?: number;
  durationMs?: number;
  success?: boolean;
  tokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  /**
   * Which leg of the request this model served, when the caller can distinguish
   * them. A handler that pays for a triage/selection fan-out BEFORE it executes
   * lands both legs in the same event — without this an analyst reading `models`
   * sees one entry where several calls were bought. Absent on the default
   * `summarizeModels` path, where every entry is an execution.
   */
  phase?: 'execution' | 'triage';
}

/**
 * Which of the three fan-out legs `trackChatUsage` runs.
 *
 * - `full` (DEFAULT, and what every pre-existing call site gets): wallet debit +
 *   analytics event + quota counter increment. Unchanged behaviour.
 * - `analytics-only`: analytics event ONLY. No `debitChatRequest`, no
 *   `recordQuotaUsage`.
 *
 * `analytics-only` exists because ADDING metering to a route that never had it
 * is not a locally-contained change. `recordQuotaUsage` increments the exact
 * `usage_quotas` columns that `checkQuota` compares, and `/v1/chat/completions`
 * enforces a hard 429 on that result with no feature flag of its own
 * (`chat-routes.ts:798-820`). So metering a previously-uncounted route makes an
 * *untouched, already-enforcing* route start rejecting sooner for any org with
 * an explicitly configured quota. `debitChatRequest` has the same shape of
 * problem for the prepaid wallet: it would make the route a debit site with no
 * matching reserve.
 *
 * `analytics-only` gives the visibility (attributed `chat.completion` events
 * with real cost/token numbers, which is what the revenue hole was about)
 * without moving any counter that something else enforces on. Flipping to
 * `full` is then a deliberate, separately-schedulable act.
 */
export type UsageAccountingMode = 'full' | 'analytics-only';

export interface TrackChatUsageOptions {
  organizationId: string;
  userId?: string;
  requestId: string;
  /**
   * The organization the BILLING side charges when it differs from
   * `organizationId` (per-user ailin-auto billing: the acting user's own
   * org). Routed to `debitChatRequest` and the billing plan-usage report
   * ONLY — analytics, quota counters and the usage event stay keyed on
   * `organizationId`. Absent = billing identity equals `organizationId`.
   */
  billingOrganizationId?: string;
  request: ChatRequest;
  result?: OrchestrationResult;
  cacheHit: boolean;
  strategyOverride?: string;
  totalTokensOverride?: number;
  totalCostOverride?: number;
  modelsOverride?: ModelUsageSummary[];
  /**
   * REAL per-direction token counts for callers that have no per-model
   * breakdown (the /v1/responses, /extended-thinking and /ultra-thinking
   * routes summarize usage without model legs). When present this REPLACES
   * the aggregated model usage for BOTH the prepaid-wallet debit and the
   * billing-profile markup — without it those routes debited 0/0 tokens
   * (totalTokensOverride only feeds the analytics total, never the debit).
   */
  tokenUsageOverride?: { promptTokens: number; completionTokens: number };
  /**
   * The wallet gate's hold for this request. When present the debit SETTLES
   * that exact reservation (releasing the remainder at once) instead of
   * taking the unreserved branch while the hold self-expires at the TTL —
   * available balance stays accurate after every billed request.
   */
  holdId?: string;
  /** Defaults to `full`. See {@link UsageAccountingMode}. */
  accounting?: UsageAccountingMode;
}

export async function trackChatUsage(options: TrackChatUsageOptions): Promise<void> {
  try {
    const models = options.modelsOverride ?? summarizeModels(options.result);
    const tokenUsage = options.tokenUsageOverride
      ? {
          promptTokens: options.tokenUsageOverride.promptTokens,
          completionTokens: options.tokenUsageOverride.completionTokens,
          totalTokens:
            options.tokenUsageOverride.promptTokens + options.tokenUsageOverride.completionTokens,
        }
      : aggregateTokenUsage(models);
    // When the caller supplies REAL per-direction counts, their sum IS the
    // total: letting a disagreeing totalTokensOverride win would put an
    // analytics row at odds with what the wallet ledger just debited (and with
    // the quota counter below, which shares this number). The legacy
    // totalTokensOverride-first precedence only applies when no override was
    // given — the /v1/responses-style call sites pass both, derived from the
    // same usage object, so this only decides the inconsistent edge.
    const totalTokens = normalizeTokens(
      options.tokenUsageOverride
        ? tokenUsage.totalTokens
        : options.totalTokensOverride ?? tokenUsage.totalTokens
    );
    const providerCost = sanitizeCostValue(
      options.totalCostOverride ?? options.result?.totalCost ?? 0
    );
    const billedCost = sanitizeCostValue(
      applyBillingProfile(providerCost, tokenUsage, options.request.ailin_billing)
    );
    const billingApplied = billedCost !== providerCost;

    // Total-only debit (P1-3, wallet review 2026-10-23 — issue #878): usage
    // with NO prompt/completion split used to reach the wallet as 0/0 tokens
    // = $0 debit. When the policy flag is on, CLOSE the hole instead of
    // pinning it:
    //  - WITH a tier carrier: prorate the split 3:1 input:output (industry-
    //    typical ratio; billed at the SAME rate card quoted at gate time, so
    //    the delta vs the true split is bounded by the input/output price
    //    asymmetry over the real total — never worse than pricing the whole
    //    total at the higher rate). Debit-only: analytics/quota keep the real
    //    0/0 + total, the synthetic numbers never leak into counters.
    //  - WITHOUT a carrier (no rate card): forward the sanitized provenance
    //    cost; the gate debits it directly ('cost-override').
    // OFF (default) preserves the historical $0 no-op exactly.
    const totalOnlyDebit =
      isWalletTotalOnlyDebitEnabled() &&
      tokenUsage.promptTokens === 0 &&
      tokenUsage.completionTokens === 0 &&
      totalTokens > 0;
    const WALLET_TOTAL_ONLY_INPUT_SHARE = 0.75;
    const debitPromptTokens = totalOnlyDebit
      ? Math.floor(totalTokens * WALLET_TOTAL_ONLY_INPUT_SHARE)
      : tokenUsage.promptTokens;
    const debitCompletionTokens = totalOnlyDebit
      ? totalTokens - Math.floor(totalTokens * WALLET_TOTAL_ONLY_INPUT_SHARE)
      : tokenUsage.completionTokens;
    const debitChargeOverrideUsd = totalOnlyDebit ? billedCost : undefined;

    const strategy =
      options.result?.strategyUsed ??
      options.strategyOverride ??
      (options.cacheHit ? 'cache' : 'streaming');

    const analyticsOnly = options.accounting === 'analytics-only';
    const billingOrganizationId = options.billingOrganizationId ?? options.organizationId;

    // Billing-side plan usage (ADR-ENTITLEMENTS-CONTRACT "Caminho A"):
    // reports api_requests:+1 to the tenant's Usage counters in billing —
    // the consumption side of the /v1/plans/resolve limits. Dorment until
    // BILLING_USAGE_REPORT_ENABLED=true (never throws; 409/replay is
    // success because idempotency_key IS this requestId).
    const billingUsageReport = isBillingUsageReportEnabled()
      ? reportUsageToBilling(
          billingOrganizationId,
          options.requestId,
          [{ resourceType: 'api_requests', amount: 1 }],
          // The END USER's ci User.id — the account_id the tenant-namespace
          // resolver needs when BILLING_TENANT_MAPPING_ENABLED is on.
          options.userId
        )
      : Promise.resolve();

    await Promise.all([
      billingUsageReport,
      // Prepaid wallet debit on the user's REAL tokens at the tier rate. No-op
      // when the gate flag is off or the model is not a tiered cell. Single
      // chokepoint covering streaming, non-streaming, and cache-hit paths.
      // Charged to billingOrganizationId when set (per-user ailin-auto
      // billing) — the end user's own wallet, not the key principal's.
      analyticsOnly
        ? Promise.resolve()
        : debitChatRequest({
            organizationId: billingOrganizationId,
            request: options.request,
            promptTokens: debitPromptTokens,
            completionTokens: debitCompletionTokens,
            requestId: options.requestId,
            holdId: options.holdId,
            // Same END USER id the plan counter above reports — keeps the
            // wallet mirror on the same tenant-namespace resolution.
            userId: options.userId,
            // Total-only fallback (P1-3/#878): set only when the split above
            // was synthesized; the gate ignores it whenever a rate card exists.
            chargeOverrideUsd: debitChargeOverrideUsd,
            pricingMode: totalOnlyDebit ? 'synthetic-prorate' : undefined,
            // An automatic decision is billed at what really executed.
            realCostUsd: billedCost,
            executedStrategy: options.result?.strategyUsed ?? options.strategyOverride,
          }),
      recordUsageEvents({
        organizationId: options.organizationId,
        events: [
          {
            eventType: 'chat.completion',
            userId: options.userId,
            metadata: {
              request_id: options.requestId,
              model_requested: options.request.model,
              strategy,
              cache_hit: options.cacheHit,
              total_cost_usd: billedCost,
              provider_cost_usd: providerCost,
              billed_cost_usd: billedCost,
              billing_profile_applied: billingApplied,
              billing_alias: options.request.ailin_alias,
              total_tokens: totalTokens,
              prompt_tokens: tokenUsage.promptTokens,
              completion_tokens: tokenUsage.completionTokens,
              models,
              accounting: analyticsOnly ? 'analytics-only' : 'full',
            },
          },
        ],
      }),
      analyticsOnly
        ? Promise.resolve()
        : recordQuotaUsage(options.organizationId, {
            organizationId: options.organizationId,
            userId: options.userId,
            operation: {
              requests: 1,
              tokens: totalTokens,
              cost: billedCost,
            },
          }),
    ]);
  } catch (error) {
    log.error(
      { error, organizationId: options.organizationId, requestId: options.requestId },
      'Failed to track chat usage'
    );
  }
}

function summarizeModels(result?: OrchestrationResult): ModelUsageSummary[] {
  if (!result) {
    return [];
  }

  return result.modelsUsed.map((execution) => ({
    modelId: execution.modelId,
    modelName: execution.modelName,
    costUsd: sanitizeCostValue(execution.cost ?? 0),
    durationMs: execution.durationMs,
    success: execution.success,
    tokens: normalizeTokens(execution.response.usage?.total_tokens ?? 0),
    promptTokens: normalizeTokens(execution.response.usage?.prompt_tokens ?? 0),
    completionTokens: normalizeTokens(execution.response.usage?.completion_tokens ?? 0),
  }));
}

interface AggregatedTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function aggregateTokenUsage(models: ModelUsageSummary[]): AggregatedTokenUsage {
  const promptTokens = models.reduce(
    (total, entry) => total + normalizeTokens(entry.promptTokens ?? 0),
    0
  );
  const completionTokens = models.reduce(
    (total, entry) => total + normalizeTokens(entry.completionTokens ?? 0),
    0
  );
  const fallbackTotalTokens = models.reduce(
    (total, entry) => total + normalizeTokens(entry.tokens ?? 0),
    0
  );
  const totalTokens =
    promptTokens + completionTokens > 0 ? promptTokens + completionTokens : fallbackTotalTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
  };
}

function applyBillingProfile(
  providerCost: number,
  tokenUsage: AggregatedTokenUsage,
  billing: ChatRequest['ailin_billing']
): number {
  if (!billing || billing.enabled === false) {
    return providerCost;
  }

  const totalTokens = tokenUsage.totalTokens;
  const promptShare = totalTokens > 0 ? tokenUsage.promptTokens / totalTokens : 0.5;
  const completionShare = totalTokens > 0 ? tokenUsage.completionTokens / totalTokens : 0.5;

  const baseInputCost = providerCost * promptShare;
  const baseOutputCost = providerCost * completionShare;

  const inputMarkup = sanitizeMultiplier(billing.inputMarkupMultiplier);
  const outputMarkup = sanitizeMultiplier(billing.outputMarkupMultiplier);

  const minInputCost = sanitizeFloorPer1k(billing.minInputCostPer1kUsd, tokenUsage.promptTokens);
  const minOutputCost = sanitizeFloorPer1k(
    billing.minOutputCostPer1kUsd,
    tokenUsage.completionTokens
  );

  let billed =
    Math.max(baseInputCost * inputMarkup, minInputCost) +
    Math.max(baseOutputCost * outputMarkup, minOutputCost);

  billed += sanitizeMoney(billing.flatFeeUsd);
  billed = Math.max(billed, sanitizeMoney(billing.minimumChargeUsd));

  const maximumCharge = sanitizeMoneyOrUndefined(billing.maximumChargeUsd);
  if (maximumCharge !== undefined) {
    billed = Math.min(billed, maximumCharge);
  }

  if (!Number.isFinite(billed) || billed < 0) {
    return providerCost;
  }
  return billed;
}

function sanitizeMultiplier(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 1;
  }
  return value;
}

function sanitizeMoney(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return value;
}

function sanitizeMoneyOrUndefined(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function sanitizeFloorPer1k(per1k: number | undefined, tokens: number): number {
  if (typeof per1k !== 'number' || !Number.isFinite(per1k) || per1k < 0 || tokens <= 0) {
    return 0;
  }
  return (per1k * tokens) / 1000;
}

function normalizeTokens(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.max(0, Math.round(value));
}

function sanitizeCostValue(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Number(value.toFixed(6));
}
