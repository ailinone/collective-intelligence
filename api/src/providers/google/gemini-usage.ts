// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { Usage } from '@/types';

/**
 * The token classes of a Gemini usage (R1-06): `promptTokenCount` includes the tokens served from
 * the context cache (`cachedContentTokenCount`), and the thinking tokens (`thoughtsTokenCount`) are
 * already counted in the completion above.
 */
export function geminiUsageDetails(meta: unknown): Pick<Usage, 'prompt_tokens_details' | 'completion_tokens_details'> {
  if (!meta || typeof meta !== 'object') return {};
  const m = meta as { cachedContentTokenCount?: unknown; thoughtsTokenCount?: unknown };
  const positive = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  const cached = positive(m.cachedContentTokenCount);
  const thoughts = positive(m.thoughtsTokenCount);
  return {
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(thoughts !== undefined ? { completion_tokens_details: { reasoning_tokens: thoughts } } : {}),
  };
}
