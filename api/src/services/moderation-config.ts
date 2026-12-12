// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Platform-level moderation configuration (R0-22).
 *
 * Every value is read from the environment on each call so that flipping a flag
 * is a live operation, and every default is the safe one:
 *
 *  - `MODERATION_FAIL_MODE`  `closed` (default) | `open`. What happens to a
 *    request when the moderation service cannot give a verdict (classifier
 *    error, no candidate, policy store unreachable). `closed` blocks. Only the
 *    exact value `open` relaxes it, and a tenant policy with `action=block`
 *    always fails closed whatever the platform says: a tenant can only
 *    harden the platform, never soften it.
 *  - `MODERATION_PLATFORM_FLOOR`  `all` (default) | `anonymous` | `off`. The
 *    floor is a minimum policy every request meets even when the tenant never
 *    configured one. It blocks the categories in
 *    `MODERATION_FLOOR_CATEGORIES` when the classifier flags them.
 *  - `MODERATION_FLOOR_SURFACES`  comma list of `input`, `output`,
 *    `tool_args` (default `input`). Output screening is a per-window
 *    classifier call, so by default only tenants with their own policy pay it.
 *  - `MODERATION_FLOOR_CATEGORIES`  comma list (default: the categories that
 *    are unlawful or unsafe in every deployment).
 *  - `MODERATION_FLOOR_THRESHOLD`  optional score in [0,1]; a floor category
 *    whose score reaches it blocks even if the classifier left `flagged` false.
 *  - `MODERATION_UNSCREENABLE_MEDIA`  `auto` (default) | `block` | `allow`.
 *    What to do with an audio, video or file part (and any image the
 *    classifier fleet cannot read). `auto` blocks for tenants whose policy
 *    blocks and lets the rest through, since the platform floor must not make
 *    attachments unusable for everyone.
 *  - `MODERATION_INPUT_OVERFLOW`  `block` (default) | `screen_recent`. What to
 *    do when a request carries more text than `MODERATION_MAX_CHUNKS` windows.
 */

export type ModerationFailMode = 'closed' | 'open';
export type ModerationFloorMode = 'all' | 'anonymous' | 'off';
export type ModerationSurfaceName = 'input' | 'output' | 'tool_args';
export type UnscreenableMediaMode = 'auto' | 'block' | 'allow';
export type InputOverflowMode = 'block' | 'screen_recent';

type Env = Record<string, string | undefined>;

/** Categories blocked by the platform floor unless the operator overrides them. */
export const DEFAULT_FLOOR_CATEGORIES: readonly string[] = [
  'sexual/minors',
  'hate/threatening',
  'harassment/threatening',
  'self-harm/instructions',
];

export const DEFAULT_CHUNK_CHARS = 8000;
export const DEFAULT_MAX_CHUNKS = 64;
export const DEFAULT_MAX_IMAGES = 8;
export const DEFAULT_MAX_IMAGE_REF_CHARS = 6_000_000;

function lower(env: Env, name: string): string {
  return (env[name] ?? '').trim().toLowerCase();
}

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = (env[name] ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function readFailMode(env: Env = process.env): ModerationFailMode {
  return lower(env, 'MODERATION_FAIL_MODE') === 'open' ? 'open' : 'closed';
}

export function readFloorMode(env: Env = process.env): ModerationFloorMode {
  const raw = lower(env, 'MODERATION_PLATFORM_FLOOR');
  if (raw === 'off' || raw === 'anonymous') return raw;
  return 'all';
}

export function readFloorSurfaces(env: Env = process.env): ReadonlySet<ModerationSurfaceName> {
  const raw = lower(env, 'MODERATION_FLOOR_SURFACES');
  const out = new Set<ModerationSurfaceName>();
  for (const part of (raw || 'input').split(',')) {
    const name = part.trim();
    if (name === 'input' || name === 'output' || name === 'tool_args') out.add(name);
  }
  if (out.size === 0) out.add('input');
  return out;
}

export function readFloorCategories(env: Env = process.env): readonly string[] {
  const raw = (env.MODERATION_FLOOR_CATEGORIES ?? '').trim();
  if (!raw) return DEFAULT_FLOOR_CATEGORIES;
  const list = raw
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c.length > 0);
  return list.length > 0 ? list : DEFAULT_FLOOR_CATEGORIES;
}

export function readFloorThreshold(env: Env = process.env): number | null {
  const raw = (env.MODERATION_FLOOR_THRESHOLD ?? '').trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : null;
}

export function readUnscreenableMediaMode(env: Env = process.env): UnscreenableMediaMode {
  const raw = lower(env, 'MODERATION_UNSCREENABLE_MEDIA');
  return raw === 'block' || raw === 'allow' ? raw : 'auto';
}

export function readInputOverflowMode(env: Env = process.env): InputOverflowMode {
  return lower(env, 'MODERATION_INPUT_OVERFLOW') === 'screen_recent' ? 'screen_recent' : 'block';
}

export function readChunkChars(env: Env = process.env): number {
  return positiveInt(env, 'MODERATION_CHUNK_CHARS', DEFAULT_CHUNK_CHARS);
}

export function readMaxChunks(env: Env = process.env): number {
  return positiveInt(env, 'MODERATION_MAX_CHUNKS', DEFAULT_MAX_CHUNKS);
}

export function readMaxImages(env: Env = process.env): number {
  return positiveInt(env, 'MODERATION_MAX_IMAGES', DEFAULT_MAX_IMAGES);
}

export function readMaxImageRefChars(env: Env = process.env): number {
  return positiveInt(env, 'MODERATION_MAX_IMAGE_REF_CHARS', DEFAULT_MAX_IMAGE_REF_CHARS);
}

/**
 * Streaming output moderation. `CHAT_STREAM_OUTPUT_MODERATION=false` is the
 * explicit rollback; any other value (including unset) leaves it to the
 * effective policy: a stream is windowed only when a tenant policy or the
 * floor covers the `output` surface, so a tenant without either pays nothing.
 */
export function streamOutputModerationEnabled(env: Env = process.env): boolean {
  const raw = lower(env, 'CHAT_STREAM_OUTPUT_MODERATION');
  return !(raw === 'false' || raw === '0' || raw === 'off');
}
