// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Live-traffic finding, 2026-11-07: sora-2 / sora-2-pro are correctly
 * tagged `video_generation` in the catalog (a later capability-inference
 * pass adds it from the "sora" keyword), but `metadata.endpoint` was
 * written ONCE at initial discovery time by openai-model-fetcher.ts, which
 * has no video-keyword detection at all and defaults to
 * `chat_completions`. That stale value is never recomputed, so every real
 * `videoGenerate()` call failed `"Model sora-2 is not a video generation
 * model"` despite the model's own capabilities array saying otherwise.
 *
 * Fix: `getModelEndpoint` now checks `capabilities.includes('video_generation')`
 * BEFORE trusting `metadata.endpoint`, so the model's own declared
 * capability wins over a stale discovery-time default.
 */
import { describe, it, expect } from 'vitest';
import { OpenAIAdapter } from '@/providers/openai/openai-adapter';
import type { Model } from '@/types';

function makeSoraModel(): Model {
  return {
    id: 'sora-2',
    name: 'sora-2',
    displayName: 'sora-2',
    provider: 'openai',
    capabilities: ['video_understanding', 'video_generation'],
    contextWindow: 0,
    maxOutputTokens: 0,
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    status: 'active',
    metadata: { endpoint: 'chat_completions' },
  } as unknown as Model;
}

describe('OpenAIAdapter.getModelEndpoint — video_generation precedence', () => {
  it('resolves to "videos" for a model tagged video_generation, even though metadata.endpoint says chat_completions (live bug: sora-2/sora-2-pro)', async () => {
    const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
    const model = makeSoraModel();

    const endpoint = await (
      adapter as unknown as {
        getModelEndpoint(modelId: string, modelObj?: Model): Promise<string>;
      }
    ).getModelEndpoint('sora-2', model);

    expect(endpoint).toBe('videos');
  });

  it('still trusts metadata.endpoint for a model with no video_generation capability (no regression)', async () => {
    const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
    const model = {
      id: 'gpt-5.4',
      name: 'gpt-5.4',
      displayName: 'gpt-5.4',
      provider: 'openai',
      capabilities: ['chat'],
      contextWindow: 0,
      maxOutputTokens: 0,
      inputCostPer1k: 0,
      outputCostPer1k: 0,
      status: 'active',
      metadata: { endpoint: 'responses' },
    } as unknown as Model;

    const endpoint = await (
      adapter as unknown as {
        getModelEndpoint(modelId: string, modelObj?: Model): Promise<string>;
      }
    ).getModelEndpoint('gpt-5.4', model);

    expect(endpoint).toBe('responses');
  });
});
