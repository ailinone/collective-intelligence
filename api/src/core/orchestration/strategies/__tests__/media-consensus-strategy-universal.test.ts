// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaConsensusStrategy — universal-planner executors (audio/music/file).
 * All services are fakes injected via constructor DI; no provider, DB or
 * ffmpeg dependency (audio probes degrade to `skipped_unavailable` on hosts
 * without the toolkit — asserted explicitly, never a failure).
 */
import { describe, it, expect, vi } from 'vitest';
import type { OrchestrationContext } from '@/types';
import { MediaConsensusStrategy } from '../media-consensus-strategy';

const userContext: OrchestrationContext = {
  requestId: 'req-universal',
  organizationId: 'org-1',
  userId: 'user-1',
} as unknown as OrchestrationContext;

const baseRequest = {
  stageName: 'media-plan-turn-0',
  stageIndex: 0,
  userContext,
  requestId: 'req-universal',
};

function makeFakeStorage(overrides: Partial<{ failStore: boolean }> = {}) {
  return {
    generateFile: vi.fn(async (options: { format: string; prompt: string }) => ({
      buffer: Buffer.from(`rendered:${options.format}:${options.prompt.slice(0, 10)}`, 'utf8'),
      filename: `out.${options.format}`,
      mimeType: `application/x-${options.format}`,
      model: 'chat-model-x',
    })),
    storeArtifact: vi.fn(async () => {
      if (overrides.failStore) throw new Error('bucket not configured');
      return { url: 'https://files.example.test/signed/abc', fileId: 'file-1', expiresAt: 9 };
    }),
  };
}

describe('audio_generation (TTS executor)', () => {
  it('runs exactly ONE candidate and promotes bytes to a signed URL', async () => {
    const audioService = {
      synthesizeSpeech: vi.fn(async () => ({
        audioBuffer: Buffer.from('fake-wav-bytes'),
        modelUsed: 'tts-1',
        provider: 'prov',
        format: 'mp3',
      })),
    };
    const fileInvoker = makeFakeStorage();
    const strategy = new MediaConsensusStrategy({ audioService, fileInvoker });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'audio_generation',
      prompt: 'read this aloud',
      constraints: { format: 'mp3', voice: 'alloy' },
    });

    expect(audioService.synthesizeSpeech).toHaveBeenCalledTimes(1);
    const call = audioService.synthesizeSpeech.mock.calls[0][0];
    expect(call.voice).toBe('alloy');
    expect(call.format).toBe('mp3');
    expect(fileInvoker.storeArtifact).toHaveBeenCalledTimes(1);
    expect(result.bestArtifact?.modality).toBe('audio');
    expect(result.bestArtifact?.url).toBe('https://files.example.test/signed/abc');
    expect(result.qualityJudgingUnavailableReason).toBe('no_judge_for_modality:audio_generation');
    // No critic exists for audio — total judge cost stays zero even if
    // critics were wired.
    expect(result.totalJudgeCostUsd).toBe(0);
  });

  it('falls back to inline bytes when storage fails (graceful, not a crash)', async () => {
    const audioService = {
      synthesizeSpeech: vi.fn(async () => ({
        audioBuffer: Buffer.from('fake-wav-bytes'),
        modelUsed: 'tts-1',
        provider: 'prov',
        format: 'wav',
      })),
    };
    const strategy = new MediaConsensusStrategy({
      audioService,
      fileInvoker: makeFakeStorage({ failStore: true }),
    });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'audio_generation',
      prompt: 'read this aloud',
    });

    expect(result.bestArtifact?.b64_json).toBe(Buffer.from('fake-wav-bytes').toString('base64'));
    expect(result.bestArtifact?.url).toBeUndefined();
  });

  it('throws a clear preflight error when the executor is not injected', async () => {
    const strategy = new MediaConsensusStrategy({});
    await expect(
      strategy.execute({ ...baseRequest, capability: 'audio_generation', prompt: 'p' })
    ).rejects.toThrow(/audioService/);
  });
});

