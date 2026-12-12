// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shared modality execution driver (DUP #2 phase 2, 2026-06-11).
 *
 * Owns the `executeWithFallback` call + the unified cost accounting
 * (`computeModalityCost` → llmCostUSD) + the completion log + the error
 * classification (NoFallbackCandidateError → ValidationError; FallbackExhausted
 * → re-thrown 503). Extracted from the byte-identical try/catch in
 * images-orchestration (`runImageOperation`) and moderations-orchestration —
 * verified identical by an adversarial comparison.
 *
 * Callers supply the modality-specific candidate set, capability, and `execute`
 * hook, then map the returned `response` to their OWN result envelope (which
 * differs per modality: images/audio/video/results/...). The driver does NOT
 * build the envelope, so it composes cleanly without inheritance.
 */

import type { Logger } from 'pino';
import type { Model, ModelCapability } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import type { ProviderRegistry } from '@/providers/provider-registry';
import {
  executeWithFallback,
  FallbackExhaustedError,
  NoFallbackCandidateError,
  type CandidateAttempt,
} from '@/core/orchestration/execute-with-fallback';
import { ValidationError } from '@/utils/custom-errors';
import { computeModalityCost } from '@/services/modality-cost';
import type { CostRecord } from '@/services/cost-normalization-service';
import type { ModalityLabel, ModalityUnitQuantity } from '@/observability/ci-metrics';
import {
  isMediaUsageExtractionEnabled,
  recordMediaUsageFromRaw,
} from '@/observability/media-usage-from-raw';

export interface ModalityFallbackArgs<TRaw> {
  capability: ModelCapability | ModelCapability[];
  capabilityLabel: string;
  explicit?: string | null;
  catalog: Model[];
  /** Absolute safety backstop only — see executeWithFallback's doc. Omit to
   *  offer the full catalog; the real search-depth governor is `deadlineMs`. */
  maxCandidates?: number;
  /** Wall-clock search budget (ms) — see executeWithFallback's `deadlineMs`
   *  doc. Callers should pass `resolveFallbackDeadlineMs(strategy, allowFallback)`
   *  instead of a candidate count. */
  deadlineMs?: number;
  registry: ProviderRegistry;
  supportsCapability?: (adapter: ProviderAdapter) => boolean;
  /**
   * See executeWithFallback's `FallbackOptions.execute` doc — the third
   * argument is the absolute wall-clock deadline (epoch ms) for the WHOLE
   * fallback search, forwarded unchanged. Callers whose execution can
   * internally wait/poll (e.g. video) should thread it down so a single
   * slow-failing candidate cannot silently consume the entire search budget
   * (Bug 2 fix, 2026-09-08).
   */
  execute: (model: Model, adapter: ProviderAdapter, ctx: { deadlineAt: number }) => Promise<TRaw>;
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
  requestId: string;
  startTime: number;
  /** Race the top-N candidates (cold-start latency amortization). Passed
   *  through to executeWithFallback; omit for the default sequential behavior. */
  parallelDegree?: number;
  /** Override the default FallbackExhausted handling (which logs + re-throws the
   *  503). Audio uses this to re-package as a deliberate 422 so the gateway does
   *  not retry slow inference. MUST throw (returns `never`); when provided, the
   *  driver does NOT also log/re-throw its default 503. */
  onFallbackExhausted?: (error: FallbackExhaustedError, durationMs: number) => never;
  /** Label for `ci_modality_calls_total` / `ci_modality_units_total`. Omit and
   *  the execution is counted as `unknown`. */
  modality?: ModalityLabel;
  /** Quantities REQUESTED from the provider for this execution (requested, not
   *  necessarily billed), computed from the winning response and model. A throw
   *  here is swallowed: observability must never fail the request. */
  units?: (response: TRaw, model: Model) => ReadonlyArray<ModalityUnitQuantity>;
}

export interface ModalityFallbackResult<TRaw> {
  response: TRaw;
  selectedModel: Model;
  selectedAdapter: ProviderAdapter;
  attempts: CandidateAttempt[];
  durationMs: number;
  /** True when the chosen model was not the first (highest-ranked) candidate. */
  fallbackUsed: boolean;
  cost: CostRecord;
}

