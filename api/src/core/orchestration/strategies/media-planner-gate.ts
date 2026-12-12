// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-planner-gate — the cheap, no-LLM-call heuristic that decides
 * whether a request routes through `MediaPlannerStrategy` at all, plus the
 * attribute-aware "native collapse" check (§3.3 of the architecture).
 *
 * Both are pure functions over already-available data (`ChatRequest` text +
 * `OrchestrationContext.models`) so the gate can run on the request's hot
 * path with zero added latency — no extra LLM call, no network I/O.
 */
import type { ChatMessage, ChatRequest, Model, OrchestrationContext } from '@/types';
import { isObject } from '@/utils/type-guards';
import { config } from '@/config';
import { getMediaPlannerConfigForOrg } from '@/core/coordination/collective-feature-flags';
import type { CapabilityAttributes } from '@/providers/catalog/provider-catalog.types';
import {
  canSatisfyCapabilityAttributes,
  type CapabilityAttributeRequest,
} from '@/providers/catalog/capability-attribute-matcher';
import type { VideoAttributeRequest } from '@/providers/catalog/video-capability-matcher';
import type { ImageAttributeRequest } from '@/providers/catalog/image-capability-matcher';
import {
  MEDIA_GENERATION_CAPABILITIES,
  type MediaConstraintSet,
  type MediaGenerationCapability,
  hasAnyConstraint,
} from './media-planner-types';
import { extractDurationSeconds } from '../media-generation-spec';
import {
  DECADE_CUES_BEFORE,
  DECADE_STYLE_WORDS_AFTER,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_DE,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_EN,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_ES,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_FR,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_PT,
  IMAGE_EDIT_TARGETS_DE,
  IMAGE_EDIT_TARGETS_EN,
  IMAGE_EDIT_TARGETS_ES,
  IMAGE_EDIT_TARGETS_FR,
  IMAGE_EDIT_TARGETS_PT,
  IMAGE_EDIT_TERMS_DE,
  IMAGE_EDIT_TERMS_EN,
  IMAGE_EDIT_TERMS_ES,
  IMAGE_EDIT_TERMS_FR,
  IMAGE_EDIT_TERMS_PT,
  IMAGE_EDIT_VERBS_DE,
  IMAGE_EDIT_VERBS_EN,
  IMAGE_EDIT_VERBS_ES,
  IMAGE_EDIT_VERBS_FR,
  IMAGE_EDIT_VERBS_PT,
  IMAGE_NOUNS_DE,
  IMAGE_NOUNS_EN_CORE,
  IMAGE_NOUNS_EN_ILLUSTRATION,
  IMAGE_NOUNS_ES,
  IMAGE_NOUNS_ES_ILLUSTRATION,
  IMAGE_NOUNS_ES_POSTER,
  IMAGE_NOUNS_FR,
  IMAGE_NOUNS_PT,
  IMAGE_NOUNS_PT_ILLUSTRATION,
  TEXT_GEN_TERMS_DE,
  TEXT_GEN_TERMS_EN,
  TEXT_GEN_TERMS_ES,
  TEXT_GEN_TERMS_FR,
  TEXT_GEN_TERMS_PT,
  VIDEO_NOUNS_DE,
  VIDEO_NOUNS_EN,
  VIDEO_NOUNS_ES,
  VIDEO_NOUNS_FR,
  VIDEO_NOUNS_PT,
  WB_AFTER,
  WB_BEFORE,
} from '../media-intent-lexicon';

// ─── Gating heuristic (§8: "Gating heuristic for routing into the planner") ─

// Every family below is composed from the shared lexicon (all languages in
// one alternation per capability), so a new language lands in
// media-intent-lexicon.ts and not in a parallel regex here.
const wordBounded = (fragments: readonly string[]): string =>
  `${WB_BEFORE}(?:${fragments.join('|')})${WB_AFTER}`;

