// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-planner-types — shared types + zod schemas for `MediaPlannerStrategy`
 * (Part 2 of the media-planner work).
 *
 * Split into its own module (mirrors how Part 1 split
 * `media-deterministic-gate.ts` / `evaluation/media-judge-evaluator.types.ts`
 * out of `media-consensus-strategy.ts`) so the strategy file, the gating
 * heuristic, and the persistence repository can all import the same shapes
 * without a circular dependency.
 *
 * IMPORTANT — Part 1 dependency: this file declares STRUCTURAL, type-only
 * mirrors of `MediaConsensusStrategy`'s real public surface
 * (`api/src/core/orchestration/strategies/media-consensus-strategy.ts`).
 * That branch has NOT merged into `main` as of this PR (Part 2 was
 * built against `origin/main`), so the real class is
 * never imported here — only its shape is duplicated, verified by reading
 * that branch's source directly. A real `MediaConsensusStrategy` instance
 * already satisfies `MediaConsensusExecutor` structurally (TypeScript
 * structural typing), so once Part 1 merges, wiring a real instance in via
 * `MediaPlannerDeps.mediaConsensusExecutor` requires no changes here.
 */
import { z } from 'zod/v3';
import type { ModelCapability } from '@/types';

// ─── Media constraint set (mirrors Part 1's `MediaConstraintSet`) ─────────

export interface DurationConstraintLike {
  readonly minSec?: number;
  readonly maxSec?: number;
}

export interface ResolutionConstraintLike {
  readonly width?: number;
  readonly height?: number;
  readonly tolerancePct?: number;
}

export interface MediaConstraintSet {
  readonly durationSec?: DurationConstraintLike;
  readonly resolution?: ResolutionConstraintLike;
  readonly requireAudioTrack?: boolean;
}

/**
 * Universal-planner constraint shapes (2026-10-19, owner decision to break
 * the 2026-09-23 spec freeze). `AudioConstraintSet` covers TTS and music
 * generation (duration window, container format, voice); `FileConstraintSet`
 * covers file/document generation (target format is REQUIRED — the file
 * executor renders bytes per format and cannot guess).
 */
export interface AudioConstraintSet {
  readonly durationSec?: DurationConstraintLike;
  readonly format?: 'mp3' | 'wav' | 'opus' | 'aac';
  readonly voice?: string;
}

export type FileGenerationFormat =
  | 'csv'
  | 'json'
  | 'markdown'
  | 'docx'
  | 'xlsx'
  | 'pdf'
  | 'pptx'
  | 'zip'
  | 'code';

export interface FileConstraintSet {
  readonly format: FileGenerationFormat;
  /** Only meaningful when `format: 'code'`. */
  readonly codeLanguage?: string;
  readonly maxPages?: number;
  readonly filenameBase?: string;
}

export type PlannerConstraintSet = MediaConstraintSet | AudioConstraintSet | FileConstraintSet;

export function hasAnyConstraint(constraints: PlannerConstraintSet | undefined): boolean {
  if (!constraints) return false;
  return Boolean(
    ('durationSec' in constraints && constraints.durationSec) ||
      ('resolution' in constraints && constraints.resolution) ||
      ('requireAudioTrack' in constraints && constraints.requireAudioTrack) ||
      ('format' in constraints && constraints.format)
  );
}

// ─── MediaConsensusStrategy structural mirror (Part 1) ────────────────────

/**
 * Generation capabilities a `generate` planner action can name. The gate /
 * safety-net union (`MEDIA_GENERATION_CAPABILITIES`) deliberately EXCLUDES
 * `file_generation`: file requests keep routing through the engine's
 * existing `FILE_GEN_FORMAT_CAPS` stage detection, and the planner only
 * generates files when explicitly offered the capability (see
 * `PLANNER_UNIVERSAL_GENERATION_CAPABILITIES`).
 */
export type MediaGenerationCapability =
  | 'video_generation'
  | 'image_generation'
  | 'audio_generation'
  | 'music_generation'
  | 'file_generation';

/** Gate + safety-net union: grows with audio/music (universal planner),
 *  never with file_generation. */
export const MEDIA_GENERATION_CAPABILITIES: ReadonlySet<ModelCapability> = new Set<ModelCapability>(
  ['video_generation', 'image_generation', 'audio_generation', 'music_generation']
);