export async function runModalityFallback<TRaw>(
  args: ModalityFallbackArgs<TRaw>
): Promise<ModalityFallbackResult<TRaw>> {
  const firstCatalogId = args.catalog[0]?.id;
  try {
    const result = await executeWithFallback<TRaw>({
      capability: args.capability,
      capabilityLabel: args.capabilityLabel,
      explicit: args.explicit ?? null,
      maxCandidates: args.maxCandidates,
      deadlineMs: args.deadlineMs,
      registry: args.registry,
      catalog: args.catalog,
      supportsCapability: args.supportsCapability,
      parallelDegree: args.parallelDegree,
      log: args.log,
      execute: args.execute,
    });

    const durationMs = Date.now() - args.startTime;
    let units: ReadonlyArray<ModalityUnitQuantity> | undefined;
    if (args.units) {
      try {
        units = args.units(result.response, result.selectedModel);
      } catch (unitsError: unknown) {
        args.log.warn(
          { requestId: args.requestId, error: String(unitsError) },
          `${args.capabilityLabel} units computation failed (non-fatal)`
        );
      }
    }
    // COST #6: feed modality cost into the unified accounting (llmCostUSD).
    const cost = computeModalityCost({
      response: result.response,
      model: result.selectedModel,
      provider: result.selectedAdapter.getName().toLowerCase(),
      modality: args.modality,
      units,
    });
    const fallbackUsed = result.selectedModel.id !== firstCatalogId;

    // Media billing audit follow-up, step 3 (2026-11-08): read the provider's
    // OWN reported usage out of its raw response — distinct from `units`
    // above, which is what the request asked for. Observability only, never
    // fed into `cost`. Gated by MEDIA_USAGE_EXTRACTION_MODE (default off):
    // with the flag off, recordMediaUsageFromRaw is not even called, so
    // ci_media_usage_units_total is never touched and `raw` is not read here.
    const mediaUsageFromRaw = isMediaUsageExtractionEnabled()
      ? recordMediaUsageFromRaw({
          provider: result.selectedAdapter.getName().toLowerCase(),
          modality: args.modality,
          raw: (result.response as unknown as { raw?: unknown } | undefined)?.raw,
        })
      : undefined;

    args.log.info(
      {
        requestId: args.requestId,
        selectedModel: result.selectedModel.name,
        durationMs,
        fallbackUsed,
        attempts: result.attempts.length,
        costUsd: cost.normalizedCostUsd,
        costSource: cost.costSource,
        units,
        ...(mediaUsageFromRaw ? { mediaUsageFromRaw } : {}),
      },
      `${args.capabilityLabel} completed`
    );

    return {
      response: result.response,
      selectedModel: result.selectedModel,
      selectedAdapter: result.selectedAdapter,
      attempts: result.attempts,
      durationMs,
      fallbackUsed,
      cost,
    };
  } catch (error: unknown) {
    const durationMs = Date.now() - args.startTime;
    if (error instanceof NoFallbackCandidateError) {
      args.log.warn(
        { requestId: args.requestId, model: args.explicit, message: error.message, durationMs },
        `${args.capabilityLabel} candidate not found`
      );
      // Preserve the route's ValidationError shape for explicit-name miss.
      throw new ValidationError(error.message, error.details);
    }
    if (error instanceof FallbackExhaustedError) {
      // Caller-supplied contract override (e.g. audio's deliberate 422). It must
      // throw, so nothing below runs when provided.
      if (args.onFallbackExhausted) {
        args.onFallbackExhausted(error, durationMs);
      }
      args.log.error(
        { requestId: args.requestId, attempts: error.attempts, durationMs },
        `All ${args.capabilityLabel} providers failed`
      );
      // Re-throw as-is — ApplicationError carries statusCode 503 + attempts.
      throw error;
    }
    args.log.error(
      { requestId: args.requestId, error, durationMs },
      `${args.capabilityLabel} orchestration failed`
    );
    throw error;
  }
}