const VIDEO_PATTERN = new RegExp(
  wordBounded([VIDEO_NOUNS_EN, VIDEO_NOUNS_PT, VIDEO_NOUNS_ES, VIDEO_NOUNS_FR, VIDEO_NOUNS_DE]),
  'iu'
);

// "graphic", "poster" and the render family are gate-specific (not shared
// lexicon nouns). 渲染 (zh "render") sits outside the bounded group: CJK text
// has no word boundaries, so the trailing guard would reject "渲染一个".
const IMAGE_GATE_ONLY_NOUNS =
  'graphics?|posters?|renders?|rendering|rendered|renderiz(?:a|o|ar|ando|ado|ada|ados|adas)|renderiza[çc][ãa]o|renderiza[çc][õo]es|rendus?';
const IMAGE_PATTERN = new RegExp(
  `${wordBounded([
    IMAGE_NOUNS_EN_CORE,
    IMAGE_NOUNS_EN_ILLUSTRATION,
    IMAGE_NOUNS_PT,
    IMAGE_NOUNS_PT_ILLUSTRATION,
    IMAGE_NOUNS_ES,
    IMAGE_NOUNS_ES_ILLUSTRATION,
    IMAGE_NOUNS_ES_POSTER,
    IMAGE_NOUNS_FR,
    IMAGE_NOUNS_DE,
    IMAGE_GATE_ONLY_NOUNS,
  ])}|渲染`,
  'iu'
);

// How far the guard looks for a UI/document/code object around a hit. Bounded
// so the lookbehind/lookahead stay linear on long unpunctuated prompts.
const CLAUSE_GUARD_WINDOW = 60;
const NOT_SENTENCE_END = '[^.?!;\\n]';

/**
 * Conversational image-edit continuation: a change verb within a short span
 * of a visual-only target, with no UI/document/code object nearby. Refers
 * back to media earlier in the conversation, so there is no media noun to
 * anchor on. German needs the Unicode-aware boundaries (WB_*): the regex
 * word-boundary escape is ASCII-only and never matches before "ä" in "ändere".
 */
const IMAGE_EDIT_CONTINUATION_PATTERN = (() => {
  const verbs = wordBounded([
    IMAGE_EDIT_VERBS_EN,
    IMAGE_EDIT_VERBS_PT,
    IMAGE_EDIT_VERBS_ES,
    IMAGE_EDIT_VERBS_FR,
    IMAGE_EDIT_VERBS_DE,
  ]);
  const targets = wordBounded([
    IMAGE_EDIT_TARGETS_EN,
    IMAGE_EDIT_TARGETS_PT,
    IMAGE_EDIT_TARGETS_ES,
    IMAGE_EDIT_TARGETS_FR,
    IMAGE_EDIT_TARGETS_DE,
  ]);
  const nonMediaObject = wordBounded([
    IMAGE_EDIT_NON_MEDIA_OBJECTS_EN,
    IMAGE_EDIT_NON_MEDIA_OBJECTS_PT,
    IMAGE_EDIT_NON_MEDIA_OBJECTS_ES,
    IMAGE_EDIT_NON_MEDIA_OBJECTS_FR,
    IMAGE_EDIT_NON_MEDIA_OBJECTS_DE,
  ]);
  const objectBefore = `(?<!${nonMediaObject}${NOT_SENTENCE_END}{0,${CLAUSE_GUARD_WINDOW}})`;
  const objectAfter = `(?!${NOT_SENTENCE_END}{0,${CLAUSE_GUARD_WINDOW}}${nonMediaObject})`;
  // The span between verb and target is guarded too ("make the text color
  // darker"): neither the lookbehind nor the lookahead sees inside it.
  const gap = `(?:(?!${nonMediaObject})${NOT_SENTENCE_END}){0,24}`;
  return new RegExp(`${verbs}${objectBefore}${gap}${targets}${objectAfter}`, 'iu');
})();

