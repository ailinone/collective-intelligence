// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `models_served` (A10c item 6) carries the same real model identities as
 * `models_used`. With hideModels on it rode the streaming final chunk
 * unredacted until 2026-11 (applyMetadataBranding only knew models_used,
 * resolved_model, fallback_chain and final_decider_*).
 */

import { describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';

vi.mock('@/config', () => ({
  brandingConfig: {
    hideModels: true,
    brandName: 'Ailin¹',
    minimalMetadata: false,
    logDetailedMetadata: false,
  },
}));

import { applyBranding } from '../branding';

function collectiveFinalChunk(): ChatResponse {
  return {
    id: 'chatcmpl-final',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'provider-a/model-x',
    choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop', logprobs: null }],
    ailin_metadata: {
      strategy_used: 'consensus',
      models_used: ['provider-a/model-x', 'provider-b/model-y', 'provider-c/model-z'],
      models_served: ['provider-a/model-x', 'provider-b/model-y', 'provider-c/model-z'],
      model_count: 3,
      aggregation_method: 'synthesis',
    },
  } as unknown as ChatResponse;
}

describe('applyBranding - models_served redaction', () => {
  it('replaces models_served with the brand name exactly like models_used', () => {
    const branded = applyBranding(collectiveFinalChunk());
    const meta = branded.ailin_metadata as Record<string, unknown>;
    expect(meta.models_used).toEqual(['Ailin¹']);
    expect(meta.models_served).toEqual(['Ailin¹']);
    // Strategy and aggregation stay visible (transparency about orchestration).
    expect(meta.strategy_used).toBe('consensus');
    expect(meta.aggregation_method).toBe('synthesis');
    expect(JSON.stringify(branded)).not.toContain('provider-b/model-y');
  });

  it('leaves an absent/empty models_served alone', () => {
    const chunk = collectiveFinalChunk();
    delete (chunk.ailin_metadata as Record<string, unknown>).models_served;
    const branded = applyBranding(chunk);
    expect((branded.ailin_metadata as Record<string, unknown>).models_served).toBeUndefined();
  });

  it('does not mutate the original response', () => {
    const original = collectiveFinalChunk();
    applyBranding(original);
    expect((original.ailin_metadata as Record<string, unknown>).models_served).toEqual([
      'provider-a/model-x',
      'provider-b/model-y',
      'provider-c/model-z',
    ]);
  });
});