/** Full set a `MEDIA_PLANNER_UNIVERSAL_GENERATION=on` planner offers as
 *  `generate` tools (superset of the gate union — adds file_generation). */
export const PLANNER_UNIVERSAL_GENERATION_CAPABILITIES: ReadonlySet<MediaGenerationCapability> =
  new Set<MediaGenerationCapability>([
    'video_generation',
    'image_generation',
    'audio_generation',
    'music_generation',
    'file_generation',
  ]);

/**
 * Structural mirror of Part 1's `AilinArtifact`-producing result shape.
 * Deliberately loose on `candidates` (`readonly unknown[]`) — the planner
 * never inspects individual candidate records, it just persists whatever
 * Part 1 hands back as part of the audit trail.
 */
export interface MediaConsensusResultLike {
  readonly bestCandidateIndex: number | undefined;
  readonly bestArtifact?: import('@/types').AilinArtifact;
  readonly candidates: readonly unknown[];
  readonly totalJudgeCostUsd: number;
  /**
   * Mirror of `MediaConsensusResult.reportedGenerationCostUsd`: generation cost whose
   * `cost_source` is provider- or hub-reported. Costs imputed from a static pricing
   * table or a token estimate are excluded, so a fictitious price can never become the
   * cost ceiling's baseline. Optional so existing mocks keep compiling; treated as `0`
   * (no real cost observed) when absent.
   */
  readonly reportedGenerationCostUsd?: number;
  readonly totalDurationMs: number;
  readonly degraded: boolean;
  readonly degradedReason?: string;
  /** Structural mirror of Part 1's `MediaConsensusResult.qualityJudgingUnavailableReason`
   *  (Section A, 2026-09-23) — see that file's doc comment. */
  readonly qualityJudgingUnavailableReason?: string;
}

export interface MediaConsensusRequestLike {
  readonly capability: MediaGenerationCapability;
  readonly prompt: string;
  readonly stageName: string;
  readonly stageIndex: number;
  readonly videoOptions?: Record<string, unknown>;
  readonly imageOptions?: Record<string, unknown>;
  readonly constraints?: PlannerConstraintSet;
  readonly candidateCount?: number;
  readonly userContext: import('@/types').OrchestrationContext;
  readonly requestId: string;
}

/**
 * Structural interface `MediaPlannerStrategy` depends on for generation
 * actions. A real `MediaConsensusStrategy` (Part 1) satisfies this without
 * modification — see the module doc comment above.
 */
export interface MediaConsensusExecutor {
  execute(request: MediaConsensusRequestLike): Promise<MediaConsensusResultLike>;
}

// ─── Planner action schema (zod — structurally enforces unmetConstraints[]) ─