const TEXT_GENERATION_PATTERN = new RegExp(
  wordBounded([
    TEXT_GEN_TERMS_EN,
    TEXT_GEN_TERMS_PT,
    TEXT_GEN_TERMS_ES,
    TEXT_GEN_TERMS_FR,
    TEXT_GEN_TERMS_DE,
  ]),
  'iu'
);
const IMAGE_EDITING_PATTERN = new RegExp(
  wordBounded([
    IMAGE_EDIT_TERMS_EN,
    IMAGE_EDIT_TERMS_PT,
    IMAGE_EDIT_TERMS_ES,
    IMAGE_EDIT_TERMS_FR,
    IMAGE_EDIT_TERMS_DE,
  ]),
  'iu'
);

/**
 * Keyword families used ONLY to decide whether a request touches more than
 * one distinct capability, or names an attribute the directly-matched
 * single capability isn't known to satisfy. This is a heuristic keyword
 * table (not a model/provider list — the "never hardcode" rule targets
 * models/providers, which this never references), and it is intentionally
 * conservative: false negatives just mean the request takes the existing
 * direct route unchanged, which is the safe default.
 */
const CAPABILITY_KEYWORDS: ReadonlyArray<{ capability: string; pattern: RegExp }> = [
  { capability: 'video_generation', pattern: VIDEO_PATTERN },
  { capability: 'image_generation', pattern: IMAGE_PATTERN },
  // Tagged image_generation (not image_editing) on purpose: this gate only
  // needs "is this media-shaped", and image_editing alone never is. A lone
  // continuation therefore stays on the direct route; it routes only with a
  // second capability ("...and write a caption") or a numeric constraint.
  { capability: 'image_generation', pattern: IMAGE_EDIT_CONTINUATION_PATTERN },
  {
    capability: 'audio_generation',
    // Note: NOT \b-anchored on the left. JS \b is ASCII-only ('á' is a
    // non-word char), so "\b[áa]udio" can never match "um áudio" — the
    // position before 'á' is non-word|non-word, no boundary. The explicit
    // lookbehind/-ahead guards are the Unicode-correct word boundary.
    pattern: /(?<![A-Za-z0-9_À-ÿ])(soundtrack|music|background music|audio track|voiceover|narration|m[úu]sica|[áa]udio|[áa]udios|trilha sonora|narra[çc][ãa]o|locu[çc][ãa]o)(?![A-Za-z0-9_À-ÿ])/i,
  },
  { capability: 'text_to_speech', pattern: /\b(text[- ]to[- ]speech|read aloud|spoken)\b/i },
  { capability: 'pdf_understanding', pattern: /\b(pdf|document understanding)\b/i },
  { capability: 'web_search', pattern: /\b(search the web|look up online|latest news)\b/i },
  // Composite media+text asks ("...and then write a 50-word caption"). Neither
  // family below is in MEDIA_GENERATION_CAPABILITIES, so alone they never make
  // a request media-shaped (plain "write me a poem" still takes the direct
  // route) — they only upgrade an already-media-shaped request into the
  // multi-capability shape that warrants the planner.
  { capability: 'text_generation', pattern: TEXT_GENERATION_PATTERN },
  { capability: 'image_editing', pattern: IMAGE_EDITING_PATTERN },
  // "Render a rotating 3D model ... export as .obj" asks. There is no 3D
  // asset capability in the pool, but the honest outcome requires the
  // PLANNER (it declares the gap in unmetConstraints) — a gate refusal
  // looks identical to not having understood the ask. Like the families
  // above, this never makes a request media-shaped by itself: it only
  // upgrades an already-media-shaped request (render/photo/imagem base)
  // into the multi-capability shape that warrants the planner.
  {
    capability: '3d_model_generation',
    pattern: /\b3\s?d\b|\.obj\b|three[- ]dimensional\b/i,
  },
];

