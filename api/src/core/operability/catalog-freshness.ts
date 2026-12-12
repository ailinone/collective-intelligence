// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Catalog freshness (CF1/CF2 — decision brief
 * `reports/sota-decision-brief-catalog-freshness-2026-10-21.md`).
 *
 * Scheduled health probes that fail never reached the health registry:
 * `healthCheck()` implementations only returned `{healthy:false}` (and an
 * error log line), so a provider-side deprecation — the live case being
 * google's `gemini-2.5-flash-lite` 404 "no longer available to new users"
 * (21 error lines/24h in prod, 2026-10-21) — kept its model fully eligible
 * for routing while every probe re-failed forever. Runtime chat errors were
 * already recorded (base-strategy → registry); probe outcomes were the gap.
 *
 * Mode (`CATALOG_FRESHNESS_MODE`, default `off`):
 *  - `off`     — today's behavior, byte for byte.
 *  - `shadow`  — classify the failure, log a `shadow_quarantine` decision
 *                (with successor hint when the provider names one) and
 *                increment `catalog_quarantine_total{outcome="shadow"}`;
 *                the health registry is NOT touched, so routing is
 *                unaffected. Run this for ~1 week and review the logged
 *                decisions before enabling enforce (pattern: ci#756).
 *  - `enforce` — record the probe failure into the ProviderHealthRegistry
 *                (`model_not_found` → 24h TTL exclusion via the existing
 *                `shouldSkipNearZero` hot-path gates; success recordings
 *                let the standard 3-consecutive-successes recovery heal a
 *                healed provider/model automatically, e.g. aiml after a
 *                top-up).
 */
import { logger } from '@/utils/logger';
import { classifyProviderError } from './error-classification';
import { getProviderHealthRegistry } from './provider-health-registry';
import { METRIC_NAMES, incrementCounter } from './metrics';

const log = logger.child({ component: 'catalog-freshness' });

export type CatalogFreshnessMode = 'off' | 'shadow' | 'enforce';

export function getCatalogFreshnessMode(): CatalogFreshnessMode {
  const raw = (process.env.CATALOG_FRESHNESS_MODE || '').trim().toLowerCase();
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

// ─── CF2 — deprecation signal + successor hint ─────────────────────────────

const DEPRECATION_PATTERN =
  /no longer available|is deprecated|has been (?:retired|discontinued)|deprecated for new users/i;

/** Matches "use models/gemini-3.5-flash-lite", "use gemini-3.5-flash-lite",
 * "migrate to X" — the successor model the provider names in the deprecation
 * message, when it names one. */
const SUCCESSOR_HINT_PATTERN =
  /(?:use|migrate to|switch to|instead use|update your code to use)\s+(?:models\/)?`?([a-z0-9][a-z0-9._/:-]*?)(?:\s+for\b|[.,;](?=\s|$)|[.,;]?`(?![a-z0-9._/-])|$)/i;

export interface DeprecationSignal {
  deprecated: boolean;
  successorHint?: string;
}

/** Pure: detects provider-side deprecation wording and the named successor. */
export function extractDeprecationSignal(message: string): DeprecationSignal {
  if (!message || !DEPRECATION_PATTERN.test(message)) return { deprecated: false };
  const match = SUCCESSOR_HINT_PATTERN.exec(message);
  const successorHint = match?.[1]?.trim().replace(/^models\//, '');
  return { deprecated: true, successorHint: successorHint || undefined };
}

// ─── CF1 — probe outcome observation ───────────────────────────────────────

export interface HealthCheckObservation {
  providerId: string;
  /** Scope the failure to one model when the probe exercised a specific one. */
  modelId?: string;
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

function keyFor(obs: HealthCheckObservation): { providerId: string; modelId?: string } {
  return obs.modelId ? { providerId: obs.providerId, modelId: obs.modelId } : { providerId: obs.providerId };
}

/** Probe failures arrive as plain message strings, but classifyProviderError
 * reads the HTTP status off Error-like objects only — without it a textual
 * "[404 Not Found] This model … is no longer available" classifies as generic
 * `degraded` instead of model-scoped `model_not_found`. */
function errorFromMessage(message: string): { message: string; status?: number } {
  const statusMatch = /\[(\d{3})[^\]]*\]|\bHTTP\s*(\d{3})\b/i.exec(message);
  const status = statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : undefined;
  return status ? { message, status } : { message };
}

export function observeHealthCheckOutcome(obs: HealthCheckObservation): void {
  const mode = getCatalogFreshnessMode();
  if (mode === 'off') return;

  if (obs.ok) {
    // Recording successes matters only in enforce: it drives the registry's
    // standard recovery (3 consecutive successes clear a degraded state), so
    // a topped-up or un-deprecated provider/model returns to routing on its
    // own. In shadow the registry must stay untouched.
    if (mode === 'enforce') {
      getProviderHealthRegistry().recordExecution({
        key: keyFor(obs),
        success: true,
        latencyMs: obs.latencyMs,
      });
    }
    return;
  }

  const classification = classifyProviderError(
    obs.error ? errorFromMessage(obs.error) : new Error('unknown health-check failure')
  );
  const deprecation = extractDeprecationSignal(obs.error ?? '');

  if (mode === 'shadow') {
    log.warn(
      {
        decision: 'shadow_quarantine',
        providerId: obs.providerId,
        modelId: obs.modelId,
        errorClass: classification.errorClass,
        healthState: classification.healthState,
        successorHint: deprecation.successorHint,
        latencyMs: obs.latencyMs,
      },
      deprecation.deprecated
        ? 'catalog-freshness: probe failure classified as DEPRECATION (shadow — routing unaffected)'
        : 'catalog-freshness: probe failure would quarantine (shadow — routing unaffected)'
    );
    incrementCounter(METRIC_NAMES.CATALOG_QUARANTINE_TOTAL, {
      providerId: obs.providerId,
      outcome: 'shadow_quarantine',
    });
    return;
  }

  // enforce — record into the registry; the existing hot-path gates
  // (shouldSkipNearZero per candidate) do the actual exclusion.
  getProviderHealthRegistry().recordExecution({
    key: keyFor(obs),
    success: false,
    classification,
    latencyMs: obs.latencyMs,
  });
  if (deprecation.deprecated) {
    log.info(
      {
        decision: 'quarantine',
        providerId: obs.providerId,
        modelId: obs.modelId,
        errorClass: classification.errorClass,
        successorHint: deprecation.successorHint,
      },
      'catalog-freshness: DEPRECATED model/provider quarantined from routing'
    );
  }
}
