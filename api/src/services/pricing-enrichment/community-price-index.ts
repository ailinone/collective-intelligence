// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Live community price index — fallback price source for catalog rows whose
 * provider does not publish a price.
 *
 * Why this exists (2026-10-02 audit): 10,479 of 14,156 active models outside
 * the two open-weight mega-catalogs (74%) were persisted at $0/$0, and the
 * OpenAI rows that did have a price carried a keyword-tier GUESS (gpt-4o at
 * $5/$15; real $2.50/$10 — 70% of the comparable guesses were >25% off).
 * `models.list()`-style endpoints simply do not return prices, and the schema
 * only had input/output columns, so cache and batch pricing was never
 * captured anywhere.
 *
 * The source is the community-maintained LiteLLM price table (public JSON,
 * ~4.5k entries). It is fetched at runtime, cached, and consulted ONLY when
 * the provider supplied no real price (see apply-community-pricing.ts). Nothing
 * about individual models is hardcoded here: the table is data, refreshed on a
 * TTL, and the whole feature fails open (no network, bad JSON, kill switch ->
 * discovery behaves exactly as before).
 *
 * Integrity (R1-07): the table is read from a PINNED commit, never from a
 * moving branch, and the body must hash to the SHA-256 the pin declares
 * (`COMMUNITY_PRICE_INDEX_PIN=<commit sha>:<sha256 of the file>`). A body that
 * does not match is rejected and the last good index stays in use. Without a
 * pin the index is not fetched at all (`COMMUNITY_PRICE_INDEX_PIN_MODE=off`
 * restores the unpinned fetch). A commit of a third-party branch can no longer
 * reprice the catalog by itself.
 *
 * LiteLLM prices are USD per token; the catalog speaks USD per 1M tokens.
 */
import { createHash } from 'node:crypto';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'community-price-index' });

/** Unpinned location, used only with COMMUNITY_PRICE_INDEX_PIN_MODE=off. */
export const DEFAULT_COMMUNITY_PRICE_INDEX_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/** The file at a given commit of the upstream repository. */
export function pinnedCommunityPriceIndexUrl(commit: string): string {
  return `https://raw.githubusercontent.com/BerriAI/litellm/${commit}/model_prices_and_context_window.json`;
}

export interface CommunityPriceIndexPin {
  readonly commit: string;
  readonly sha256: string;
}

/** Parses `<40-hex commit>:<64-hex sha256>`; undefined when absent or malformed. */
export function parseCommunityPriceIndexPin(raw: string | undefined): CommunityPriceIndexPin | undefined {
  if (!raw) return undefined;
  const match = /^([0-9a-f]{40}):([0-9a-f]{64})$/i.exec(raw.trim());
  if (!match) return undefined;
  return { commit: match[1].toLowerCase(), sha256: match[2].toLowerCase() };
}