// Duration comes from the SINGLE extractor in media-generation-spec (the one
// feeding the real generation spec). A local copy here drifted: it missed
// hyphenated forms ("45-second clip"), read decade shorthands ("80s
// aesthetic") as 80 seconds, read "5 m" as minutes, and had no pt/es/fr/de
// units. RESOLUTION and ASPECT_RATIO are numeric tokens, same in every
// language, and stay local.
//
// One narrow gate-only addition sits on top of it: the terse "30s"/"60s"
// notation. The extractor refuses round decades on purpose (generation specs
// are built from arbitrary prose, where "movies from the 30s" is an era), but
// for a request this gate already knows is video or audio, "make a 30s video"
// is among the commonest duration constraints and must keep counting as one.
// Bare "5m" is NOT restored: it reads as meters or millions as often as
// minutes, and "5 min"/"5 minutes" already go through the extractor.
const SHORT_SECONDS_PATTERN = new RegExp(
  `${WB_BEFORE}(?<!\\d[.,])(\\d{1,3})\\s?s${WB_AFTER}`,
  'giu'
);
const DECADE_CUE_BEFORE_PATTERN = new RegExp(
  `(?:${WB_BEFORE}(?:${DECADE_CUES_BEFORE})\\s*|['’])$`,
  'iu'
);
const DECADE_STYLE_AFTER_PATTERN = new RegExp(
  `^[\\s-]{0,2}(?:${DECADE_STYLE_WORDS_AFTER})${WB_AFTER}`,
  'iu'
);
// Bounded windows so the cue checks stay constant-time per hit on long prompts.
const DECADE_CONTEXT_WINDOW = 16;
const SHORT_SECONDS_MIN = 1;
const SHORT_SECONDS_MAX = 600;
// Capabilities whose requests carry a duration. An image-only request never does.
const TIMED_MEDIA_CAPABILITIES: ReadonlySet<string> = new Set([
  'video_generation',
  'audio_generation',
  'music_generation',
]);

const RESOLUTION_PATTERN = /\b(4k|8k|2160p|1440p|1080p|720p|\d{3,4}\s*[x×]\s*\d{3,4})\b/i;
const ASPECT_RATIO_PATTERN = /\b(1:1|4:3|3:4|16:9|9:16|21:9)\b/i;
const AUDIO_REQUEST_PATTERN =
  /\b(with (?:audio|sound|music|a soundtrack)|add (?:audio|music|a soundtrack)|soundtrack|background music)\b/i;

export interface MediaPlannerGateResult {
  readonly route: boolean;
  /**
   * F2 (2026-10-19) — richer decision than the `route` boolean (which is
   * KEPT for existing consumers and means "route into the planner now"):
   * - 'route'     → heuristic is confident; planner should run.
   * - 'direct'    → heuristic is confident; normal pipeline.
   * - 'ambiguous' → heuristic found exactly one media capability with no
   *   numeric constraint (the 'direct' shape), BUT the triage LLM's
   *   structured plan carries evidence the regex scan missed (hidden
   *   media capabilities or extracted attributes). Callers with
   *   llmRouting enabled hand this to `classifyMediaRouting()`.
   */
  readonly decision: 'route' | 'direct' | 'ambiguous';
  readonly reason: string;
  readonly detectedCapabilities: readonly string[];
  readonly detectedConstraints: MediaConstraintSet;
}

function extractLastUserText(messages: ChatMessage[] | undefined): string {
  if (!messages) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .filter(Boolean)
        .join(' ');
    }
  }
  return '';
}

function parseShortSecondsNotation(text: string): number | undefined {
  for (const match of text.matchAll(SHORT_SECONDS_PATTERN)) {
    const seconds = Number.parseInt(match[1], 10);
    if (seconds < SHORT_SECONDS_MIN || seconds > SHORT_SECONDS_MAX) continue;
    const start = match.index ?? 0;
    const before = text.slice(Math.max(0, start - DECADE_CONTEXT_WINDOW), start);
    if (DECADE_CUE_BEFORE_PATTERN.test(before)) continue;
    const end = start + match[0].length;
    const after = text.slice(end, end + DECADE_CONTEXT_WINDOW);
    if (DECADE_STYLE_AFTER_PATTERN.test(after)) continue;
    return seconds;
  }
  return undefined;
}

