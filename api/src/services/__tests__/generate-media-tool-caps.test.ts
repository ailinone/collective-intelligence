// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `generate_media` tool handler: caps on the arguments a language model can
 * put on the call (candidateCount, duration, model).
 *
 * Mocks at the same boundary as generate-media-tool-media-consensus.test.ts
 * (`MediaConsensusStrategy`) and asserts what the handler hands to
 * `.execute()` and what it returns to the model, per rollout mode:
 *   - shadow (default) and off: byte for byte the previous behavior.
 *   - enforce: values limited, unknown model ignored, notice in the result.
 * The reported-cost contract of the tool is asserted unchanged in enforce.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from 'pino';

const mockExecute = vi.fn();

vi.mock('@/core/orchestration/strategies/media-consensus-strategy', () => {
  class MockMediaConsensusStrategy {
    execute(request: unknown) {
      return mockExecute(request);
    }
  }
  return { MediaConsensusStrategy: MockMediaConsensusStrategy };
});

vi.mock('@/core/orchestration/strategies/media-critics-factory', () => ({
  buildMediaCritics: vi.fn(),
}));

// The catalog read behind the model check. Only `getModelRepository` is
// replaced; the class stays real because the orchestration services construct it.
const mockSearchModelsComplete = vi.fn();
vi.mock('@/services/model-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/model-repository')>()),
  getModelRepository: () => ({ searchModelsComplete: mockSearchModelsComplete }),
}));

import { registerToolsInRegistry } from '../chat-request-processor';
import { toolRegistry } from '@/core/tools/tool-registry';

const MODE_ENV = 'MEDIA_GENERATE_TOOL_CAPS_GUARD_MODE';

function makeLog(): Logger {
  const noop = () => undefined;
  const log = {
    info: vi.fn(noop),
    warn: vi.fn(noop),
    error: vi.fn(noop),
    debug: vi.fn(noop),
    trace: vi.fn(noop),
    fatal: vi.fn(noop),
    child: () => log,
    level: 'info',
  };
  return log as unknown as Logger;
}

async function ensureToolsRegistered(): Promise<void> {
  registerToolsInRegistry();
  await vi.waitFor(() => {
    if (!toolRegistry.isInitialized()) throw new Error('tool registry not yet initialized');
  });
}

const consensusResult = (overrides: Record<string, unknown> = {}) => ({
  bestCandidateIndex: 0,
  bestArtifact: {
    modality: 'video',
    stage_name: 'generate_media_tool',
    stage_index: 0,
    url: 'https://example.com/out.mp4',
    provider: 'test-provider',
    model: 'test-model',
  },
  candidates: [{}, {}],
  totalJudgeCostUsd: 0,
  reportedGenerationCostUsd: 0,
  totalDurationMs: 5,
  degraded: false,
  ...overrides,
});

const run = (args: Record<string, unknown>, callId = 'call_caps') =>
  toolRegistry.execute('generate_media', args, callId, {
    workingDirectory: process.cwd(),
    log: makeLog(),
    organizationId: 'org_1',
    userId: 'user_1',
  });

const lastExecuteRequest = () =>
  mockExecute.mock.calls[mockExecute.mock.calls.length - 1][0] as {
    candidateCount?: number;
    videoOptions?: { model?: string; duration?: number };
    imageOptions?: { model?: string };
  };

const NOTICE_PREFIX = 'Request limits applied:';