describe('music_generation', () => {
  it('runs ONE candidate and reports the modality-specific judge gap', async () => {
    const musicService = {
      generateMusic: vi.fn(async () => ({
        audioBuffer: Buffer.from('fake-mp3-bytes'),
        modelUsed: 'music-1',
        provider: 'prov',
        durationMs: 42000,
        format: 'mp3',
      })),
    };
    const strategy = new MediaConsensusStrategy({ musicService });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'music_generation',
      prompt: 'an upbeat 40s loop',
    });

    expect(musicService.generateMusic).toHaveBeenCalledTimes(1);
    expect(result.qualityJudgingUnavailableReason).toBe('no_judge_for_modality:music_generation');
    expect(result.bestArtifact?.modality).toBe('audio');
  });
});

describe('file_generation', () => {
  it('gates bytes BEFORE upload and delivers by URL', async () => {
    const fileInvoker = makeFakeStorage();
    const strategy = new MediaConsensusStrategy({ fileInvoker });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'file_generation',
      prompt: 'make a csv',
      constraints: { format: 'csv' },
    });

    expect(fileInvoker.generateFile).toHaveBeenCalledTimes(1);
    expect(fileInvoker.storeArtifact).toHaveBeenCalledTimes(1);
    expect(result.bestArtifact?.modality).toBe('file');
    expect(result.bestArtifact?.url).toBe('https://files.example.test/signed/abc');
    expect(result.qualityJudgingUnavailableReason).toBe('no_judge_for_modality:file_generation');
  });

  it('marks a format mismatch as a gate-failed (degraded) candidate', async () => {
    const fileInvoker = makeFakeStorage();
    // Render bytes that do NOT match the declared pdf format (plain text).
    fileInvoker.generateFile.mockImplementation(async () => ({
      buffer: Buffer.from('plain text, not a pdf', 'utf8'),
      filename: 'out.pdf',
      mimeType: 'application/pdf',
    }));
    const strategy = new MediaConsensusStrategy({ fileInvoker });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'file_generation',
      prompt: 'a pdf',
      constraints: { format: 'pdf', maxPages: 2 },
    });

    expect(result.degraded).toBe(true);
    expect(result.bestCandidateIndex?.valueOf()).toBe(0);
    const record = result.candidates[0];
    expect(record.gate.status).toBe('fail');
    expect(
      (record.gate.violations as ReadonlyArray<{ constraint: string }>).some(
        (v) => v.constraint === 'format'
      )
    ).toBe(true);
  });

  it('still uploads and records a passing gate when bytes pass', async () => {
    const fileInvoker = makeFakeStorage();
    fileInvoker.generateFile.mockImplementation(async () => ({
      buffer: Buffer.from('%PDF-1.4 fake', 'latin1'),
      filename: 'out.pdf',
      mimeType: 'application/pdf',
      model: 'chat-model-x',
    }));
    const strategy = new MediaConsensusStrategy({ fileInvoker });

    const result = await strategy.execute({
      ...baseRequest,
      capability: 'file_generation',
      prompt: 'a pdf',
      constraints: { format: 'pdf', maxPages: 2 },
    });

    expect(result.degraded).toBe(false);
    expect(result.candidates[0].gate.status).toBe('pass');
    expect(result.bestArtifact?.url).toBeDefined();
  });
});

describe('critic isolation for non-visual candidates', () => {
  it('never calls vision critics for an audio candidate', async () => {
    const critic = {
      role: 'spec_compliance' as never,
      evaluator: {
        evaluate: vi.fn(async () => ({ score: 0.9, verdict: 'pass' })),
      } as never,
    };
    const audioService = {
      synthesizeSpeech: vi.fn(async () => ({
        audioBuffer: Buffer.from('x'),
        modelUsed: 'tts-1',
        provider: 'prov',
        format: 'mp3',
      })),
    };
    const strategy = new MediaConsensusStrategy({
      audioService,
      fileInvoker: makeFakeStorage(),
      critics: [critic],
    });

    await strategy.execute({
      ...baseRequest,
      capability: 'audio_generation',
      prompt: 'p',
    });

    expect(critic.evaluator.evaluate).not.toHaveBeenCalled();
  });
});
