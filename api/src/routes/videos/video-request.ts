// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Request contract shared by the synchronous (`POST /v1/videos/generations`)
 * and the asynchronous (`POST /v1/videos`) video routes: the validation
 * schema, the OpenAPI body schema and the paid-route estimate.
 */

import { z } from 'zod/v3';
import {
  clampInt,
  estimateUnitWork,
  readBodyNumber,
  readBodyString,
  readMaxCostUsd,
  type PaidEstimate,
} from '@/services/paid-route-estimates';

export const VideoGenerationRequestSchema = z.object({
  model: z.string().optional().default('auto'),
  prompt: z.string().min(1).max(8000),
  image: z.string().optional(),
  start_image: z.string().optional(),
  end_image: z.string().optional(),
  audio: z.string().optional(),
  video: z.string().optional(),
  duration: z.number().int().min(1).max(120).optional(),
  aspect_ratio: z.string().optional(),
  size: z.string().optional(),
  resolution: z.string().optional(),
  generate_audio: z.boolean().optional(),
  soundtrack_audio_base64: z.string().optional(),
  n: z.number().int().min(1).max(8).optional().default(1),
  response_format: z.enum(['url', 'b64_json']).optional().default('url'),
  strategy: z
    .enum([
      'single',
      'cost',
      'speed',
      'quality',
      'balanced',
      'parallel',
      'debate',
      'quality_multipass',
      'quality-multipass',
      'quality-multi-pass',
      'dynamic',
      'auto',
    ])
    .optional(),
  allow_fallback: z.boolean().optional().default(true),
  max_cost: z.number().min(0).optional(),
  quality_target: z.number().min(0).max(1).optional(),
});

export interface VideoGenerationRequest {
  model?: string;
  prompt: string;
  image?: string;
  start_image?: string;
  end_image?: string;
  audio?: string;
  video?: string;
  duration?: number;
  aspect_ratio?: string;
  size?: string;
  resolution?: string;
  generate_audio?: boolean;
  soundtrack_audio_base64?: string;
  n?: number;
  response_format?: 'url' | 'b64_json';
  strategy?: string;
  allow_fallback?: boolean;
  max_cost?: number;
  quality_target?: number;
}

/** Clips requested at the model's catalog per-generation price; unpriced (bounded by `max_cost`) otherwise. */
export function estimateVideoWork(body: unknown): Promise<PaidEstimate> {
  return estimateUnitWork({
    model: readBodyString(body, 'model'),
    units: clampInt(readBodyNumber(body, 'n'), 1, 8, 1),
    maxCostUsd: readMaxCostUsd(body),
  });
}

/** OpenAPI / Fastify body properties of a video generation request. */
export const VIDEO_GENERATION_BODY_PROPERTIES: Record<string, Record<string, unknown>> = {
  model: { type: 'string', default: 'auto' },
  prompt: { type: 'string', minLength: 1, maxLength: 8000 },
  image: { type: 'string', description: 'Image URL or base64 data URI for image-to-video' },
  start_image: { type: 'string', description: 'Start frame image URL/base64' },
  end_image: { type: 'string', description: 'End frame image URL/base64' },
  audio: {
    type: 'string',
    description: 'Audio URL or base64 data URI to condition generation',
  },
  video: { type: 'string', description: 'Source video URL/base64 for video-to-video' },
  duration: { type: 'integer', minimum: 1, maximum: 120 },
  aspect_ratio: { type: 'string' },
  size: { type: 'string' },
  resolution: {
    type: 'string',
    description:
      "Structural resolution request (e.g. '4K', '1080p'), distinct from the free-form size string. Reaches providers with a real resolution parameter (e.g. BytePlus, Google Veo); ignored as a no-op elsewhere.",
  },
  generate_audio: {
    type: 'boolean',
    description:
      'Request a native, vendor-generated video soundtrack (e.g. BytePlus Seedance). Distinct from `audio`, which is an input conditioning clip. Ignored as a no-op on adapters without this feature.',
  },
  soundtrack_audio_base64: {
    type: 'string',
    description:
      'Base64-encoded audio bytes to attach to the generated video when the selected model has no native soundtrack feature (generate_audio would be a no-op there). Muxed in via ffmpeg as a best-effort step — on failure the original (silent) video is still returned. Base64 only, not a URL, to avoid a server-side fetch of caller-supplied URLs.',
  },
  n: { type: 'integer', minimum: 1, maximum: 8, default: 1 },
  response_format: { type: 'string', enum: ['url', 'b64_json'], default: 'url' },
  strategy: {
    type: 'string',
    enum: [
      'single',
      'cost',
      'speed',
      'quality',
      'balanced',
      'parallel',
      'debate',
      'quality_multipass',
      'quality-multipass',
      'quality-multi-pass',
      'dynamic',
      'auto',
    ],
  },
  allow_fallback: { type: 'boolean', default: true },
  max_cost: { type: 'number', minimum: 0 },
  quality_target: { type: 'number', minimum: 0, maximum: 1 },
};