const MediaConstraintSetSchema = z
  .object({
    durationSec: z
      .object({
        minSec: z.number().positive().optional(),
        maxSec: z.number().positive().optional(),
      })
      .strict()
      .optional(),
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
  .strict();

/** Dispatch a non-generation capability through `executeCapabilityByPlan`. */
const CapabilityCallActionSchema = z.object({
  kind: z.literal('capability_call'),
  capability: z.string().min(1),
  body: z.record(z.unknown()).optional(),
  reasoning: z.string().optional(),
});

/**
 * Constraint shapes accepted on a `generate` action, discriminated at
 * runtime by the capability (see the superRefine below): video/image take
 * the media set, audio/music the audio set, file the file set. The union +
 * cross-check keeps a malformed combination (e.g. `file_generation` without
 * a `format`) out of the dispatch code, which can then narrow defensively
 * instead of re-validating.
 */
const GenerateConstraintsSchema = z.union([
  MediaConstraintSetSchema,
  z
    .object({
      durationSec: z
        .object({
          minSec: z.number().positive().optional(),
          maxSec: z.number().positive().optional(),
        })
        .strict()
        .optional(),
      format: z.enum(['mp3', 'wav', 'opus', 'aac']).optional(),
      voice: z.string().max(100).optional(),
    })
    .strict(),
  z
    .object({
      format: z.enum(['csv', 'json', 'markdown', 'docx', 'xlsx', 'pdf', 'pptx', 'zip', 'code']),
      codeLanguage: z.string().max(40).optional(),
      maxPages: z.number().int().positive().max(500).optional(),
      filenameBase: z.string().max(120).optional(),
    })
    .strict(),
]);

/** Dispatch a generation-heavy step through `MediaConsensusStrategy`.
 *  (Cross-field validation lives on `PlannerActionSchema` below — zod v3's
 *  `discriminatedUnion` requires plain `ZodObject` members.) */
const GenerateActionSchema = z.object({
  kind: z.literal('generate'),
  capability: z.enum([
    'video_generation',
    'image_generation',
    'audio_generation',
    'music_generation',
    'file_generation',
  ]),
  prompt: z.string().min(1),
  constraints: GenerateConstraintsSchema.optional(),
  reasoning: z.string().optional(),
});

/** Objective image constraints checked by `image-deterministic-gate.ts` —
 *  mirrors `MediaConstraintSetSchema`'s shape (duration/resolution/audio)
 *  but for the two things a still image actually has: dimensions and
 *  file format. See `image-capability-attributes.ts` for the TS-level
 *  type this schema's shape is kept in sync with. */
const ImageEditConstraintSetSchema = z
  .object({
    dimensions: z
      .object({
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
        tolerancePct: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
    format: z.string().min(1).optional(),
  })
  .strict();

/**
 * Dispatch an `image_editing` step through the deterministic-gate +
 * vision-judge + bounded-retry cycle (Section D). ADDITIVE next to
 * `capability_call` / `generate` / `final` — none of those three schemas
 * or their dispatch code are modified by this action kind's existence.
 *
 * `sourceArtifactIndex` references `PlannerState.artifacts` (0-based).
 * When omitted, `MediaPlannerStrategy` uses the MOST RECENT artifact
 * (`state.artifacts.length - 1`) — the common case of "edit what was just
 * generated." An LLM planner action is a small JSON object, not a place to
 * smuggle megabytes of base64 image data, which is why this references an
 * artifact by index instead of carrying image bytes inline.
 *
 * The same action also covers a VIDEO edit. The `video_editing` capability
 * exists end to end in the live registry (`capability-registry.ts`),
 * `capabilities-routes.ts`'s generation branch, and provider adapters
 * (BytePlus Seedance, RunwayML, Google Veo all accept a `video` reference
 * input). `MediaPlannerStrategy` picks `image_editing` vs `video_editing` at
 * dispatch time by reading the referenced source artifact's `modality`;
 * there is no separate action kind or discriminant field here.
 * `constraints` is therefore a union: the image shape (dimensions/format,
 * checked by the deterministic image gate) or the video shape
 * (duration/resolution, the SAME `MediaConstraintSetSchema` a `generate`
 * video action already accepts). The video shape is currently advisory: the
 * edit is requested with `response_format: 'url'` and
 * `runDeterministicMediaGate` only probes inline `b64_json` bytes, so a
 * video edit succeeds when the provider returns a usable artifact, not when
 * the artifact was verified against the constraints.
 */
const EditActionSchema = z.object({
  kind: z.literal('edit'),
  prompt: z.string().min(1),
  sourceArtifactIndex: z.number().int().min(0).optional(),
  constraints: z.union([ImageEditConstraintSetSchema, MediaConstraintSetSchema]).optional(),
  reasoning: z.string().optional(),
});

/**
 * Terminal action. `unmetConstraints` is REQUIRED (an empty array is a
 * valid value meaning "nothing unmet") — per the architecture's explicit
 * decision that this field is structurally enforced, not left to prompt
 * convention. Parsing a final action missing the field throws a ZodError.
 */
const FinalActionSchema = z.object({
  kind: z.literal('final'),
  content: z.string().min(1),
  unmetConstraints: z.array(z.string()),
  reasoning: z.string().optional(),
});

export const PlannerActionSchema = z
  .discriminatedUnion('kind', [
    CapabilityCallActionSchema,
    GenerateActionSchema,
    EditActionSchema,
    FinalActionSchema,
  ])
  .superRefine((value, ctx) => {
    if (value.kind !== 'generate') return;
    const cap = value.capability;
    const constraints = value.constraints as Record<string, unknown> | undefined;
    const has = (key: string) =>
      Boolean(constraints) && Object.prototype.hasOwnProperty.call(constraints, key);
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['constraints', path], message });

    if (cap === 'file_generation') {
      if (!has('format')) {
        issue(
          'format',
          'file_generation actions require constraints.format (the file renderer cannot guess a format)'
        );
      }
      for (const key of ['durationSec', 'resolution', 'requireAudioTrack', 'voice']) {
        if (has(key)) issue(key, `"${key}" is not a valid constraint for file_generation`);
      }
      return;
    }
    if (cap === 'audio_generation' || cap === 'music_generation') {
      for (const key of ['resolution', 'requireAudioTrack']) {
        if (has(key)) issue(key, `"${key}" is not a valid constraint for ${cap}`);
      }
      return;
    }
    // video/image: voice/format belong to audio/file generation.
    for (const key of ['voice', 'format']) {
      if (has(key)) issue(key, `"${key}" is not a valid constraint for ${cap}`);
    }
  });

export type PlannerAction = z.infer<typeof PlannerActionSchema>;
export type CapabilityCallAction = z.infer<typeof CapabilityCallActionSchema>;
export type GenerateAction = z.infer<typeof GenerateActionSchema>;
export type EditAction = z.infer<typeof EditActionSchema>;
export type FinalAction = z.infer<typeof FinalActionSchema>;

// ─── Turn / state / budget (the persisted audit trail — §3.3) ─────────────

export type PlannerTurnOutcome =
  | {
      readonly type: 'capability_result';
      readonly capability: string;
      readonly success: boolean;
      readonly summary: string;
      readonly executionPath?: string;
      readonly fallbackUsed?: boolean;
      /**
       * Bounded, sanitized excerpt of what the capability returned (text,
       * transcript, search results…; binary payloads named, never inlined).
       * Read back by the planner on its next turn as untrusted data, so a
       * web_search or transcription result can actually be used.
       */
      readonly resultExcerpt?: string;
      /** True when the excerpt was cut to fit its token budget. */
      readonly resultTruncated?: boolean;
    }
  | {
      readonly type: 'document_review_result';
      readonly capability: string;
      readonly success: boolean;
      readonly summary: string;
      readonly pageCount: number;
      readonly issueCount: number;
      readonly degraded?: boolean;
    }
  | {
      readonly type: 'generation_result';
      readonly capability: MediaGenerationCapability;
      readonly success: boolean;
      readonly summary: string;
      readonly degraded?: boolean;
      readonly hasArtifact: boolean;
      readonly qualityJudgingUnavailableReason?: string;
    }
  | {
      readonly type: 'edit_result';
      readonly success: boolean;
      /** How many generate→gate→judge cycles were attempted (1..maxEditAttempts). */
      readonly attempts: number;
      readonly summary: string;
      readonly hasArtifact: boolean;
    }
  | {
      readonly type: 'native_collapse';
      readonly capability: MediaGenerationCapability;
      readonly modelId: string;
      readonly summary: string;
      readonly hasArtifact: boolean;
    }
  | { readonly type: 'final'; readonly unmetConstraints: readonly string[] }
  | { readonly type: 'error'; readonly message: string };

export interface PlannerTurn {
  readonly turnIndex: number;
  readonly action: PlannerAction | undefined; // undefined when the planner-model call itself failed/parsed invalid
  readonly rawActionParseError?: string;
  readonly outcome: PlannerTurnOutcome;
  readonly durationMs: number;
  readonly costUsd: number;
}

export interface PlannerBudget {
  /** Provisional default, needs a real product/cost decision before raising.
   *  Per the architecture spec (§8): "Planner turn/round cap: default 3."
   *  Configurable via `MEDIA_PLANNER_MAX_TURNS` / `config.mediaPlanner.maxTurns`. */
  readonly maxTurns: number;
  /** Provisional default, needs a real product/cost decision before raising.
   *  Per the architecture spec (§8): "Cost ceiling: express as a
   *  multiplier of the cost of a single candidate generation call for the
   *  capability in question ... NOT a fixed currency amount." Configurable
   *  via `MEDIA_PLANNER_COST_CEILING_MULTIPLIER` / `config.mediaPlanner.costCeilingMultiplier`. */
  readonly costCeilingMultiplier: number;
}

export type PlannerStopReason = 'final' | 'turn_cap_exhausted' | 'cost_ceiling_exhausted' | 'error';

export interface PlannerState {
  readonly originalRequest: string;
  readonly turns: PlannerTurn[];
  readonly artifacts: import('@/types').AilinArtifact[];
  readonly budget: PlannerBudget;
}
