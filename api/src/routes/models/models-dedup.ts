// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Origin-side catalog dedup for GET /v1/models[,/list] (ci#735).
 *
 * The DB catalog is provider-scoped by construction (`models.uid` =
 * MD5(provider_id ':' model_id)), so the same logical model offered by N
 * providers is N rows — `gpt-5.4-nano` shipped 13× per page in prod
 * (2026-10-03). The chat frontend already dedupes as a palliative (chat#111,
 * after duplicate keyed-each rows blanked the selector); pagination.total
 * still overstated while the origin kept emitting every provider copy.
 *
 * This pass collapses the ranked+filtered entry list to ONE row per
 * equivalence group, keeping the FIRST occurrence in ranked order (the
 * rank sort already decided the best representative). Group membership uses
 * the model-equivalence index canonical key (same key as the equivalent-models
 * grouping, PRs #657/#659) with an exact-id fallback whenever the index is
 * not published yet — so a cold index still fixes the raw duplicate-id case.
 *
 * Members' providers survive as `alsoOfferedBy` on the surviving row (built
 * by the caller via the returned side-channel map — the ranked entries are
 * SHARED, cache-backed objects, so per-request metadata must never be
 * attached to them).
 *
 * Gated by MODELS_CATALOG_DEDUP (default off) because /v1/models is a
 * cross-repo contract surface: flipping it on changes row cardinality for
 * every consumer at once.
 */

import { getModelEquivalenceService } from '@/services/model-equivalence-service';
import { recordCatalogDedupCollapsed } from '@/utils/metrics';
import type { RankedEntry } from './models-list-serialization';

/** Whether the origin-side dedup pass is enabled (MODELS_CATALOG_DEDUP). */
export function resolveCatalogDedupEnabled(): boolean {
  const raw = process.env.MODELS_CATALOG_DEDUP;
  if (!raw) return false;
  return ['1', 'true', 'on', 'enabled'].includes(raw.trim().toLowerCase());
}

export interface CatalogDedupResult {
  /** Deduped entries, preserving the input (ranked) order of survivors. */
  entries: RankedEntry[];
  /** Collapsed providers per surviving entry (excludes the row's own provider; sorted). Singleton rows are absent. */
  alsoOfferedBy: ReadonlyMap<RankedEntry, string[]>;
  /** Rows removed by the pass. */
  collapsedRows: number;
}

/**
 * Collapse duplicate logical-model rows in an already-ranked (and optionally
 * search/endpoint-filtered) entry list, one pass, O(n). `options.keyOf` is
 * injectable for tests; the default resolves through the equivalence service
 * singleton and NEVER throws (a failing/unpublished index degrades to
 * exact-id dedup, which alone fixes the reported ×N-per-page case).
 */
export function dedupRankedEntries(
  entries: readonly RankedEntry[],
  options: { keyOf?: (modelId: string) => string | null } = {}
): CatalogDedupResult {
  const keyOf =
    options.keyOf ??
    ((modelId: string): string | null => {
      try {
        return getModelEquivalenceService().equivalenceKeyOf(modelId);
      } catch {
        return null;
      }
    });

  // The same id repeats across providers — resolve its key once.
  const keyCache = new Map<string, string>();
  const dedupKeyFor = (modelId: string): string => {
    let key = keyCache.get(modelId);
    if (key === undefined) {
      key = keyOf(modelId) ?? modelId;
      keyCache.set(modelId, key);
    }
    return key;
  };

  const survivorByKey = new Map<string, RankedEntry>();
  const providersByKey = new Map<string, Set<string>>();
  const result: RankedEntry[] = [];
  let collapsedRows = 0;

  for (const entry of entries) {
    const key = dedupKeyFor(entry.model.id);
    const survivor = survivorByKey.get(key);
    if (survivor === undefined) {
      survivorByKey.set(key, entry);
      providersByKey.set(key, new Set([entry.model.provider]));
      result.push(entry);
    } else {
      collapsedRows += 1;
      providersByKey.get(key)?.add(entry.model.provider);
    }
  }

  const alsoOfferedBy = new Map<RankedEntry, string[]>();
  if (collapsedRows > 0) {
    for (const [key, entry] of survivorByKey) {
      const providers = providersByKey.get(key);
      if (!providers || providers.size <= 1) continue;
      const others = Array.from(providers)
        .filter((provider) => provider !== entry.model.provider)
        .sort();
      if (others.length > 0) alsoOfferedBy.set(entry, others);
    }
  }

  return { entries: result, alsoOfferedBy, collapsedRows };
}

/** Observability hook: rows collapsed by one request's dedup pass. */
export function noteCatalogDedupCollapsed(collapsedRows: number, path: 'page' | 'stream'): void {
  if (collapsedRows > 0) {
    recordCatalogDedupCollapsed(collapsedRows, path);
  }
}
