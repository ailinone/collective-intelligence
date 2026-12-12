// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Catalog verifier (R1-27).
 *
 * Checks the provider catalog, and a dump of discovered model rows, against the
 * rules a catalog needs to be safe to route and bill on. It states what is wrong;
 * it never fixes a row and never knows a model id, a price or a capability by
 * itself: every fact it compares comes from the catalog, the model rows or the
 * list of retired ids the owner passes in.
 *
 * Provider catalog (static):
 *   duplicate_provider_id         two rows share an id
 *   alias_collision               an alias is another row's id or alias
 *   duplicate_model_id            a pinned list names the same model twice
 *   capability_without_adapter    `supports.x` is true and the row's adapter has no
 *                                 method that serves x
 *   pricing_unknown_enabled       an enabled-by-default chat row has pricingMode 'none':
 *                                 cost routing and budgets are blind for it
 *   retired_model_pinned          a pinned model id is on the owner's retired list
 *   stale_review                  a pinned list was last reviewed too long ago
 *
 * Model rows (a dump of discovery, for example the `models` table):
 *   duplicate_model_row           the same (provider, id) twice
 *   price_missing                 no price on a billable model
 *   price_zero                    a zero price on a model that is not marked free
 *   capability_without_adapter    the row declares a capability its provider's adapter
 *                                 does not implement
 *   retired_model_active          a model past its sunset date, or on the retired list,
 *                                 is still active
 *   deprecated_model_unmarked     a deprecation date is set and the status is not
 *
 * Pure: no I/O, no clock (the date is a parameter), no adapter is built here. The
 * caller resolves which methods an adapter implements.
 */
import type { ProviderCatalogEntry } from './provider-catalog.types';
import { pinnedModelIds } from './provider-catalog.types';

export type CatalogFindingSeverity = 'error' | 'warning';

export type CatalogFindingCode =
  | 'duplicate_provider_id'
  | 'alias_collision'
  | 'duplicate_model_id'
  | 'capability_without_adapter'
  | 'pricing_unknown_enabled'
  | 'retired_model_pinned'
  | 'stale_review'
  | 'duplicate_model_row'
  | 'price_missing'
  | 'price_zero'
  | 'retired_model_active'
  | 'deprecated_model_unmarked';

export interface CatalogFinding {
  readonly code: CatalogFindingCode;
  readonly severity: CatalogFindingSeverity;
  readonly providerId: string;
  readonly modelId?: string;
  readonly message: string;
}

/** The adapter method that serves each provider-level `supports` flag. */
export const SUPPORTS_REQUIRED_METHOD: Readonly<Record<string, string>> = Object.freeze({
  embeddings: 'generateEmbeddings',
  rerank: 'rerank',
  moderation: 'moderate',
  speechToText: 'speechToText',
  textToSpeech: 'textToSpeech',
  imageGeneration: 'imageGenerate',
  imageEditing: 'imageEdit',
  videoGeneration: 'videoGenerate',
});

/** The adapter method that serves a model-level capability, for the capabilities that need one. */
export const CAPABILITY_REQUIRED_METHOD: Readonly<Record<string, string>> = Object.freeze({
  embeddings: 'generateEmbeddings',
  embedding: 'generateEmbeddings',
  reranking: 'rerank',
  moderation: 'moderate',
  speech_to_text: 'speechToText',
  transcription: 'speechToText',
  text_to_speech: 'textToSpeech',
  tts: 'textToSpeech',
  audio_generation: 'textToSpeech',
  image_generation: 'imageGenerate',
  image_editing: 'imageEdit',
  video_generation: 'videoGenerate',
  music_generation: 'generateMusic',
  web_search: 'webSearch',
});

/**
 * The methods an adapter implements (own overrides, not the base class's throwing
 * defaults) for a provider id, or null when the verifier cannot tell. A provider
 * with null is never reported: absence of evidence is not evidence of absence.
 */
export type AdapterMethodsResolver = (providerId: string) => ReadonlySet<string> | null;

