// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaConsensusStrategy: cost provenance. Only provider- or hub-reported
 * generation cost may count as real spend. Costs imputed from a pricing table,
 * a token estimate or a model-family average stay in `totalGenerationCostUsd`
 * but are excluded from `reportedGenerationCostUsd`, and artifacts carry the
 * `cost_source` they were priced with.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OrchestrationContext } from '@/types';
import type {
  ImageResult,
  ImagesOrchestrationService,
} from '@/services/images-orchestration-service';
import { isReportedCostSource, type CostSource } from '@/services/cost-normalization-service';
import { MediaConsensusStrategy } from '../media-consensus-strategy';

const userContext = { requestId: 'r1', models: [] } as unknown as OrchestrationContext;

beforeEach(() => {
  // These cases exercise multi-candidate generation and judging; the best-of-N guard
  // (enforce by default, R0-09) would reduce them to one candidate and no judge. The guard
  // has its own suite (media-consensus-strategy.bestofn-guard.test.ts).
  vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', 'shadow');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function image(cost: number | null | undefined, costSource?: CostSource): ImageResult {
  return {
    images: [{ url: 'https://example.test/a.png' }],
    modelUsed: 'm',
    provider: 'p',
    durationMs: 5,
    ...(cost !== undefined ? { cost } : {}),
    ...(costSource ? { costSource } : {}),
  };
}

async function runWith(results: ImageResult[]) {
  let call = 0;
  const imagesService = {
    generateImages: vi.fn(async () => results[call++ % results.length]!),
  } as unknown as ImagesOrchestrationService;
  const strategy = new MediaConsensusStrategy({ imagesService, candidateCount: results.length });
  return strategy.execute({
    capability: 'image_generation',
    prompt: 'a cat',
    stageName: 'media-plan-turn-0',
    stageIndex: 0,
    userContext,
    requestId: 'r1',
  });
}

describe('isReportedCostSource', () => {
  it.each<[CostSource, boolean]>([
    ['provider_reported', true],
    ['hub_reported', true],
    ['estimated_from_tokens', false],
    ['estimated_from_pricing_table', false],
    ['imputed_from_model_family', false],
    ['genuinely_free', false],
    ['missing', false],
  ])('%s -> %s', (source, expected) => {
    expect(isReportedCostSource(source)).toBe(expected);
  });

  it('treats an unknown provenance as not reported', () => {
    expect(isReportedCostSource(undefined)).toBe(false);
    expect(isReportedCostSource(null)).toBe(false);
  });
});

describe('MediaConsensusStrategy cost provenance', () => {
  it('sums only provider- and hub-reported generation cost into reportedGenerationCostUsd', async () => {
    const result = await runWith([
      image(0.04, 'provider_reported'),
      image(0.01, 'hub_reported'),
      image(0.5, 'imputed_from_model_family'),
      image(0.3, 'estimated_from_tokens'),
      image(0.2, 'estimated_from_pricing_table'),
    ]);

    expect(result.reportedGenerationCostUsd).toBeCloseTo(0.05, 6);
    // The unfiltered total keeps every figure, estimates included.
    expect(result.totalGenerationCostUsd).toBeCloseTo(1.05, 6);
  });

  it('treats a cost with no provenance, or a missing cost, as not reported', async () => {
    const result = await runWith([image(0.3), image(null, 'missing'), image(undefined)]);

    expect(result.reportedGenerationCostUsd).toBe(0);
    expect(result.totalGenerationCostUsd).toBeCloseTo(0.3, 6);
  });

  it('carries cost_source onto the artifact next to cost_usd', async () => {
    const result = await runWith([image(0.04, 'provider_reported')]);

    expect(result.bestArtifact?.cost_usd).toBe(0.04);
    expect(result.bestArtifact?.cost_source).toBe('provider_reported');
  });

  it('leaves cost_source absent when the service reports no cost', async () => {
    const result = await runWith([image(undefined)]);

    expect(result.bestArtifact?.cost_usd).toBeUndefined();
    expect(result.bestArtifact?.cost_source).toBeUndefined();
  });
});
