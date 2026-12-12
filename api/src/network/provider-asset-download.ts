// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Download of a media asset whose URL came back from a provider (a generated image, audio or
 * video), through the SSRF-guarded egress client.
 *
 * Provider responses are third-party input: an upstream aggregator can return any URL, including
 * a private address, cloud metadata or a body without end. Every such download goes through
 * `safeFetch`, so the host is resolved once and pinned, private and metadata ranges are refused,
 * redirects are re-validated (and lose credentials when they change origin), and both the body
 * size and the total time are bounded per modality.
 *
 * Limits, overridable per deployment: `PROVIDER_ASSET_MAX_BYTES_IMAGE` (default 50 MiB),
 * `PROVIDER_ASSET_MAX_BYTES_AUDIO` (100 MiB), `PROVIDER_ASSET_MAX_BYTES_VIDEO` (512 MiB) and
 * `PROVIDER_ASSET_TIMEOUT_MS` (120 s; video 300 s).
 */

import { safeFetch } from '@/broadcast/infrastructure/destinations/safe-http';

export type ProviderAssetKind = 'image' | 'audio' | 'video';

const MIB = 1024 * 1024;

const DEFAULT_MAX_BYTES: Record<ProviderAssetKind, number> = {
  image: 50 * MIB,
  audio: 100 * MIB,
  video: 512 * MIB,
};

const DEFAULT_TIMEOUT_MS: Record<ProviderAssetKind, number> = {
  image: 120_000,
  audio: 120_000,
  video: 300_000,
};

function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function providerAssetLimits(
  kind: ProviderAssetKind,
  env: NodeJS.ProcessEnv = process.env
): { maxBytes: number; timeoutMs: number } {
  return {
    maxBytes:
      positiveInt(env[`PROVIDER_ASSET_MAX_BYTES_${kind.toUpperCase()}`]) ?? DEFAULT_MAX_BYTES[kind],
    timeoutMs: positiveInt(env.PROVIDER_ASSET_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS[kind],
  };
}

export class ProviderAssetDownloadError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ProviderAssetDownloadError';
  }
}

export interface ProviderAsset {
  body: Buffer;
  contentType?: string;
}

export interface DownloadProviderAssetOptions {
  /** Sent on the first request only to the asset's own origin; dropped on a cross-origin redirect. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * GET `url` with the guards above. Resolves with the body on a 2xx answer; rejects with
 * `ProviderAssetDownloadError` on any other status, with `EgressBlockedError` when a guard
 * refuses the target, the size or the time.
 */
export async function downloadProviderAsset(
  url: string,
  kind: ProviderAssetKind,
  options: DownloadProviderAssetOptions = {}
): Promise<ProviderAsset> {
  const { maxBytes, timeoutMs } = providerAssetLimits(kind);
  const response = await safeFetch(url, {
    method: 'GET',
    headers: options.headers,
    maxResponseBytes: maxBytes,
    timeoutMs,
    maxRedirects: 3,
    signal: options.signal,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new ProviderAssetDownloadError(
      response.status,
      `provider asset download failed with HTTP ${response.status}`
    );
  }
  return { body: response.body, contentType: response.headers['content-type'] };
}