function parseResolution(text: string): { width?: number; height?: number } | undefined {
  const match = text.match(RESOLUTION_PATTERN);
  if (!match) return undefined;
  const token = match[1].toLowerCase();
  if (token === '4k' || token === '2160p') return { width: 3840, height: 2160 };
  if (token === '8k') return { width: 7680, height: 4320 };
  if (token === '1440p') return { width: 2560, height: 1440 };
  if (token === '1080p') return { width: 1920, height: 1080 };
  if (token === '720p') return { width: 1280, height: 720 };
  const explicit = token.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
  if (explicit) return { width: Number(explicit[1]), height: Number(explicit[2]) };
  return undefined;
}

/**
 * Detect constraints the heuristic can extract WITHOUT an LLM call. This is
 * intentionally a coarse first pass — the planner's own model turns can
 * refine/override these once inside the loop. Absence here never blocks
 * routing on its own; it only feeds `evaluateMediaPlannerGate`'s decision.
 *
 * `detectedCapabilities` is the gate's own capability signal. Only when it
 * holds a video/audio capability is the terse "30s" notation read as a
 * duration; without it the shared extractor's result stands alone.
 */
export function detectConstraintsFromText(
  text: string,
  detectedCapabilities?: ReadonlySet<string>
): MediaConstraintSet {
  const constraints: { durationSec?: { minSec?: number }; resolution?: { width?: number; height?: number }; requireAudioTrack?: boolean } =
    {};
  let durationSec = extractDurationSeconds(text);
  if (
    durationSec === undefined &&
    detectedCapabilities &&
    [...detectedCapabilities].some((cap) => TIMED_MEDIA_CAPABILITIES.has(cap))
  ) {
    durationSec = parseShortSecondsNotation(text);
  }
  if (durationSec !== undefined) constraints.durationSec = { minSec: durationSec };
  const resolution = parseResolution(text);
  if (resolution) constraints.resolution = resolution;
  if (AUDIO_REQUEST_PATTERN.test(text)) constraints.requireAudioTrack = true;
  return constraints;
}

/**
 * Planner-relevant capabilities for the ambiguity signal: the media union
 * PLUS `file_generation` (the triage LLM's catalog names it, and with the
 * universal planner on it is planner-routable — a triage plan that sees it
 * where the regex scan saw nothing is exactly the ambiguous shape).
 * Exported for the F3 server-side `media_plan` tool offer (same "is this
 * request media-shaped at all" predicate).
 */
export const ROUTER_RELEVANT_CAPABILITIES: ReadonlySet<string> = new Set<string>([
  ...MEDIA_GENERATION_CAPABILITIES,
  'file_generation',
]);

/**
 * Deterministic ambiguity signal (F2): does the triage LLM's structured
 * plan carry media evidence the regex scan missed? Two shapes count:
 * 1. a triage stage names a planner-relevant capability the text scan did
 *    not detect;
 * 2. a media-bearing stage carries EXTRACTED attributes
 *    (duration/resolution/aspectRatio/audioRequested) while the text scan
 *    found no numeric constraint — i.e. the constraints exist but the
 *    cheap regexes missed them.
 * Returns a human-readable reason, or undefined when not ambiguous.
 */
export function detectTriageAmbiguitySignal(
  detected: ReadonlySet<string>,
  triage: import('@/types').TriageDecision | undefined,
  textHasNumericConstraint: boolean
): string | undefined {
  const stages = triage?.executionPlan?.stages ?? [];
  for (const stage of stages) {
    const stageRouterCaps = (stage.requiredCapabilities ?? []).filter((cap) =>
      ROUTER_RELEVANT_CAPABILITIES.has(cap)
    );
    const hidden = stageRouterCaps.filter((cap) => !detected.has(cap));
    if (hidden.length > 0) {
      return `triage plan names media capability the text scan did not detect: ${hidden.join(', ')}`;
    }
    if (
      !textHasNumericConstraint &&
      stageRouterCaps.length > 0 &&
      stage.generationPrompt &&
      (stage.duration !== undefined ||
        stage.resolution !== undefined ||
        stage.aspectRatio !== undefined ||
        stage.audioRequested !== undefined)
    ) {
      return 'triage stage extracted media attributes the text scan missed';
    }
  }
  return undefined;
}

