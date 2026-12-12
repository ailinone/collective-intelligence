// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Native video input for `video_understanding` (R3-20).
 *
 * The frame pipeline (`video-understanding-service.ts`) samples a handful of
 * frames, describes each with a vision model and fuses them with the audio
 * transcript: motion, ordering and everything between the sampled frames is
 * lost. Some providers accept the video itself as model input. When one is
 * configured, the whole clip is sent as a `video_url` content part and the
 * model answers from the video; the frame pipeline stays as the fallback.
 *
 * Honesty rules:
 *  - only providers whose adapter DECLARES native video input
 *    (`supportsNativeVideoInput()`) may receive the request: every other
 *    provider is excluded, because an adapter that does not know the part
 *    drops it silently and its model would answer without seeing the video;
 *  - an answer from a provider outside that set is discarded, never returned;
 *  - nothing is invented on failure: the caller falls back to the frame
 *    pipeline and records why in `warnings`.
 *
 * `VIDEO_UNDERSTANDING_NATIVE=off` disables the path; videos above
 * `VIDEO_UNDERSTANDING_NATIVE_MAX_BYTES` (20 MiB by default, the inline limit
 * of the providers that accept video today) use the frame pipeline.
 */

import type { ChatMessage, ChatResponse } from '@/types';

/**
 * The slice of the capability execution service this path uses, declared here
 * so this module does not import the service (which imports the engine).
 */
interface NativeVideoExecution {
  executeWithCapabilities(
    messages: ChatMessage[],
    options: {
      requiredCapabilities: ['video_understanding'];
      excludedProviders: string[];
      preferredProviders: string[];
      organizationId: string;
      userId?: string;
      strategy?: string;
      taskType: 'analysis';
    }
  ): Promise<{
    success: boolean;
    response?: ChatResponse;
    modelUsed?: string;
    providerUsed?: string;
    error?: string;
  }>;
}

export function nativeVideoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.VIDEO_UNDERSTANDING_NATIVE ?? '').trim().toLowerCase() !== 'off';
}

function nativeVideoMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt((env.VIDEO_UNDERSTANDING_NATIVE_MAX_BYTES ?? '').trim(), 10);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 20 * 1024 * 1024;
}

/** The registered providers split by whether their adapter accepts a video part. */
export interface NativeVideoProviders {
  native: string[];
  others: string[];
}

interface ProviderDeclarations {
  /** Provider name -> whether its adapter declares native video input. */
  list(): Array<{ name: string; nativeVideo: boolean }>;
}

export function splitNativeVideoProviders(
  declarations: ProviderDeclarations
): NativeVideoProviders {
  const native: string[] = [];
  const others: string[] = [];
  for (const entry of declarations.list()) (entry.nativeVideo ? native : others).push(entry.name);
  return { native, others };
}

const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  '3gp': 'video/3gpp',
};

function videoMimeType(filename: string): string {
  const extension = filename.toLowerCase().split('.').pop() ?? '';
  return VIDEO_MIME_BY_EXTENSION[extension] ?? 'video/mp4';
}

type NativeVideoOutcome =
  { ok: true; text: string; modelUsed?: string; provider: string } | { ok: false; reason: string };

function answerText(
  result: Awaited<ReturnType<NativeVideoExecution['executeWithCapabilities']>>
): string {
  const content = result.response?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
      .join('')
      .trim();
  }
  return '';
}

export async function runNativeVideoUnderstanding(
  input: {
    videoBuffer: Buffer;
    filename: string;
    prompt?: string;
    organizationId: string;
    userId?: string;
    strategy?: string;
  },
  deps: {
    execution: NativeVideoExecution;
    providers: NativeVideoProviders;
    env?: NodeJS.ProcessEnv;
  }
): Promise<NativeVideoOutcome> {
  const env = deps.env ?? process.env;
  if (!nativeVideoEnabled(env)) return { ok: false, reason: 'native video input is disabled' };
  if (deps.providers.native.length === 0) {
    return { ok: false, reason: 'no configured provider accepts video as model input' };
  }
  if (input.videoBuffer.length > nativeVideoMaxBytes(env)) {
    return { ok: false, reason: 'the video is larger than the native input limit' };
  }

  const mime = videoMimeType(input.filename);
  const messages: ChatMessage[] = [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text:
            input.prompt?.trim() ||
            'Describe what happens in this video: the setting, the people or objects, the actions in order, any speech and any legible text. Report only what is in the video.',
        },
        {
          type: 'video_url',
          video_url: { url: `data:${mime};base64,${input.videoBuffer.toString('base64')}` },
        },
      ],
    },
  ];
  const result = await deps.execution.executeWithCapabilities(messages, {
    requiredCapabilities: ['video_understanding'],
    excludedProviders: deps.providers.others,
    preferredProviders: deps.providers.native,
    organizationId: input.organizationId,
    userId: input.userId,
    strategy: input.strategy,
    taskType: 'analysis',
  });
  if (!result.success) return { ok: false, reason: result.error ?? 'native video request failed' };
  const provider = result.providerUsed ?? '';
  if (!deps.providers.native.includes(provider)) {
    return {
      ok: false,
      reason: `answer came from ${provider || 'an unknown provider'}, which does not read video input`,
    };
  }
  const text = answerText(result);
  if (!text) return { ok: false, reason: 'the native video answer was empty' };
  return { ok: true, text, modelUsed: result.modelUsed, provider };
}
