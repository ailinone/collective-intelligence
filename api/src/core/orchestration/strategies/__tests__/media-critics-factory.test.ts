// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, vi } from 'vitest';
import {
  buildMediaCritics,
  QUALITY_JUDGING_DISABLED_REASON,
  QUALITY_JUDGING_UNAVAILABLE_REASON,
} from '../media-critics-factory';
import { MEDIA_CRITIC_ROLES } from '../evaluation/media-judge-evaluator.types';
import type { ProviderRegistry } from '@/providers/provider-registry';

function fakeRegistry(): ProviderRegistry {
  return {} as ProviderRegistry;
}

describe('buildMediaCritics', () => {
  it('returns 3 critics (one per MediaCriticRole) when a judge model resolves', async () => {
    const resolveMediaJudgeModelId = vi.fn().mockResolvedValue('vision-judge-model');
    const result = await buildMediaCritics({
      providerRegistry: fakeRegistry(),
      resolveMediaJudgeModelId,
    });

    expect(result.critics).toHaveLength(3);
    expect(result.critics.map((c) => c.role).sort()).toEqual([...MEDIA_CRITIC_ROLES].sort());
    expect(result.qualityJudgingUnavailableReason).toBeUndefined();
    for (const critic of result.critics) {
      expect(critic.evaluator.mode).toBe('llm_judge');
    }
  });

  it('returns empty critics + a labeled reason when no vision-capable judge model resolves', async () => {
    const resolveMediaJudgeModelId = vi.fn().mockResolvedValue(undefined);
    const result = await buildMediaCritics({
      providerRegistry: fakeRegistry(),
      resolveMediaJudgeModelId,
    });

    expect(result.critics).toEqual([]);
    expect(result.qualityJudgingUnavailableReason).toBe(QUALITY_JUDGING_UNAVAILABLE_REASON);
    expect(result.imageEditJudge).toBeUndefined();
  });

  it('degrades gracefully (does not throw) when resolveMediaJudgeModelId rejects', async () => {
    const resolveMediaJudgeModelId = vi.fn().mockRejectedValue(new Error('catalog unavailable'));

    const result = await buildMediaCritics({
      providerRegistry: fakeRegistry(),
      resolveMediaJudgeModelId,
    });

    expect(result.critics).toEqual([]);
    expect(result.qualityJudgingUnavailableReason).toContain(QUALITY_JUDGING_UNAVAILABLE_REASON);
    expect(result.qualityJudgingUnavailableReason).toContain('catalog unavailable');
    expect(result.imageEditJudge).toBeUndefined();
  });

  // Section D (wired 2026-09-27): `imageEditJudge` must be the SAME
  // `spec_compliance` evaluator already present in `critics`, not a second,
  // independently-resolved instance — see media-critics-factory.ts's
  // `imageEditJudge` doc comment for why (one judge-model resolution, reused).
  it('imageEditJudge is the same spec_compliance evaluator instance already in critics, and satisfies ImageEditJudge', async () => {
    const resolveMediaJudgeModelId = vi.fn().mockResolvedValue('vision-judge-model');
    const result = await buildMediaCritics({
      providerRegistry: fakeRegistry(),
      resolveMediaJudgeModelId,
    });

    const specComplianceCritic = result.critics.find((c) => c.role === 'spec_compliance');
    expect(result.imageEditJudge).toBeDefined();
    expect(result.imageEditJudge).toBe(specComplianceCritic?.evaluator);
    expect(typeof result.imageEditJudge?.evaluateImageEdit).toBe('function');
  });

  // The 3 critic roles get distinct eligible judge models instead of all
  // reusing the same one.
  describe('judge model diversification across the 3 critic roles', () => {
    it('assigns a DIFFERENT model to each role when multiple eligible models resolve', async () => {
      const resolveMediaJudgeModelIds = vi
        .fn()
        .mockResolvedValue(['judge-a', 'judge-b', 'judge-c']);
      const result = await buildMediaCritics({
        providerRegistry: fakeRegistry(),
        resolveMediaJudgeModelIds,
      });

      expect(result.critics).toHaveLength(3);
      const assigned = result.critics.map(
        (c) => (c.evaluator as unknown as { config: { judgeModelId: string } }).config.judgeModelId
      );
      expect(new Set(assigned).size).toBe(3);
      expect(assigned.sort()).toEqual(['judge-a', 'judge-b', 'judge-c']);
      expect(resolveMediaJudgeModelIds).toHaveBeenCalledWith(expect.anything(), 3);
    });

    it('reuses the SAME model for all 3 roles when only one is eligible (previous behavior preserved)', async () => {
      const resolveMediaJudgeModelIds = vi.fn().mockResolvedValue(['solo-judge']);
      const result = await buildMediaCritics({
        providerRegistry: fakeRegistry(),
        resolveMediaJudgeModelIds,
      });

      expect(result.critics).toHaveLength(3);
      const assigned = result.critics.map(
        (c) => (c.evaluator as unknown as { config: { judgeModelId: string } }).config.judgeModelId
      );
      expect(assigned).toEqual(['solo-judge', 'solo-judge', 'solo-judge']);
    });

    it('degrades gracefully (no critics) when the plural resolver returns an empty array', async () => {
      const resolveMediaJudgeModelIds = vi.fn().mockResolvedValue([]);
      const result = await buildMediaCritics({
        providerRegistry: fakeRegistry(),
        resolveMediaJudgeModelIds,
      });

      expect(result.critics).toEqual([]);
      expect(result.qualityJudgingUnavailableReason).toBe(QUALITY_JUDGING_UNAVAILABLE_REASON);
      expect(result.imageEditJudge).toBeUndefined();
    });

    it('degrades gracefully (does not throw) when the plural resolver rejects', async () => {
      const resolveMediaJudgeModelIds = vi
        .fn()
        .mockRejectedValue(new Error('all providers unhealthy'));
      const result = await buildMediaCritics({
        providerRegistry: fakeRegistry(),
        resolveMediaJudgeModelIds,
      });

      expect(result.critics).toEqual([]);
      expect(result.qualityJudgingUnavailableReason).toContain(QUALITY_JUDGING_UNAVAILABLE_REASON);
      expect(result.qualityJudgingUnavailableReason).toContain('all providers unhealthy');
      expect(result.imageEditJudge).toBeUndefined();
    });

    it('prefers resolveMediaJudgeModelIds over resolveMediaJudgeModelId when both are supplied', async () => {
      const resolveMediaJudgeModelId = vi.fn().mockResolvedValue('should-not-be-used');
      const resolveMediaJudgeModelIds = vi.fn().mockResolvedValue(['judge-a', 'judge-b']);

      const result = await buildMediaCritics({
        providerRegistry: fakeRegistry(),
        resolveMediaJudgeModelId,
        resolveMediaJudgeModelIds,
      });

      expect(resolveMediaJudgeModelId).not.toHaveBeenCalled();
      const assigned = result.critics.map(
        (c) => (c.evaluator as unknown as { config: { judgeModelId: string } }).config.judgeModelId
      );
      expect(assigned.every((id) => id === 'judge-a' || id === 'judge-b')).toBe(true);
      expect(new Set(assigned).size).toBe(2);
    });
  });
});

describe('QUALITY_JUDGING_DISABLED_REASON', () => {
  it('is distinct from the no-judge-model reason and names the config switch', () => {
    expect(QUALITY_JUDGING_DISABLED_REASON).not.toBe(QUALITY_JUDGING_UNAVAILABLE_REASON);
    expect(QUALITY_JUDGING_DISABLED_REASON).toContain('judgeEnabled');
  });
});
