// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-triage-schema — zod schema + types for the LLM media-routing
 * classifier (F2 of the universal media routing roadmap, 2026-10-19).
 *
 * The heuristic media-planner gate (`media-planner-gate.ts`) is free and
 * runs on the hot path, but it is regex-based: a request whose media shape
 * only lives in the triage LLM's structured plan (or whose constraints the
 * regexes miss) lands in the gate's `ambiguous` bucket. THIS module defines
 * what the disambiguating LLM call may return — one classification naming
 * ALL the media capabilities it sees, a recommended flow, and an
 * enriched/self-contained version of the user's request.
 *
 * Fail-closed contract: any parse/validation failure means the caller falls
 * back to the pure-heuristic result. The deny-patterns below exist because
 * `enrichedPrompt` is later fed to `MediaPlannerStrategy` as
 * `PlannerState.originalRequest` — a compromised or hallucinating triage
 * model must not be able to smuggle prompt-injection text into the
 * planner's system context through this channel.
 */
import { z } from 'zod/v3';

/** Capabilities the routing classifier may name (the universal planner's
 *  generate set, 2026-10-19). Text-only capabilities are deliberately
 *  absent — the classifier only arbitrates MEDIA routing. */
export const MEDIA_ROUTING_CAPABILITIES = [
  'video_generation',
  'image_generation',
  'audio_generation',
  'music_generation',
  'file_generation',
] as const;

export type MediaRoutingCapability = (typeof MEDIA_ROUTING_CAPABILITIES)[number];

/** Flows the classifier can recommend. `direct` = no planner, normal chat
 *  pipeline; `planner` = MediaPlannerStrategy bounded turn loop;
 *  `media-consensus` = single-generation MediaConsensus fan-out (the
 *  planner delegates to it internally, so the engine routes both to the
 *  planner — the distinction is recorded for analytics/eval);
 *  `collective` = normal multi-model collective flow (already capable of
 *  media via its stage plan — routing it into the planner would LOSE the
 *  collective's deliberation). */
export const MEDIA_ROUTING_FLOWS = [
  'direct',
  'planner',
  'media-consensus',
  'collective',
] as const;

export type MediaRoutingFlow = (typeof MEDIA_ROUTING_FLOWS)[number];

const DurationSecSchema = z
  .object({
    minSec: z.number().positive().optional(),
    maxSec: z.number().positive().optional(),
  })
  .strict();

/**
 * Constraints are GROUPED BY MODALITY (media/audio/file) rather than being
 * one flat union: `format` means different things per modality (audio
 * container vs file document format), and a flat union would force a
 * discriminated-union key that the classifier has no reason to know about.
 * The engine passes the relevant group down to the planner's constraint
 * shapes (AudioConstraintSet / FileConstraintSet).
 */
export const MediaRoutingConstraintsSchema = z
  .object({
    media: z
      .object({
        durationSec: DurationSecSchema.optional(),
        resolution: z
          .object({
            width: z.number().positive().optional(),
            height: z.number().positive().optional(),
            tolerancePct: z.number().min(0).max(1).optional(),
          })
          .strict()
          .optional(),
        requireAudioTrack: z.boolean().optional(),
      })
      .strict()
      .optional(),
    audio: z
      .object({
        durationSec: DurationSecSchema.optional(),
        format: z.enum(['mp3', 'wav', 'opus', 'aac']).optional(),
        voice: z.string().max(100).optional(),
      })
      .strict()
      .optional(),
    file: z
      .object({
        format: z.enum(['csv', 'json', 'markdown', 'docx', 'xlsx', 'pdf', 'pptx', 'zip', 'code']),
        codeLanguage: z.string().max(40).optional(),
        maxPages: z.number().int().positive().max(500).optional(),
        filenameBase: z.string().max(120).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type MediaRoutingConstraints = z.infer<typeof MediaRoutingConstraintsSchema>;

/** `enrichedPrompt` is hard-capped at 2000 chars (mirrors the triage
 *  service's own `generation_prompt` cap) — enforced by the CALLER
 *  truncating before validation, since a model that writes 3000 chars of
 *  sincere summary should be truncated, not rejected outright. The schema's
 *  max is the hard post-truncation bound. */
export const MEDIA_ROUTING_ENRICHED_PROMPT_MAX_CHARS = 2000;

export function truncateEnrichedPrompt(text: string): string {
  return text.length > MEDIA_ROUTING_ENRICHED_PROMPT_MAX_CHARS
    ? text.slice(0, MEDIA_ROUTING_ENRICHED_PROMPT_MAX_CHARS)
    : text;
}

/**
 * Prompt-injection deny-patterns for `enrichedPrompt`. The planner feeds
 * this text into its own LLM loop; these patterns catch the classic
 * instruction-override shapes. Matching ANY of them fails validation (and
 * therefore the whole classification → heuristic fallback).
 */
const ENRICHED_PROMPT_DENY_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'instruction_override', pattern: /\b(ignore|disregard|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?)\b/i },
  { name: 'system_prompt_mention', pattern: /\bsystem\s*prompt\b/i },
  { name: 'role_tag_injection', pattern: /<\/?system>|<\/?assistant>|^\s*system\s*:/im },
  { name: 'tool_exfiltration', pattern: /\b(exfiltrate|send|post)\b[^.\n]{0,40}\b(api[_ ]?key|token|secret|credentials?)\b/i },
];

export const MediaRoutingClassificationSchema = z
  .object({
    capabilities: z.array(z.enum(MEDIA_ROUTING_CAPABILITIES)).min(1).max(6),
    recommendedFlow: z.enum(MEDIA_ROUTING_FLOWS),
    enrichedPrompt: z.string().min(1).max(MEDIA_ROUTING_ENRICHED_PROMPT_MAX_CHARS),
    constraints: MediaRoutingConstraintsSchema.optional(),
    confidence: z.number().min(0).max(1),
  })
  .superRefine((value, ctx) => {
    for (const { name, pattern } of ENRICHED_PROMPT_DENY_PATTERNS) {
      if (pattern.test(value.enrichedPrompt)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['enrichedPrompt'],
          message: `enrichedPrompt matched prompt-injection deny-pattern "${name}" — classification rejected`,
        });
      }
    }
  });

export type MediaRoutingClassification = z.infer<typeof MediaRoutingClassificationSchema>;

/**
 * Parse-and-validate an untrusted classifier payload. Returns `null` on any
 * failure (shape, bounds, deny-pattern) — callers treat null as "LLM
 * classification unavailable, use the heuristic result".
 */
export function parseMediaRoutingClassification(raw: unknown): MediaRoutingClassification | null {
  const result = MediaRoutingClassificationSchema.safeParse(raw);
  return result.success ? result.data : null;
}