describe('generate_media tool caps', () => {
  beforeEach(async () => {
    mockExecute.mockReset();
    mockSearchModelsComplete.mockReset();
    mockSearchModelsComplete.mockResolvedValue([
      { id: 'known-video', name: 'Known Video' },
      { id: 'known-other', name: 'Known Other' },
    ]);
    vi.unstubAllEnvs();
    await ensureToolsRegistered();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('registry schema', () => {
    it('is advertised with the default (enforce) mode: the registration carries the ceilings', () => {
      // Registration shape per mode is covered in generate-media-tool-registration.test.ts.
      const parameters = toolRegistry.get('generate_media')?.parameters as
        | { properties?: { candidateCount?: { maximum?: number }; duration?: { maximum?: number } } }
        | undefined;
      expect(parameters?.properties?.candidateCount?.maximum).toBe(3);
      expect(parameters?.properties?.duration?.maximum).toBe(30);
    });
  });

  describe('shadow (explicit rollback): behaves exactly as before', () => {
    beforeEach(() => {
      vi.stubEnv(MODE_ENV, 'shadow');
    });

    it('forwards an oversized request untouched and adds no notice', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({
        type: 'video',
        prompt: 'a cat',
        candidateCount: 50,
        duration: 600,
        model: 'ghost-model',
      });

      const request = lastExecuteRequest();
      expect(request.candidateCount).toBe(50);
      expect(request.videoOptions?.duration).toBe(600);
      expect(request.videoOptions?.model).toBe('ghost-model');
      expect(result.success).toBe(true);
      expect(JSON.parse(result.output as string)).toEqual({
        url: 'https://example.com/out.mp4',
        provider: 'test-provider',
        model: 'test-model',
        candidateCount: 2,
        degraded: false,
      });
    });

    it('forwards an unknown image model untouched', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      await run({ type: 'image', prompt: 'a bike', candidateCount: 9, model: 'ghost-model' });

      const request = lastExecuteRequest();
      expect(request.candidateCount).toBe(9);
      expect(request.imageOptions?.model).toBe('ghost-model');
    });

    it('does not touch the catalog when no model is supplied', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      await run({ type: 'image', prompt: 'a bike', candidateCount: 9 });

      expect(mockSearchModelsComplete).not.toHaveBeenCalled();
    });

    it('produces the same tool result as off for the same call', async () => {
      const args = { type: 'video', prompt: 'a cat', candidateCount: 50, duration: 600 };

      mockExecute.mockResolvedValueOnce(consensusResult());
      vi.stubEnv(MODE_ENV, 'off');
      const off = await run(args, 'same');

      mockExecute.mockResolvedValueOnce(consensusResult());
      vi.stubEnv(MODE_ENV, 'shadow');
      const shadow = await run(args, 'same');

      expect(shadow).toEqual(off);
    });
  });

  describe('off', () => {
    it('forwards values untouched and never reads the catalog', async () => {
      vi.stubEnv(MODE_ENV, 'off');
      mockExecute.mockResolvedValueOnce(consensusResult());

      await run({ type: 'video', prompt: 'a cat', candidateCount: 50, duration: 600, model: 'x' });

      const request = lastExecuteRequest();
      expect(request.candidateCount).toBe(50);
      expect(request.videoOptions?.duration).toBe(600);
      expect(request.videoOptions?.model).toBe('x');
      expect(mockSearchModelsComplete).not.toHaveBeenCalled();
    });
  });

  describe('enforce', () => {
    beforeEach(() => {
      vi.stubEnv(MODE_ENV, 'enforce');
    });

    it('limits candidateCount and duration and tells the model what was applied', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({
        type: 'video',
        prompt: 'a cat',
        candidateCount: 50,
        duration: 600,
      });

      const request = lastExecuteRequest();
      expect(request.candidateCount).toBe(3);
      expect(request.videoOptions?.duration).toBe(30);
      expect(result.success).toBe(true);
      const output = JSON.parse(result.output as string) as { notice?: string };
      expect(output.notice).toBe(
        'Request limits applied: candidateCount reduced from 50 to 3; duration reduced from 600 to 30 seconds. The result reflects these limits; do not retry with the original request.'
      );
    });

    it('limits the image candidateCount and ignores duration, which images do not use', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({
        type: 'image',
        prompt: 'a bike',
        candidateCount: 8,
        duration: 600,
      });

      const request = lastExecuteRequest();
      expect(request.candidateCount).toBe(3);
      expect(request.imageOptions).toEqual({ model: undefined });
      const output = JSON.parse(result.output as string) as { notice?: string };
      expect(output.notice).toContain('candidateCount reduced from 8 to 3');
      expect(output.notice).not.toContain('duration');
    });

    it('ignores a model that is not in the catalog for the modality, and says so', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({ type: 'video', prompt: 'a cat', model: 'ghost-model' });

      expect(lastExecuteRequest().videoOptions?.model).toBeUndefined();
      expect(mockSearchModelsComplete).toHaveBeenCalledWith({
        capabilities: ['video_generation'],
        status: 'active',
      });
      const output = JSON.parse(result.output as string) as { notice?: string };
      expect(output.notice).toContain('the requested model is not an available video model');
    });

    it('queries the image modality for an image call', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      await run({ type: 'image', prompt: 'a bike', model: 'ghost-model' });

      expect(mockSearchModelsComplete).toHaveBeenCalledWith({
        capabilities: ['image_generation'],
        status: 'active',
      });
      expect(lastExecuteRequest().imageOptions?.model).toBeUndefined();
    });

    it('keeps a model that the catalog resolves for the modality', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({ type: 'video', prompt: 'a cat', model: 'known-video' });

      expect(lastExecuteRequest().videoOptions?.model).toBe('known-video');
      expect(JSON.parse(result.output as string)).not.toHaveProperty('notice');
    });

    it('matches a model by catalog name as well as by id', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      await run({ type: 'video', prompt: 'a cat', model: 'Known Video' });

      expect(lastExecuteRequest().videoOptions?.model).toBe('Known Video');
    });

    it('treats the auto selection keyword as a normal selection without a catalog read', async () => {
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({ type: 'image', prompt: 'a bike', model: 'auto' });

      expect(lastExecuteRequest().imageOptions?.model).toBe('auto');
      expect(mockSearchModelsComplete).not.toHaveBeenCalled();
      expect(JSON.parse(result.output as string)).not.toHaveProperty('notice');
    });

    it('keeps the requested model and still generates when the catalog read fails', async () => {
      mockSearchModelsComplete.mockRejectedValueOnce(new Error('db unavailable'));
      mockExecute.mockResolvedValueOnce(consensusResult());

      const result = await run({
        type: 'video',
        prompt: 'a cat',
        model: 'whatever',
        candidateCount: 50,
      });

      expect(result.success).toBe(true);
      expect(lastExecuteRequest().videoOptions?.model).toBe('whatever');
      expect(lastExecuteRequest().candidateCount).toBe(3);
    });

    it('returns a result identical to shadow when nothing exceeds a limit', async () => {
      const args = {
        type: 'video',
        prompt: 'a cat',
        candidateCount: 2,
        duration: 8,
        model: 'known-video',
      };

      mockExecute.mockResolvedValueOnce(consensusResult());
      const enforce = await run(args, 'same');

      vi.stubEnv(MODE_ENV, 'shadow');
      mockExecute.mockResolvedValueOnce(consensusResult());
      const shadow = await run(args, 'same');

      expect(enforce).toEqual(shadow);
    });

    it('appends the notice to a failure so the model does not repeat the ask', async () => {
      mockExecute.mockResolvedValueOnce(
        consensusResult({ bestArtifact: undefined, bestCandidateIndex: undefined, degraded: true })
      );

      const result = await run({ type: 'image', prompt: 'a bike', candidateCount: 8 });

      expect(result.success).toBe(false);
      expect(result.error).toContain('generate_media: no viable image candidate');
      expect(result.error).toContain(NOTICE_PREFIX);
    });

    it('leaves the reported-cost contract alone: cost is provider-reported spend only', async () => {
      mockExecute.mockResolvedValueOnce(
        consensusResult({
          totalGenerationCostUsd: 0.54,
          reportedGenerationCostUsd: 0.04,
          totalJudgeCostUsd: 0.01,
        })
      );

      const result = await run({ type: 'image', prompt: 'a bike', candidateCount: 8 });

      expect(result.cost).toBeCloseTo(0.05, 6);

      mockExecute.mockResolvedValueOnce(consensusResult({ totalGenerationCostUsd: 0.5 }));
      const unknownCost = await run({ type: 'image', prompt: 'a bike', candidateCount: 8 });
      expect(unknownCost).not.toHaveProperty('cost');
    });
  });
});