/**
 * Cheap, synchronous gate: does this request warrant the planner's bounded
 * turn loop, or should it take the existing direct single-capability route
 * unchanged? No LLM call — only regex/string scanning over the last user
 * message plus a look at `context.requiredCapabilities`.
 */
export function evaluateMediaPlannerGate(
  request: ChatRequest,
  context: OrchestrationContext
): MediaPlannerGateResult {
  const text = extractLastUserText(request.messages);
  const detectedCapabilities = new Set<string>(
    CAPABILITY_KEYWORDS.filter(({ pattern }) => pattern.test(text)).map((k) => k.capability)
  );
  for (const cap of context.requiredCapabilities ?? []) {
    if (MEDIA_GENERATION_CAPABILITIES.has(cap)) detectedCapabilities.add(cap);
  }

  const constraints = detectConstraintsFromText(text, detectedCapabilities);
  const hasAttributeConstraint = hasAnyConstraint(constraints) || ASPECT_RATIO_PATTERN.test(text);

  // Only relevant when the request is media-generation-shaped at all — a
  // plain multi-capability text/search/pdf request has no business routing
  // through a MEDIA planner. Require at least one media-generation
  // capability among what was detected/declared (universal planner,
  // 2026-10-19: audio/music now count too; file_generation deliberately
  // stays OUT of MEDIA_GENERATION_CAPABILITIES so file requests keep the
  // engine's existing stage path).
  const mediaGenerationInvolved = [...detectedCapabilities].some((cap) =>
    MEDIA_GENERATION_CAPABILITIES.has(cap as Parameters<typeof MEDIA_GENERATION_CAPABILITIES.has>[0])
  );

  if (!mediaGenerationInvolved) {
    return {
      route: false,
      decision: 'direct',
      reason: 'no media-generation capability detected',
      detectedCapabilities: [...detectedCapabilities],
      detectedConstraints: constraints,
    };
  }

  if (detectedCapabilities.size > 1) {
    return {
      route: true,
      decision: 'route',
      reason: `multiple capabilities detected: ${[...detectedCapabilities].join(', ')}`,
      detectedCapabilities: [...detectedCapabilities],
      detectedConstraints: constraints,
    };
  }

  if (hasAttributeConstraint) {
    return {
      route: true,
      decision: 'route',
      reason: 'explicit numeric/attribute constraint detected alongside a media-generation request',
      detectedCapabilities: [...detectedCapabilities],
      detectedConstraints: constraints,
    };
  }

  const ambiguitySignal = detectTriageAmbiguitySignal(detectedCapabilities, context.triage, hasAnyConstraint(constraints));
  if (ambiguitySignal) {
    return {
      route: false,
      decision: 'ambiguous',
      reason: `single detected media capability, but ambiguity: ${ambiguitySignal}`,
      detectedCapabilities: [...detectedCapabilities],
      detectedConstraints: constraints,
    };
  }

  return {
    route: false,
    decision: 'direct',
    reason: 'single media-generation capability with no explicit attribute constraint',
    detectedCapabilities: [...detectedCapabilities],
    detectedConstraints: constraints,
  };
}

/**
 * Single choke point for routing into `MediaPlannerStrategy` (item 4 of the
 * planner task): checks `MEDIA_PLANNER_ENABLED` FIRST, before doing
 * any of the (cheap but non-zero) text scanning in `evaluateMediaPlannerGate`.
 * With `enabled: false`, this returns a fixed, deterministic "disabled"
 * result without touching `request`/`context` at all — the code path that
 * would invoke `MediaPlannerStrategy` is structurally unreachable, and every
 * caller (the new route in `capabilities-routes.ts`, and any future one)
 * MUST go through this function rather than calling
 * `evaluateMediaPlannerGate` directly, so the flag can never be
 * accidentally bypassed at a second call site.
 */