export interface CatalogVerifyOptions {
  readonly adapterMethods?: AdapterMethodsResolver;
  /** Model ids the owner knows to be retired, per provider or for any provider (`*`). */
  readonly retiredModelIds?: Readonly<Record<string, readonly string[]>>;
  /** Today, for review age and sunset dates. */
  readonly now: Date;
  /** A pinned list reviewed longer ago than this is reported (default 180). */
  readonly staleAfterDays?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function retiredFor(options: CatalogVerifyOptions, providerId: string): ReadonlySet<string> {
  const map = options.retiredModelIds ?? {};
  return new Set([...(map['*'] ?? []), ...(map[providerId] ?? [])].map((id) => id.toLowerCase()));
}

export function verifyProviderCatalog(
  entries: readonly ProviderCatalogEntry[],
  options: CatalogVerifyOptions
): CatalogFinding[] {
  const findings: CatalogFinding[] = [];
  const add = (f: CatalogFinding): void => {
    findings.push(f);
  };
  const staleMs = (options.staleAfterDays ?? 180) * DAY_MS;

  const idCount = new Map<string, number>();
  for (const e of entries) idCount.set(e.providerId, (idCount.get(e.providerId) ?? 0) + 1);
  for (const [id, n] of idCount) {
    if (n > 1) {
      add({
        code: 'duplicate_provider_id',
        severity: 'error',
        providerId: id,
        message: `${n} catalog rows share the provider id '${id}'.`,
      });
    }
  }

  // An alias that is another row's id (or alias) routes one name to two providers.
  const owners = new Map<string, string>();
  for (const e of entries) owners.set(e.providerId.toLowerCase(), e.providerId);
  for (const e of entries) {
    for (const alias of e.aliases ?? []) {
      const key = alias.toLowerCase();
      const owner = owners.get(key);
      if (owner !== undefined && owner !== e.providerId) {
        add({
          code: 'alias_collision',
          severity: 'error',
          providerId: e.providerId,
          message: `Alias '${alias}' of '${e.providerId}' is already the id or alias of '${owner}'.`,
        });
      } else if (owner === undefined) {
        owners.set(key, e.providerId);
      }
    }
  }

  for (const e of entries) {
    const retired = retiredFor(options, e.providerId);
    const pinned = e.pinnedFallback ? pinnedModelIds(e.pinnedFallback.models) : [];

    const seen = new Set<string>();
    for (const id of pinned) {
      const key = id.toLowerCase();
      if (seen.has(key)) {
        add({
          code: 'duplicate_model_id',
          severity: 'error',
          providerId: e.providerId,
          modelId: id,
          message: `The pinned list of '${e.providerId}' names '${id}' more than once.`,
        });
      }
      seen.add(key);
      if (retired.has(key)) {
        add({
          code: 'retired_model_pinned',
          severity: 'error',
          providerId: e.providerId,
          modelId: id,
          message: `'${id}' is on the retired list and still pinned for '${e.providerId}'.`,
        });
      }
    }

    if (e.pinnedFallback) {
      const reviewed = Date.parse(e.pinnedFallback.lastReviewedAt);
      if (!Number.isFinite(reviewed) || options.now.getTime() - reviewed > staleMs) {
        add({
          code: 'stale_review',
          severity: 'warning',
          providerId: e.providerId,
          message: `The pinned list of '${e.providerId}' was last reviewed ${e.pinnedFallback.lastReviewedAt}.`,
        });
      }
    }

    if (e.enabledByDefault && e.supports.chat === true && e.pricingMode === 'none') {
      add({
        code: 'pricing_unknown_enabled',
        severity: 'warning',
        providerId: e.providerId,
        message: `'${e.providerId}' is enabled by default and serves chat with pricingMode 'none': cost routing and budgets cannot see it.`,
      });
    }

    const methods = options.adapterMethods?.(e.providerId) ?? null;
    if (methods) {
      for (const [flag, method] of Object.entries(SUPPORTS_REQUIRED_METHOD)) {
        if (
          (e.supports as Record<string, boolean | undefined>)[flag] === true &&
          !methods.has(method)
        ) {
          add({
            code: 'capability_without_adapter',
            severity: 'error',
            providerId: e.providerId,
            message: `'${e.providerId}' declares supports.${flag} but its adapter does not implement ${method}().`,
          });
        }
      }
    }
  }
  return findings;
}

/** One discovered model, as a dump of the `models` table or of discovery would give it. */
export interface CatalogModelRow {
  readonly id: string;
  readonly providerId: string;
  /** USD per million tokens. */
  readonly inputCostPer1M?: number | null;
  readonly outputCostPer1M?: number | null;
  /** True for a model that is free on purpose (a zero price is then a fact, not a gap). */
  readonly free?: boolean;
  readonly capabilities?: readonly string[];
  readonly status?: string;
  /** ISO date after which the vendor stops serving the model, when known. */
  readonly sunsetDate?: string | null;
  readonly deprecationDate?: string | null;
}

const INACTIVE_STATUSES = new Set(['deprecated', 'disabled', 'retired', 'inactive', 'sunset']);

export function verifyModelRows(
  rows: readonly CatalogModelRow[],
  options: CatalogVerifyOptions
): CatalogFinding[] {
  const findings: CatalogFinding[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const key = `${row.providerId}\u0000${row.id.toLowerCase()}`;
    if (seen.has(key)) {
      findings.push({
        code: 'duplicate_model_row',
        severity: 'error',
        providerId: row.providerId,
        modelId: row.id,
        message: `'${row.id}' appears more than once for '${row.providerId}'.`,
      });
    }
    seen.add(key);

    const status = (row.status ?? 'active').toLowerCase();
    const active = !INACTIVE_STATUSES.has(status);
    const billable = (row.capabilities ?? []).some((c) =>
      ['chat', 'embeddings', 'embedding', 'reranking', 'completion'].includes(c.toLowerCase())
    );

    if (active && billable && row.free !== true) {
      const input = row.inputCostPer1M;
      const output = row.outputCostPer1M;
      if (input == null || output == null || Number.isNaN(input) || Number.isNaN(output)) {
        findings.push({
          code: 'price_missing',
          severity: 'error',
          providerId: row.providerId,
          modelId: row.id,
          message: `'${row.id}' has no input/output price: a request to it cannot be costed.`,
        });
      } else if (input === 0 || output === 0) {
        findings.push({
          code: 'price_zero',
          severity: 'warning',
          providerId: row.providerId,
          modelId: row.id,
          message: `'${row.id}' has a zero price and is not marked free: zero is read as unknown, never as free.`,
        });
      }
    }

    const methods = options.adapterMethods?.(row.providerId) ?? null;
    if (methods) {
      for (const capability of row.capabilities ?? []) {
        const method = CAPABILITY_REQUIRED_METHOD[capability.toLowerCase()];
        if (method && !methods.has(method)) {
          findings.push({
            code: 'capability_without_adapter',
            severity: 'error',
            providerId: row.providerId,
            modelId: row.id,
            message: `'${row.id}' declares '${capability}' but the adapter of '${row.providerId}' does not implement ${method}().`,
          });
        }
      }
    }

    const retired = retiredFor(options, row.providerId);
    const sunset = row.sunsetDate ? Date.parse(row.sunsetDate) : Number.NaN;
    const pastSunset = Number.isFinite(sunset) && sunset <= options.now.getTime();
    if (active && (pastSunset || retired.has(row.id.toLowerCase()))) {
      findings.push({
        code: 'retired_model_active',
        severity: 'error',
        providerId: row.providerId,
        modelId: row.id,
        message: pastSunset
          ? `'${row.id}' passed its sunset date ${row.sunsetDate} and is still active.`
          : `'${row.id}' is on the retired list and is still active.`,
      });
    } else if (active && row.deprecationDate && !pastSunset) {
      const deprecated = Date.parse(row.deprecationDate);
      if (Number.isFinite(deprecated) && deprecated <= options.now.getTime()) {
        findings.push({
          code: 'deprecated_model_unmarked',
          severity: 'warning',
          providerId: row.providerId,
          modelId: row.id,
          message: `'${row.id}' has been deprecated since ${row.deprecationDate} and is not marked as such.`,
        });
      }
    }
  }
  return findings;
}

/** Plain-text report, errors first, one line per finding. */
export function formatCatalogFindings(findings: readonly CatalogFinding[]): string {
  if (findings.length === 0) return 'No findings.';
  const order = (f: CatalogFinding) => (f.severity === 'error' ? 0 : 1);
  return [...findings]
    .sort((a, b) => order(a) - order(b) || a.providerId.localeCompare(b.providerId))
    .map(
      (f) =>
        `${f.severity.toUpperCase().padEnd(7)} ${f.code.padEnd(28)} ${f.providerId}${f.modelId ? `/${f.modelId}` : ''}: ${f.message}`
    )
    .join('\n');
}