export function sha256Hex(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

export type CommunityPriceIndexRejection = 'unpinned' | 'malformed_pin' | 'hash_mismatch';
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 30 * 1024 * 1024;

/**
 * No real published API price for token-billed models is known to exceed this
 * (most expensive current output is ~$600/Mtok); anything above it is treated
 * as a unit error in the source rather than a price.
 */
export const MAX_PLAUSIBLE_PER_1M = 1000;

export type CommunityPriceMatch = 'provider-prefixed' | 'exact' | 'name-only';

export interface CommunityPrice {
  inputCostPer1M: number;
  outputCostPer1M: number;
  cacheReadCostPer1M?: number;
  cacheWriteCostPer1M?: number;
  batchInputCostPer1M?: number;
  batchOutputCostPer1M?: number;
  inputCostPer1MAbove200k?: number;
  outputCostPer1MAbove200k?: number;
}

export interface CommunityPriceLookup {
  price: CommunityPrice;
  sourceKey: string;
  match: CommunityPriceMatch;
}

/**
 * Our provider id -> the namespace prefix(es) the community table uses for
 * that provider's hosted copies of a model. Only a key-namespace mapping, not
 * a model list.
 */
const PROVIDER_KEY_PREFIXES: Record<string, string[]> = {
  'aws-bedrock': ['bedrock', 'bedrock_converse'],
  'vertex-ai': ['vertex_ai'],
  google: ['gemini', 'vertex_ai'],
  'gemini-openai': ['gemini'],
  togetherai: ['together_ai'],
  'fireworks-ai': ['fireworks_ai'],
  'cloudflare-workers-ai': ['cloudflare'],
  'github-models': ['github'],
  'digitalocean': ['digitalocean'],
  nvidia: ['nvidia_nim'],
  novita: ['novita'],
  deepinfra: ['deepinfra'],
  openrouter: ['openrouter'],
  groq: ['groq'],
  mistral: ['mistral'],
  xai: ['xai'],
  anthropic: ['anthropic'],
  openai: ['openai'],
  cohere: ['cohere'],
  perplexity: ['perplexity'],
  deepseek: ['deepseek'],
  cerebras: ['cerebras'],
  sambanova: ['sambanova'],
  hyperbolic: ['hyperbolic'],
  moonshot: ['moonshot'],
  voyage: ['voyage'],
  jina: ['jina_ai'],
  replicate: ['replicate'],
  databricks: ['databricks'],
  nscale: ['nscale'],
  friendli: ['friendliai'],
};

interface StoredEntry {
  key: string;
  price: CommunityPrice;
}

function finitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function perMillion(perToken: unknown): number | undefined {
  const value = finitePositive(perToken);
  if (value === undefined) return undefined;
  return Number((value * 1_000_000).toFixed(6));
}

function toCommunityPrice(raw: Record<string, unknown>): CommunityPrice | undefined {
  const input = perMillion(raw.input_cost_per_token);
  const output = perMillion(raw.output_cost_per_token);
  if (input === undefined && output === undefined) return undefined;

  const price: CommunityPrice = {
    inputCostPer1M: input ?? 0,
    outputCostPer1M: output ?? 0,
  };
  if (price.inputCostPer1M > MAX_PLAUSIBLE_PER_1M || price.outputCostPer1M > MAX_PLAUSIBLE_PER_1M) {
    return undefined;
  }

  const extras: Array<[keyof CommunityPrice, number | undefined]> = [
    ['cacheReadCostPer1M', perMillion(raw.cache_read_input_token_cost)],
    ['cacheWriteCostPer1M', perMillion(raw.cache_creation_input_token_cost)],
    ['batchInputCostPer1M', perMillion(raw.input_cost_per_token_batches)],
    ['batchOutputCostPer1M', perMillion(raw.output_cost_per_token_batches)],
    ['inputCostPer1MAbove200k', perMillion(raw.input_cost_per_token_above_200k_tokens)],
    ['outputCostPer1MAbove200k', perMillion(raw.output_cost_per_token_above_200k_tokens)],
  ];
  for (const [field, value] of extras) {
    if (value !== undefined && value <= MAX_PLAUSIBLE_PER_1M) price[field] = value;
  }
  return price;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function lastSegment(name: string): string {
  const parts = name.split('/');
  return parts[parts.length - 1] ?? name;
}

export class CommunityPriceIndex {
  private readonly byKey = new Map<string, StoredEntry>();
  private readonly byLastSegment = new Map<string, StoredEntry>();
  /** Commit the index was read from, when it came from a verified pin. */
  commit: string | undefined;
  /** When the index was fetched (ISO). */
  fetchedAt: string | undefined;

  static fromJson(json: unknown): CommunityPriceIndex {
    const index = new CommunityPriceIndex();
    if (!json || typeof json !== 'object' || Array.isArray(json)) return index;

    const entries = Object.entries(json as Record<string, unknown>)
      .filter(([key, value]) => key !== 'sample_spec' && value && typeof value === 'object')
      // Canonical first-party names ("gpt-4o") before host-namespaced copies
      // ("together_ai/..."), so the name-only fallback prefers them.
      .sort(([a], [b]) => a.split('/').length - b.split('/').length);

    for (const [rawKey, value] of entries) {
      const price = toCommunityPrice(value as Record<string, unknown>);
      if (!price) continue;
      const key = normalizeName(rawKey);
      const stored: StoredEntry = { key: rawKey, price };
      if (!index.byKey.has(key)) index.byKey.set(key, stored);
      const last = lastSegment(key);
      if (!index.byLastSegment.has(last)) index.byLastSegment.set(last, stored);
    }
    return index;
  }

  get size(): number {
    return this.byKey.size;
  }

  lookup(providerId: string, modelName: string): CommunityPriceLookup | undefined {
    const name = normalizeName(modelName);
    if (!name) return undefined;

    for (const prefix of PROVIDER_KEY_PREFIXES[providerId] ?? []) {
      const hit = this.byKey.get(`${prefix}/${name}`);
      if (hit) return { price: hit.price, sourceKey: hit.key, match: 'provider-prefixed' };
    }
    const exact = this.byKey.get(name);
    if (exact) return { price: exact.price, sourceKey: exact.key, match: 'exact' };

    const last = lastSegment(name);
    const byLast = this.byKey.get(last) ?? this.byLastSegment.get(last);
    if (byLast) return { price: byLast.price, sourceKey: byLast.key, match: 'name-only' };
    return undefined;
  }
}

export interface CommunityPriceIndexOptions {
  url?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** `<commit>:<sha256>`; defaults to COMMUNITY_PRICE_INDEX_PIN. */
  pin?: string;
  /** `enforce` (default) or `off`; defaults to COMMUNITY_PRICE_INDEX_PIN_MODE. */
  pinMode?: string;
}

export class CommunityPriceIndexLoader {
  private index: CommunityPriceIndex | undefined;
  private loadedAt = 0;
  private inflight: Promise<CommunityPriceIndex | undefined> | undefined;

  /** Why the last refresh was refused, when it was. */
  lastRejection: CommunityPriceIndexRejection | undefined;

  constructor(private readonly options: CommunityPriceIndexOptions = {}) {}

  private get pinEnforced(): boolean {
    const mode = this.options.pinMode ?? process.env.COMMUNITY_PRICE_INDEX_PIN_MODE ?? 'enforce';
    return mode.trim().toLowerCase() !== 'off';
  }

  private get rawPin(): string | undefined {
    return this.options.pin ?? process.env.COMMUNITY_PRICE_INDEX_PIN;
  }

  private get pin(): CommunityPriceIndexPin | undefined {
    return parseCommunityPriceIndexPin(this.rawPin);
  }

  private get url(): string {
    const explicit = this.options.url ?? process.env.COMMUNITY_PRICE_INDEX_URL;
    if (explicit) return explicit;
    const pin = this.pin;
    return pin ? pinnedCommunityPriceIndexUrl(pin.commit) : DEFAULT_COMMUNITY_PRICE_INDEX_URL;
  }

  /** Refuses to fetch when the pin is required and absent or malformed. */
  private preflight(): CommunityPriceIndexRejection | undefined {
    if (!this.pinEnforced) return undefined;
    if (!this.rawPin) return 'unpinned';
    if (!this.pin) return 'malformed_pin';
    return undefined;
  }

  private get ttlMs(): number {
    const fromEnv = Number(process.env.COMMUNITY_PRICE_INDEX_TTL_MS);
    return this.options.ttlMs ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_TTL_MS);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * The current index, refreshing it when the TTL has elapsed. Never throws:
   * on any failure it keeps serving the last good index (or `undefined` if
   * there never was one), so a GitHub outage cannot affect discovery.
   */
  async get(): Promise<CommunityPriceIndex | undefined> {
    if (this.index && this.now() - this.loadedAt < this.ttlMs) return this.index;
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async refresh(): Promise<CommunityPriceIndex | undefined> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const refused = this.preflight();
    if (refused) {
      if (this.lastRejection !== refused) {
        log.warn(
          { reason: refused },
          'Community price index not fetched: COMMUNITY_PRICE_INDEX_PIN must name a commit and the SHA-256 of the file'
        );
      }
      this.lastRejection = refused;
      this.loadedAt = this.now();
      return this.index;
    }
    try {
      const response = await fetchImpl(this.url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: 'application/json' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) throw new Error(`body too large (${text.length} bytes)`);
      const pin = this.pin;
      if (this.pinEnforced && pin) {
        const actual = sha256Hex(text);
        if (actual !== pin.sha256) {
          this.lastRejection = 'hash_mismatch';
          log.error(
            { commit: pin.commit, expected: pin.sha256, actual },
            'Community price index rejected: the body does not match the pinned SHA-256; the last good index stays in use'
          );
          return this.index;
        }
      }
      const index = CommunityPriceIndex.fromJson(JSON.parse(text));
      if (index.size === 0) throw new Error('index parsed to zero usable entries');
      index.commit = this.pinEnforced && pin ? pin.commit : undefined;
      index.fetchedAt = new Date(this.now()).toISOString();
      this.index = index;
      this.loadedAt = this.now();
      this.lastRejection = undefined;
      log.info({ entries: index.size, commit: index.commit }, 'Community price index refreshed');
    } catch (error) {
      log.warn(
        { err: error instanceof Error ? error.message : String(error), haveStale: Boolean(this.index) },
        'Community price index refresh failed; discovery continues without refreshing it'
      );
    }
    return this.index;
  }
}

let sharedLoader: CommunityPriceIndexLoader | undefined;

/**
 * Process-wide index for discovery. Disabled by COMMUNITY_PRICING_ENRICHMENT_DISABLED
 * (kill switch) and, in unit tests, unless a URL is configured explicitly so no
 * test ever reaches the network by accident.
 */
export async function getCommunityPriceIndex(): Promise<CommunityPriceIndex | undefined> {
  if (process.env.COMMUNITY_PRICING_ENRICHMENT_DISABLED === 'true') return undefined;
  if (process.env.NODE_ENV === 'test' && !process.env.COMMUNITY_PRICE_INDEX_URL) return undefined;
  sharedLoader ??= new CommunityPriceIndexLoader();
  return sharedLoader.get();
}