export function resolveMediaPlanRouting(
  request: ChatRequest,
  context: OrchestrationContext,
  enabled: boolean
): MediaPlannerGateResult {
  if (!enabled) {
    return {
      route: false,
      decision: 'direct',
      reason: 'MEDIA_PLANNER_ENABLED is false',
      detectedCapabilities: [],
      detectedConstraints: {},
    };
  }
  return evaluateMediaPlannerGate(request, context);
}

/**
 * F2: effective llmRouting — global `MEDIA_TRIAGE_LLM_ROUTING` env flag
 * first (zero I/O), then the per-org canary
 * (`mediaPlannerConfig.llmRouting`). Mirrors
 * `resolveEffectiveMediaPlannerEnabled` above, including its
 * short-circuit-first ordering.
 */
export async function resolveEffectiveMediaPlannerLlmRouting(
  organizationId: string | undefined
): Promise<boolean> {
  if (config.mediaPlanner.llmRouting) return true;
  if (!organizationId) return false;
  const orgConfig = await getMediaPlannerConfigForOrg(organizationId);
  return orgConfig.llmRouting === true;
}

/**
 * F3: effective `media_plan`-as-individual-tool — global
 * `MEDIA_PLAN_INDIVIDUAL_TOOL` env flag first (zero I/O), then the per-org
 * canary (`mediaPlannerConfig.toolAccess`). Same short-circuit-first
 * ordering as the two resolvers above.
 */
export async function resolveEffectiveMediaPlannerToolAccess(
  organizationId: string | undefined
): Promise<boolean> {
  if (config.mediaPlanner.individualTool) return true;
  if (!organizationId) return false;
  const orgConfig = await getMediaPlannerConfigForOrg(organizationId);
  return orgConfig.toolAccess === true;
}

/**
 * F3 — JSON Schema for the `media_plan` tool's parameters, used BOTH by the
 * registry registration (metadata) and by the engine's server-side tool
 * offer (the `tools[]` entry the model actually sees — the registry's
 * `parameters` field is never auto-serialized into a request's tools).
 * Deliberately minimal: `prompt` carries the composition brief (the
 * planner's LLM turns derive constraints from prose); `modalities` lets the
 * calling model declare routing hints that `deriveMediaPlanCapabilities`
 * maps onto `requiredCapabilities` before the gate runs.
 */
export const MEDIA_PLAN_TOOL_PARAM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      minLength: 1,
      maxLength: 4000,
      description:
        'The complete, self-contained media composition brief: every artifact to generate, in full detail, with any numeric constraints (duration, resolution, aspect ratio) spelled out.',
    },
    modalities: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['image', 'image-edit', 'video', 'audio', 'music', 'document', 'pdf', 'web'],
      },
      description: 'Optional declared capabilities involved, used for routing.',
    },
  },
  required: ['prompt'],
  additionalProperties: false,
};

/**
 * Effective MediaPlanner gate: the global `MEDIA_PLANNER_ENABLED` env flag
 * OR a per-org canary allowlist entry (`getMediaPlannerConfigForOrg`,
 * `Organization.settings.mediaPlannerConfig.enabled` — a SIBLING key to
 * `collectiveConfig`, never merged into `CoordinationConfig`). The global
 * flag is checked FIRST and short-circuits before touching the DB/cache at
 * all, so an org with the global flag already on never pays for an
 * org-settings lookup.
 *
 * Every caller that used to pass `config.mediaPlanner.enabled` straight
 * into `resolveMediaPlanRouting` should resolve this first instead, so a
 * named canary org gets the same effective behavior as a global flip
 * without one being required.
 */
export async function resolveEffectiveMediaPlannerEnabled(
  organizationId: string | undefined
): Promise<boolean> {
  if (config.mediaPlanner.enabled) return true;
  if (!organizationId) return false;
  const orgConfig = await getMediaPlannerConfigForOrg(organizationId);
  return orgConfig.enabled === true;
}

