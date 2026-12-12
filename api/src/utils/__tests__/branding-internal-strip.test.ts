// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0016 — `_internal` never reaches the client boundary.
 *
 * The metadata type documents `_internal` as "Internal tracking (never
 * exposed to client)", yet applyBranding used to stamp it with the REAL
 * model/provider names after redacting `models_used` — so hideModels ON
 * still leaked identity through `ailin_metadata._internal`. This pins the
 * invariant at the single choke point every wire path goes through.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';

const mocks = vi.hoisted(() => ({
  brandingConfig: {
    hideModels: true,
    brandName: 'Ailin¹',
    minimalMetadata: false,
    logDetailedMetadata: false,
  },
}));

vi.mock('@/config', () => ({ brandingConfig: mocks.brandingConfig }));

import { applyBranding } from '../branding';

const baseResponse = (metadata: Record<string, unknown>): ChatResponse =>
  ({
    id: 'chatcmpl-16',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'Ailin1',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'Answer.' },
        finish_reason: 'stop',
      },
    ],
    ailin_metadata: metadata,
  }) as unknown as ChatResponse;

describe('applyBranding — _internal strip (CI-CHAT-0016)', () => {
  it('hideModels ON: real model/provider names appear NOWHERE in the branded output', () => {
    const branded = applyBranding(
      baseResponse({
        strategy_used: 'consensus',
        models_used: ['gpt-x-huge', 'claude-secret-name'],
        resolved_model: 'gpt-x-huge',
        fallback_chain: ['gpt-x-huge', 'claude-secret-name'],
      })
    ) as { ailin_metadata?: Record<string, unknown> };

    const wire = JSON.stringify(branded);
    expect(wire).not.toContain('gpt-x-huge');
    expect(wire).not.toContain('claude-secret-name');
    expect(branded.ailin_metadata?._internal).toBeUndefined();
    expect(branded.ailin_metadata?.models_used).toEqual(['Ailin¹']);
  });

  it('strip is unconditional: a cache-path _internal (cache_layer/cache_latency) is also dropped', () => {
    mocks.brandingConfig.hideModels = false;
    mocks.brandingConfig.minimalMetadata = false;
    try {
      const branded = applyBranding(
        baseResponse({
          strategy_used: 'cache',
          models_used: [],
          cache_hit: true,
          _internal: { cache_layer: 'redis', cache_latency: 3 },
        })
      ) as { ailin_metadata?: Record<string, unknown> };
      expect(branded.ailin_metadata?._internal).toBeUndefined();
      expect(branded.ailin_metadata?.cache_hit).toBe(true);
    } finally {
      mocks.brandingConfig.hideModels = true;
    }
  });

  it('input object is not mutated (branded result is a shallow clone)', () => {
    const metadata = {
      strategy_used: 'consensus',
      models_used: ['gpt-x-huge'],
      _internal: { actual_models: ['gpt-x-huge'] },
    };
    const response = baseResponse(metadata);
    applyBranding(response);
    expect(
      (metadata as { _internal?: unknown })._internal
    ).toBeDefined();
  });
});
