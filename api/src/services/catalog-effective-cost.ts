// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Catalog-level pricing provenance (Fase 1 prerequisite).
 *
 * The catalog has ~70k active rows with price 0 that are NOT free — they
 * generate real debits at their providers (huggingface inference, paid
 * aggregators). The runtime side already normalizes this
 * (cost-normalization-service); this module gives selection/admission the
 * same honesty at catalog read time, WITHOUT rewriting catalog rows.
 *
 * provenance:
 *  - 'priced'         — catalog price > 0, use as-is
 *  - 'genuinely_free' — self-hosted provider OR pricingSource declares free
 *  - 'unknown'        — zero price, no free evidence → conservative estimate
 */
import { getProviderOperabilityHub } from '@/core/provider-operability-hub';
import { DEFAULT_PRICING_PER_1K, matchFamilyPricing } from './cost-normalization-service';

export type CatalogPricingProvenance = 'priced' | 'genuinely_free' | 'unknown';

export interface CatalogEffectiveCost {
  inputPer1k: number;
  outputPer1k: number;
  provenance: CatalogPricingProvenance;
}

export interface CatalogCostModelLike {
  inputCostPer1k: number | { toNumber(): number };
  outputCostPer1k: number | { toNumber(): number };
  id: string;
  providerId: string;
  metadata?: Record<string, unknown> | null;
}

export interface SelfHostedProbe {
  isSelfHosted(providerId: string): boolean;
}

/**
 * Metadata tag declaring a zero-priced catalog row as genuinely free.
 * Shared with the pricing-integrity sweep to avoid drift.
 */
export const PRICING_SOURCE_FREE = 'genuinely-free';

const num = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  // Duck-type Prisma Decimal (and Decimal.js-like) price objects.
  if (v && typeof v === 'object' && typeof (v as { toNumber?: unknown }).toNumber === 'function') {
    const n = (v as { toNumber(): number }).toNumber();
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
};

export function catalogEffectiveCost(
  model: CatalogCostModelLike,
  selfHosted: SelfHostedProbe = defaultProbe
): CatalogEffectiveCost {
  const inRaw = num(model.inputCostPer1k);
  const outRaw = num(model.outputCostPer1k);
  if (inRaw > 0 || outRaw > 0) {
    return { inputPer1k: inRaw, outputPer1k: outRaw, provenance: 'priced' };
  }
  const meta = model.metadata ?? {};
  if (meta.pricingSource === PRICING_SOURCE_FREE || selfHosted.isSelfHosted(model.providerId)) {
    return { inputPer1k: 0, outputPer1k: 0, provenance: 'genuinely_free' };
  }
  const family = matchFamilyPricing(model.id) ?? { family: '_default', ...DEFAULT_PRICING_PER_1K._default };
  return { inputPer1k: family.input, outputPer1k: family.output, provenance: 'unknown' };
}

const defaultProbe: SelfHostedProbe = {
  isSelfHosted: (providerId: string) => {
    try {
      return getProviderOperabilityHub().isSelfHostedProvider(providerId);
    } catch {
      return false; // fail-safe: treat as billable, never as free
    }
  },
};
