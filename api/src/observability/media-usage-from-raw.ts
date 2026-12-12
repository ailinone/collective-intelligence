// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Media usage extraction from provider `raw` payloads (2026-11-08).
 *
 * Follow-up to the 2026-11-06 media billing audit (`#1089`,
 * `ci_media_unbilled_total` / `ci_modality_units_total`): that pass made the
 * VOLUME of unpriced media calls visible, but every `units` function it wired
 * computes what the REQUEST asked for (images `n`, requested video seconds,
 * TTS input characters) — never what the provider itself reported back.
 *
 * Four adapters already carry a REAL, provider-reported usage number inside
 * the `raw` field of their response, today, unused:
 *   - BytePlus ModelArk image generation: `raw.usage.generated_images`
 *     (`api/src/providers/byteplus/byteplus-adapter.ts:404,1654,1664`, and the
 *     adapter's own `calculateCost` doc comment at line ~2288: "image billing
 *     is on `usage.generated_images`").
 *   - BytePlus ModelArk video/3D generation: `raw.usage.completion_tokens`
 *     (`byteplus-adapter.ts:414,1751`, same doc comment: "video/3D billing is
 *     on `usage.completion_tokens` with input tokens always 0").
 *   - Replicate (image/audio/video predictions alike): `raw.metrics.predict_time`
 *     — seconds of compute, per Replicate's own prediction object
 *     (`api/src/providers/replicate/replicate-adapter.ts:57,366,416,452`;
 *     documented at https://replicate.com/docs/reference/http#predictions.get,
 *     "metrics.predict_time — time, in seconds, that the prediction took to
 *     run"; Replicate bills compute by the second, see
 *     https://replicate.com/pricing — no per-second rate is read or invented
 *     here, only the raw seconds).
 *   - Deepgram speech-to-text: `raw.duration`, already denormalized by the
 *     adapter from the upstream `metadata.duration`
 *     (`api/src/providers/deepgram/deepgram-adapter.ts:141,181`; documented at
 *     https://developers.deepgram.com/reference/speech-to-text-api/listen,
 *     `metadata.duration` = "duration of the audio, in seconds").
 *
 * KNOWN GAP, not implemented here (see the PR body for why): Google Gemini's
 * `generateContent` responses carry `usageMetadata` — already read for CHAT
 * at `api/src/providers/google/google-adapter.ts:1228-1243` — but
 * `imageGenerate` and `speechToText` in that same file discard the response
 * before building `raw` (lines ~2059-2105 and ~1897-1922), so there is no
 * `usageMetadata` in their `raw` to extract YET. {@link extractGeminiUsage} is
 * written defensively against the shape chat already proves out, and is
 * exercised by tests against both that hypothetical shape and against
 * today's REAL (usage-less) raw shape — it correctly returns `unknown` for
 * the latter. Wiring `usageMetadata` into those two methods' `raw` is a
 * provider-adapter change, deliberately left out of this observability-only
 * pass.
 *
 * Every extractor is a pure function: given `raw`, return a normalized
 * `{unit, amount}` or `{unit:'unknown', amount:null}` — never throws, never
 * guesses, never computes or influences a price. Wiring
 * ({@link recordMediaUsageFromRaw}) is gated by `MEDIA_USAGE_EXTRACTION_MODE`
 * (`off` by default, read fresh on every call — see
 * {@link isMediaUsageExtractionEnabled}); with the flag off this module's
 * counter is never touched and its extractors are never even called from the
 * one call site that wires this in (`modality-fallback-driver.ts`).
 */

import { Counter, register } from 'prom-client';
import { logger } from '@/utils/logger';
import type { ModalityLabel } from '@/observability/ci-metrics';

const log = logger.child({ module: 'media-usage-from-raw' });

// ─── Metric (own registry entry, not ci-metrics.ts — see the project rule
// against adjacent edits to that file colliding with other in-flight PRs) ──

function createCounter(config: ConstructorParameters<typeof Counter>[0]): Counter<string> {
  const existing = register.getSingleMetric(config.name);
  if (existing) return existing as Counter<string>;
  return new Counter(config);
}

/**
 * Real usage units extracted from a provider's raw response payload.
 * Deliberately separate from `ci_modality_units_total` (#1089): that counter
 * is "what we asked for" (requested, pre-call, or — for STT only — the one
 * adapter-reported field it already reads back); this one is "what the
 * provider's own response said it did," for the adapters where that is a
 * genuinely different, real number. NEVER used to compute `cost_usd`.
 */
export const mediaUsageUnitsTotal = createCounter({
  name: 'ci_media_usage_units_total',
  help: 'Real usage units extracted from the provider raw response payload (observability only, never billed); gated by MEDIA_USAGE_EXTRACTION_MODE',
  labelNames: ['modality', 'provider', 'unit'],
});

// ─── Normalized shape ──────────────────────────────────────────────────────

/** Closed set — a new unit must be added here on purpose (bounds cardinality). */
export type MediaUsageUnit = 'token' | 'second' | 'character' | 'image' | 'unknown';

export interface ExtractedMediaUsage {
  unit: MediaUsageUnit;
  amount: number | null;
}

const UNKNOWN_USAGE: ExtractedMediaUsage = { unit: 'unknown', amount: null };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

/** Finite and >= 0 — a negative or non-finite "amount" is never trusted. */
function isUsableAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// ─── Per-adapter pure extractors ───────────────────────────────────────────

/**
 * BytePlus ModelArk image generation (`POST /images/generations`).
 * @see byteplus-adapter.ts `ArkImageResponse.usage` and the `calculateCost`
 * doc comment citing `usage.generated_images` as the real billing unit.
 */
export function extractBytePlusImageUsage(raw: unknown): ExtractedMediaUsage {
  const usage = asRecord(asRecord(raw)?.usage);
  const amount = usage?.generated_images;
  return isUsableAmount(amount) ? { unit: 'image', amount } : UNKNOWN_USAGE;
}

/**
 * BytePlus ModelArk video/3D generation (`POST /contents/generations/tasks`).
 * @see byteplus-adapter.ts `ArkVideoTask.usage` and the `calculateCost` doc
 * comment citing `usage.completion_tokens` as the real billing unit.
 */
export function extractBytePlusVideoUsage(raw: unknown): ExtractedMediaUsage {
  const usage = asRecord(asRecord(raw)?.usage);
  const amount = usage?.completion_tokens;
  return isUsableAmount(amount) ? { unit: 'token', amount } : UNKNOWN_USAGE;
}

/**
 * Replicate — any prediction (image, audio, or video). `metrics.predict_time`
 * is the same field regardless of modality, so there is only one extractor.
 */
export function extractReplicateUsage(raw: unknown): ExtractedMediaUsage {
  const metrics = asRecord(asRecord(raw)?.metrics);
  const amount = metrics?.predict_time;
  return isUsableAmount(amount) ? { unit: 'second', amount } : UNKNOWN_USAGE;
}

/**
 * Deepgram speech-to-text. The adapter already denormalizes the upstream
 * `metadata.duration` onto `raw.duration` — read that directly rather than
 * re-deriving the nested shape.
 */
export function extractDeepgramSttUsage(raw: unknown): ExtractedMediaUsage {
  const amount = asRecord(raw)?.duration;
  return isUsableAmount(amount) ? { unit: 'second', amount } : UNKNOWN_USAGE;
}

/**
 * Google Gemini `usageMetadata` (see the KNOWN GAP note at the top of this
 * file — today's `raw` for Gemini media calls does not carry this field, so
 * this correctly resolves to `unknown` in production until the adapter is
 * changed to surface it). Mirrors the resolution order the chat path already
 * uses (`google-adapter.ts:1238-1243`): prefer `totalTokenCount`, else sum
 * prompt + candidates.
 */
export function extractGeminiUsage(raw: unknown): ExtractedMediaUsage {
  const usage = asRecord(asRecord(raw)?.usageMetadata);
  if (!usage) return UNKNOWN_USAGE;
  if (isUsableAmount(usage.totalTokenCount)) {
    return { unit: 'token', amount: usage.totalTokenCount };
  }
  const prompt = usage.promptTokenCount;
  const candidates = usage.candidatesTokenCount;
  if (isUsableAmount(prompt) && isUsableAmount(candidates)) {
    return { unit: 'token', amount: prompt + candidates };
  }
  return UNKNOWN_USAGE;
}

// ─── Dispatch ───────────────────────────────────────────────────────────────

/**
 * Routes to the right pure extractor by provider id (and, for BytePlus,
 * modality — image and video/3D billing live on different `usage` fields).
 * Unknown provider/modality combinations, and any extractor that throws on
 * an unexpected shape, resolve to `unknown` rather than guessing.
 */
export function extractMediaUsageFromRaw(
  provider: string,
  modality: ModalityLabel | undefined,
  raw: unknown
): ExtractedMediaUsage {
  try {
    switch (provider) {
      case 'byteplus':
        if (modality === 'image') return extractBytePlusImageUsage(raw);
        if (modality === 'video') return extractBytePlusVideoUsage(raw);
        return UNKNOWN_USAGE;
      case 'replicate':
        return extractReplicateUsage(raw);
      case 'deepgram':
        return modality === 'audio_stt' ? extractDeepgramSttUsage(raw) : UNKNOWN_USAGE;
      case 'google':
        return extractGeminiUsage(raw);
      default:
        return UNKNOWN_USAGE;
    }
  } catch {
    return UNKNOWN_USAGE;
  }
}

// ─── Flag + recording wrapper ──────────────────────────────────────────────

/**
 * Read fresh on every call — never cached at module load — so an operator
 * can flip this without a restart, same convention as the project's other
 * off-by-default shadow flags.
 */
export function isMediaUsageExtractionEnabled(): boolean {
  return process.env.MEDIA_USAGE_EXTRACTION_MODE === 'on';
}

export interface RecordMediaUsageParams {
  provider: string;
  modality: ModalityLabel | undefined;
  raw: unknown;
}

/**
 * Observability-only hook, intended to be called once per completed modality
 * execution. With `MEDIA_USAGE_EXTRACTION_MODE` at its default (`off`), the
 * caller is expected to skip calling this entirely (see
 * `modality-fallback-driver.ts`); this function also re-checks the flag
 * itself and no-ops if called anyway, so the metric is never incremented
 * either way. With the flag `on`: extracts usage from `raw` (never throws),
 * and when a usable positive amount came back, increments
 * `ci_media_usage_units_total`. Never affects cost, billing, or any
 * client-visible field — it only reads `raw`, which is never returned to a
 * caller verbatim (callers project named fields out of it).
 */
export function recordMediaUsageFromRaw(
  params: RecordMediaUsageParams
): ExtractedMediaUsage | undefined {
  if (!isMediaUsageExtractionEnabled()) return undefined;

  const provider = params.provider || 'unknown';
  const usage = extractMediaUsageFromRaw(provider, params.modality, params.raw);

  try {
    if (usage.unit !== 'unknown' && typeof usage.amount === 'number' && usage.amount > 0) {
      mediaUsageUnitsTotal.inc(
        { modality: params.modality ?? 'unknown', provider, unit: usage.unit },
        usage.amount
      );
    }
  } catch (error) {
    // Best-effort metric: an observability hook must never fail the request.
    log.warn(
      { provider, modality: params.modality, error: String(error) },
      'media-usage-from-raw: failed to record extracted usage (non-fatal)'
    );
  }

  return usage;
}