// ─── Native joint-collapse check (§3.3) ────────────────────────────────────

/**
 * `capabilityAttributes` reconciliation (2026-09-25): Section B
 * (`capability-attribute-projection.ts`) writes `Model.metadata.
 * capabilityAttributes` as a map keyed by capability (`{ video_generation:
 * { maxDurationSeconds, maxResolution: '4K', ... } }`), using the real
 * `VideoCapabilityAttributes`/`ImageCapabilityAttributes` shapes from
 * `provider-catalog.types.ts` — not the flat, differently-named provisional
 * shape (`maxDurationSec`, `maxResolution: {width,height}`) this file
 * originally guessed at before that field existed anywhere. Both sides
 * flagged the mismatch explicitly rather than papering over it (see
 * capability-attribute-projection.ts's own "KNOWN SHAPE MISMATCH" note);
 * this reads the real shape and reuses the real per-capability matchers
 * (`canSatisfyCapabilityAttributes`) instead of re-implementing resolution/
 * duration comparison ad hoc.
 */
function readCapabilityAttributesFor(
  model: Model,
  capability: MediaGenerationCapability
): CapabilityAttributes | undefined {
  const raw = model.metadata?.['capabilityAttributes'];
  if (!isObject(raw)) return undefined;
  const byCapability = raw as Partial<Record<MediaGenerationCapability, unknown>>;
  const attrs = byCapability[capability];
  return isObject(attrs) ? (attrs as CapabilityAttributes) : undefined;
}

export interface NativeCollapseMatch {
  readonly model: Model;
  readonly attributes: CapabilityAttributes;
}

function toCapabilityAttributeRequest(
  capability: MediaGenerationCapability,
  constraints: MediaConstraintSet | undefined
): CapabilityAttributeRequest {
  if (capability === 'image_generation') {
    return {
      width: constraints?.resolution?.width,
      height: constraints?.resolution?.height,
    } satisfies ImageAttributeRequest;
  }
  // video_generation — the only other member of MediaGenerationCapability.
  const { width, height } = constraints?.resolution ?? {};
  return {
    durationSeconds: constraints?.durationSec?.minSec,
    resolution: width !== undefined && height !== undefined ? `${width}x${height}` : undefined,
    audioRequested: constraints?.requireAudioTrack,
  } satisfies VideoAttributeRequest;
}

/**
 * Before decomposing a multi-constraint generation request into a
 * generate→gate→(mux) chain, check whether a single model already
 * satisfies every stated constraint natively. Returns `undefined`
 * (decompose as normal) whenever there is nothing to collapse (no
 * constraints) or no model declares `capabilityAttributes` for this
 * specific capability — deliberately conservative (unlike
 * `canSatisfyCapabilityAttributes`'s own fail-open default): collapsing two
 * calls into one is an optimization that should only fire on positive
 * evidence a model can do it natively, not merely "we don't know it can't".
 */
export function findNativeCollapseModel(
  models: readonly Model[],
  capability: MediaGenerationCapability,
  constraints: MediaConstraintSet | undefined
): NativeCollapseMatch | undefined {
  // Universal planner (2026-10-19): audio/music/file have no
  // capabilityAttributes matchers — collapsing into a single native call is
  // an optimization that only fires on positive evidence, and there is none
  // for these modalities (they always run the MediaConsensus path, n=1).
  if (capability !== 'video_generation' && capability !== 'image_generation') {
    return undefined;
  }
  if (!hasAnyConstraint(constraints)) return undefined;

  const request = toCapabilityAttributeRequest(capability, constraints);

  for (const model of models) {
    if (!model.capabilities.includes(capability)) continue;
    const attributes = readCapabilityAttributesFor(model, capability);
    if (!attributes) continue;
    if (!canSatisfyCapabilityAttributes(capability, attributes, request)) continue;

    return { model, attributes };
  }
  return undefined;
}
