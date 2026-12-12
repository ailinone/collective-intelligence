// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Where a catalog price came from and whether it is confirmed (R1-07).
 *
 * A price is confirmed when its source is the vendor itself (a price in the provider's own /models
 * response, or the versioned first-party rate card) or the community index fetched from a pinned
 * commit whose hash matched and whose key named this provider's model (not a name-only match that
 * borrows another vendor's price). A heuristic tier table, the generic default, a stale row and a
 * name-only community match are unconfirmed: the number may be right, but nothing says so.
 *
 * The daily price job (jobs/price-refresh-job.ts) writes the result into `metadata.priceProvenance`
 * with the date it checked; a confirmation older than PRICE_CONFIRMATION_MAX_AGE_DAYS (default 7)
 * no longer counts. Rows the job has not visited yet are classified from `metadata.pricingSource`.
 */

type PriceSourceKind =
  | 'provider'
  | 'rate-card'
  | 'community'
  | 'community-name-only'
  | 'heuristic'
  | 'stale'
  | 'free'
  | 'unknown';

export interface PriceProvenance {
  readonly kind: PriceSourceKind;
  /** The source tag (`rate-card:anthropic@2026-11-03`, `community-litellm@<sha>`, `provider`, ...). */
  readonly source: string;
  /** Date the source itself is from, when known (YYYY-MM-DD or ISO). */
  readonly asOf: string | null;
  readonly confirmed: boolean;
  /** When the price job last checked this row (ISO). */
  readonly checkedAt: string | null;
}

/** Tags that the fetchers write for a price they estimated rather than read. */
const HEURISTIC_TAGS: ReadonlySet<string> = new Set([
  'premium-tier',
  'reasoning-tier',
  'fast-tier',
  'specialized-tier',
  'default-fallback',
]);

/** True for a pricingSource tag that marks an estimate (tier keyword, tier table or default). */
export function isHeuristicPricingSource(source: unknown): boolean {
  if (typeof source !== 'string') return false;
  return HEURISTIC_TAGS.has(source) || source.endsWith('-tier-table');
}

export const COMMUNITY_PRICING_SOURCE = 'community-litellm';

/**
 * Providers whose own prices are the community table's unprefixed keys (`gpt-4o`, `claude-...`).
 * For any other provider an unprefixed key is another vendor's price: borrowed, not confirmed.
 */
const UNPREFIXED_KEY_OWNERS: ReadonlySet<string> = new Set(['openai', 'anthropic', 'google', 'mistral', 'deepseek', 'xai', 'cohere']);

/** Whether a community match prices this provider's own route (not a borrowed price). */
export function communityMatchConfirms(providerId: string | undefined, match: unknown): boolean {
  if (match === 'provider-prefixed') return true;
  if (match === 'exact') return providerId !== undefined && UNPREFIXED_KEY_OWNERS.has(providerId);
  return false;
}
const DAY_MS = 24 * 60 * 60 * 1000;

function confirmationMaxAgeDays(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const parsed = Number(env.PRICE_CONFIRMATION_MAX_AGE_DAYS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 7;
}

type TagVerdict = Omit<PriceProvenance, 'checkedAt'>;

const unconfirmed = (kind: PriceSourceKind, source: string): TagVerdict => ({ kind, source, asOf: null, confirmed: false });

function communityVerdict(
  source: string,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  providerId: string | undefined
): TagVerdict {
  const nameOnly = metadata?.pricingMatch === 'name-only';
  const commit = metadata?.pricingSourceCommit;
  const pinned = typeof commit === 'string' && commit.length > 0;
  // Without the provider id (a pool row read alone) an exact match is given the benefit of the
  // doubt; the price job, which knows the provider, decides strictly.
  const ownPrice = providerId === undefined ? !nameOnly : communityMatchConfirms(providerId, metadata?.pricingMatch);
  const fetchedAt = metadata?.pricingSourceFetchedAt;
  return {
    kind: nameOnly ? 'community-name-only' : 'community',
    source,
    asOf: typeof fetchedAt === 'string' ? fetchedAt : null,
    confirmed: pinned && ownPrice,
  };
}

/** The verdict of a priced row whose tag is one of the known non-provider sources, if it is. */
function taggedVerdict(
  source: string,
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  providerId: string | undefined
): TagVerdict | undefined {
  if (source.startsWith('rate-card:')) return { kind: 'rate-card', source, asOf: source.split('@')[1] ?? null, confirmed: true };
  if (source === 'stale-unverified') return unconfirmed('stale', source);
  if (isHeuristicPricingSource(source)) return unconfirmed('heuristic', source);
  if (source.startsWith(COMMUNITY_PRICING_SOURCE)) return communityVerdict(source, metadata, providerId);
  if (source === 'unknown') return unconfirmed('unknown', source);
  return undefined;
}

/** Classifies a row from its pricing tags alone (what discovery wrote). */
export function classifyPricingSource(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  priced: boolean,
  providerId?: string
): TagVerdict {
  const raw = metadata?.pricingSource;
  const source = typeof raw === 'string' ? raw : undefined;
  if (source === 'genuinely-free') return { kind: 'free', source, asOf: null, confirmed: true };
  if (!priced) return unconfirmed('unknown', source ?? 'none');
  const tagged = source === undefined ? undefined : taggedVerdict(source, metadata, providerId);
  // No tag, or a tag that is not an estimate: the provider reported the price.
  return tagged ?? { kind: 'provider', source: source ?? 'provider', asOf: null, confirmed: true };
}

function readStoredProvenance(metadata: Readonly<Record<string, unknown>> | null | undefined): PriceProvenance | undefined {
  const raw = metadata?.priceProvenance;
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.kind !== 'string' || typeof p.confirmed !== 'boolean' || typeof p.source !== 'string') return undefined;
  return {
    kind: p.kind as PriceSourceKind,
    source: p.source,
    asOf: typeof p.asOf === 'string' ? p.asOf : null,
    confirmed: p.confirmed,
    checkedAt: typeof p.checkedAt === 'string' ? p.checkedAt : null,
  };
}

/**
 * Whether a row's price counts as confirmed now: the job's stored verdict while it is fresh,
 * otherwise the classification of its tags (a stale job verdict is not a confirmation).
 */
export function isPriceConfirmed(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  priced: boolean,
  now: number = Date.now(),
  maxAgeDays: number = confirmationMaxAgeDays()
): boolean {
  const stored = readStoredProvenance(metadata);
  if (stored?.checkedAt) {
    const checked = Date.parse(stored.checkedAt);
    if (Number.isFinite(checked) && now - checked <= maxAgeDays * DAY_MS) return stored.confirmed && priced;
    return false;
  }
  return classifyPricingSource(metadata, priced).confirmed;
}
