// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaConsensusStrategy — the media-generation sibling of `ConsensusStrategy`.
 *
 * Per the published architecture: "every generation-heavy step (a video, an
 * image, a document draft) is produced by a MediaConsensusStrategy — N
 * candidates, judged independently, best selected — a direct sibling of
 * ConsensusStrategy". Unlike `ConsensusStrategy`, there is no synthesis step
 * — media candidates aren't combined into one, so the pipeline is strictly
 * generate → deterministic-gate → independent critics → outlier-filter →
 * pick-best, reusing `detectOutlier` from the SAME module `ConsensusStrategy`
 * uses for its own voters.
 *
 * This class does NOT extend `BaseStrategy` and is NOT registered with the
 * orchestration engine's strategy dispatch — per the phased build plan, it
 * is a callable invoked BY `MediaPlannerStrategy`'s generate-type actions
 * (a later build phase), not a top-level strategy a request routes to directly.
 * It therefore carries none of `BaseStrategy`'s chat-model machinery
 * (adapters, `ModelExecution`, prompt-slot bandits) — its unit of work is a
 * media-generation call, not a chat completion.
 *
 * Generation: calls the EXISTING `VideoOrchestrationService.generateVideo()`
 * / `ImagesOrchestrationService.generateImages()` methods N times
 * independently (never reimplemented here). Each result is wrapped as an
 * `AilinArtifact`, exactly the shape `orchestration-engine.ts`'s
 * `executeMediaGenerationStage` already produces.
 *
 * Judging: role-differentiated, ASYMMETRIC-VISIBILITY critics
 * (`spec_compliance`, `artifact_quality`, `tone`) evaluate each candidate
 * INDEPENDENTLY via `MediaJudgeEvaluator` — never live debate ("debate-style
 * convergence measurably collapses diversity for subjective creative
 * judgment", per the architecture). Their verdicts are reconciled after the
 * fact by `reconcileCriticResults`, a pure function producing one
 * `composite` `EvaluationResult` per candidate.
 *
 * Gating: `runDeterministicMediaGate` (objective, ffprobe-backed) runs
 * BEFORE any critic call — a candidate that fails an objective constraint
 * never reaches the (paid) judge step.
 */
import type { AilinArtifact, OrchestrationContext } from '@/types';
import { logger } from '@/utils/logger';
import { isReportedCostSource, type CostSource } from '@/services/cost-normalization-service';
import {
  type VideoOrchestrationService,
  type VideoGenerationOptions,
  type VideoResult,
} from '@/services/video-orchestration-service';
import {
  type ImagesOrchestrationService,
  type ImageGenerationOptions,
  type ImageResult,
} from '@/services/images-orchestration-service';
import {
  extractFrames,
  MediaProcessingError,
  MediaToolkitUnavailableError,
} from '@/services/media/ffmpeg-media-toolkit';
import {
  runDeterministicMediaGate,
  type DeterministicGateResult,
  type MediaConstraintSet,
} from './media-deterministic-gate';
import { runFileDeterministicGate, type FileGateResult } from './file-deterministic-gate';
import type { PlannerConstraintSet } from './media-planner-types';
import { detectOutlier, type OutlierDetectionResult } from './consensus/consensus-outlier-detector';
import type {
  EvaluationResult,
  EvaluationVerdict,
  MediaCandidateArtifact,
  StrategyEvaluationTask,
  StrategyOutputEvaluator,
} from './evaluation/strategy-output-evaluator';
import type { MediaCriticRole } from './evaluation/media-judge-evaluator.types';
import {
  applyBestOfNGuard,
  BESTOFN_JUDGES_SKIPPED_REASON,
} from '@/services/modality/media-bestofn-guard';

const log = logger.child({ component: 'media-consensus-strategy' });

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Provisional default, needs a real product/cost decision before raising.
 * Per the architecture spec (§8, decisions applied for this build):
 * "MediaConsensusStrategy candidate count N: default 2." Configurable via
 * `MEDIA_CONSENSUS_CANDIDATE_COUNT` and/or the constructor/request override
 * below so it can be tuned without a code change.
 */
export const MEDIA_CONSENSUS_DEFAULT_CANDIDATE_COUNT = positiveIntFromEnv(
  'MEDIA_CONSENSUS_CANDIDATE_COUNT',
  2
);

/**
 * Provisional default, needs a real product/cost decision before raising.
 * How many frames a video candidate is sampled down to before a vision
 * critic sees it — independent of `MEDIA_CONSENSUS_CANDIDATE_COUNT`.
 */
export const MEDIA_CONSENSUS_DEFAULT_JUDGE_FRAME_COUNT = positiveIntFromEnv(
  'MEDIA_CONSENSUS_JUDGE_FRAME_COUNT',
  4
);

export type MediaGenerationCapability =
  | 'video_generation'
  | 'image_generation'
  | 'audio_generation'
  | 'music_generation'
  | 'file_generation';

/**
 * Structural shapes for the universal-planner (2026-10-19) generation
 * executors. `AudioServiceLike`/`MusicServiceLike` mirror the real
 * `AudioOrchestrationService`/`MusicOrchestrationService` public methods;
 * `FileInvokerLike` mirrors the `generateFile`/`storeArtifact` half of the
 * shared `CapabilityInvoker` — all three keep this module free of runtime
 * imports from `@/services/*` (same circular-import-avoidance posture as
 * `capability-invoker.ts`'s own `*ServiceLike` types).
 */
export interface AudioServiceLike {
  synthesizeSpeech(options: {
    text: string;
    voice?: string;
    format?: 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';
    userContext: OrchestrationContext;
    requestId: string;
  }): Promise<{
    audioBuffer: Buffer;
    modelUsed: string;
    provider: string;
    format: string;
  }>;
}

export interface MusicServiceLike {
  generateMusic(options: {
    prompt?: string;
    userContext: OrchestrationContext;
    requestId: string;
  }): Promise<{
    audioBuffer: Buffer;
    modelUsed: string;
    provider: string;
    durationMs: number;
    format: string;
  }>;
}

export interface FileInvokerLike {
  generateFile(options: {
    format: 'csv' | 'json' | 'markdown' | 'docx' | 'xlsx' | 'pdf' | 'pptx' | 'zip' | 'code';
    prompt: string;
    filenameBase?: string;
    userContext: OrchestrationContext;
    requestId: string;
  }): Promise<{ buffer: Buffer; filename: string; mimeType: string; model?: string }>;
  storeArtifact(options: {
    buffer: Buffer;
    filename: string;
    purpose?: string;
    userContext: OrchestrationContext;
    requestId: string;
  }): Promise<{ url: string; fileId: string; expiresAt: number }>;
}

/**
 * Non-visual generation capabilities run n=1 and skip critics entirely
 * (there is no audio/file critic role today): a consensus pick between two
 * paid audio candidates with no judge to arbitrate is doubled cost for an
 * arbitrary winner.
 */
const NON_VISUAL_GENERATION_CAPABILITIES: ReadonlySet<MediaGenerationCapability> = new Set([
  'audio_generation',
  'music_generation',
  'file_generation',
]);

/**
 * One role-differentiated critic. Each critic gets its OWN evaluator
 * instance (typically a `MediaJudgeEvaluator` configured with a distinct
 * `criticRole`) so critics never share state — the asymmetric-visibility
 * property is structural, not just a convention: critic B's `evaluate()`
 * call has no way to see critic A's `EvaluationResult`.
 */
export interface MediaCriticConfig {
  readonly role: MediaCriticRole;
  readonly evaluator: StrategyOutputEvaluator;
  /** Reconciliation weight. Default 1 (equal weighting across critics). */
  readonly weight?: number;
}

export interface MediaConsensusRequest {
  readonly capability: MediaGenerationCapability;
  readonly prompt: string;
  /** Mirrors `AilinArtifact.stage_name` / `stage_index` — this strategy is
   *  meant to be invoked from within a (planner) stage, not standalone. */
  readonly stageName: string;
  readonly stageIndex: number;
  readonly videoOptions?: Omit<VideoGenerationOptions, 'n' | 'prompt' | 'userContext' | 'requestId'>;
  readonly imageOptions?: Partial<
    Omit<ImageGenerationOptions, 'n' | 'prompt' | 'userContext' | 'requestId'>
  >;
  /** Objective constraints checked by the deterministic gate BEFORE any
   *  critic runs. Absent/partial is fine — the gate fails open on what it
   *  can't check (see `media-deterministic-gate.ts` and, for `file`
   *  candidates, `file-deterministic-gate.ts`). */
  readonly constraints?: PlannerConstraintSet;
  /** Per-call override of the constructor's candidate count. */
  readonly candidateCount?: number;
  readonly userContext: OrchestrationContext;
  readonly requestId: string;
  readonly evaluationTask?: StrategyEvaluationTask;
}

export interface MediaCandidateRecord {
  readonly index: number;
  readonly artifact: AilinArtifact;
  readonly generationDurationMs: number;
  /** ffprobe gate (video/image/audio) or magic-byte gate (file) — the two
   *  shapes share status/violations/notes; only the violation constraint
   *  names differ. */
  readonly gate: DeterministicGateResult | FileGateResult;
  readonly criticResults: ReadonlyArray<{
    readonly role: MediaCriticRole;
    readonly result: EvaluationResult;
  }>;
  readonly reconciledEvaluation: EvaluationResult;
  readonly outlierDetection: OutlierDetectionResult;
}

export interface MediaConsensusResult {
  readonly bestCandidateIndex: number | undefined;
  readonly bestArtifact: AilinArtifact | undefined;
  /** Full audit trail — every candidate generated, gated, and judged. Feeds
   *  the persisted plan artifact described in the architecture's §3.3. */
  readonly candidates: readonly MediaCandidateRecord[];
  /** Billable judge-call cost across all critics and all candidates. */
  readonly totalJudgeCostUsd: number;
  /**
   * Billable generation cost across all N candidates (every candidate is a
   * real, paid provider call, not just the winner) — sourced from each
   * candidate artifact's `cost_usd` via `computeModalityCost`
   * (`video`/`images-orchestration-service.ts`, wired 2026-09-27). Most
   * candidates resolve to an absent/`null` `cost_usd` today (provider
   * responses rarely carry a raw cost or token count for image/video
   * generation). The sum can include figures `normalizeCost` estimated from token
   * counts or a pricing table (see each artifact's `cost_source`) and it
   * undercounts real spend; use `reportedGenerationCostUsd` for the provider-reported
   * subset.
   */
  readonly totalGenerationCostUsd: number;
  /**
   * Portion of `totalGenerationCostUsd` whose artifact `cost_source` is
   * `provider_reported` or `hub_reported`. Costs imputed from a pricing table or a
   * token estimate, and artifacts with no provenance, are excluded: this is the only
   * generation figure safe to use as a real spend or baseline signal.
   */
  readonly reportedGenerationCostUsd: number;
  readonly totalDurationMs: number;
  /** True when every candidate was an outlier (gate failure, generation
   *  failure, or a `fail` verdict) and the "best" pick is a degraded
   *  fallback rather than a validated winner. */
  readonly degraded: boolean;
  readonly degradedReason?: string;
  /** Section A (2026-09-23) non-silent-degradation requirement: set by the
   *  caller (`buildMediaCritics`) when it could not resolve a
   *  vision-capable judge model to wire critics with. Independent of
   *  `degraded` — this can be set even when candidates pass gating and one
   *  is still picked (deterministically, without judge input); it exists so
   *  the persisted plan audit trail can say WHY quality judging didn't run,
   *  rather than a caller having to infer it from an empty `criticResults`
   *  array on every candidate. */
  readonly qualityJudgingUnavailableReason?: string;
}

export class MediaConsensusStrategy {
  private readonly critics: readonly MediaCriticConfig[];
  private readonly candidateCount: number;
  private readonly qualityJudgingUnavailableReason?: string;

  constructor(
    private readonly deps: {
      readonly videoService?: VideoOrchestrationService;
      readonly imagesService?: ImagesOrchestrationService;
      /** Universal planner (2026-10-19): TTS executor for `audio_generation`. */
      readonly audioService?: AudioServiceLike;
      /** Universal planner (2026-10-19): music executor for `music_generation`. */
      readonly musicService?: MusicServiceLike;
      /** Universal planner (2026-10-19): file renderer + artifact storage
       *  for `file_generation` (and URL promotion for audio/music bytes). */
      readonly fileInvoker?: FileInvokerLike;
      readonly critics?: readonly MediaCriticConfig[];
      readonly candidateCount?: number;
      readonly qualityJudgingUnavailableReason?: string;
    } = {}
  ) {
    this.critics = deps.critics ?? [];
    this.candidateCount = deps.candidateCount ?? MEDIA_CONSENSUS_DEFAULT_CANDIDATE_COUNT;
    this.qualityJudgingUnavailableReason = deps.qualityJudgingUnavailableReason;
  }

  async execute(request: MediaConsensusRequest): Promise<MediaConsensusResult> {
    const startTime = Date.now();
    const isNonVisual = NON_VISUAL_GENERATION_CAPABILITIES.has(request.capability);
    // Non-visual capabilities always run a single candidate (see the
    // NON_VISUAL_GENERATION_CAPABILITIES doc) — an injected candidateCount
    // is deliberately ignored for them.
    const requestedN = isNonVisual ? 1 : Math.max(1, request.candidateCount ?? this.candidateCount);
    // MEDIA_BESTOFN_GUARD_MODE: in enforce a visual request runs one candidate
    // and no judge unless MEDIA_BESTOFN_ALLOW_DEFAULT opts in. Shadow and off
    // return the requested values untouched.
    const bestOfN = applyBestOfNGuard({
      capability: request.capability,
      requestedCandidates: requestedN,
      judgeCount: this.critics.length,
    });
    const n = bestOfN.candidateCount;

    if (request.capability === 'video_generation' && !this.deps.videoService) {
      throw new Error(
        'MediaConsensusStrategy: video_generation requested but no VideoOrchestrationService was injected'
      );
    }
    if (request.capability === 'image_generation' && !this.deps.imagesService) {
      throw new Error(
        'MediaConsensusStrategy: image_generation requested but no ImagesOrchestrationService was injected'
      );
    }
    if (request.capability === 'audio_generation' && !this.deps.audioService) {
      throw new Error(
        'MediaConsensusStrategy: audio_generation requested but no audioService was injected'
      );
    }
    if (request.capability === 'music_generation' && !this.deps.musicService) {
      throw new Error(
        'MediaConsensusStrategy: music_generation requested but no musicService was injected'
      );
    }
    if (request.capability === 'file_generation' && !this.deps.fileInvoker) {
      throw new Error(
        'MediaConsensusStrategy: file_generation requested but no fileInvoker was injected'
      );
    }

    log.info(
      {
        requestId: request.requestId,
        capability: request.capability,
        candidateCount: n,
        criticCount: this.critics.length,
      },
      'MediaConsensusStrategy executing'
    );

    const generations = await Promise.all(
      Array.from({ length: n }, (_, index) => this.generateCandidate(request, index))
    );

    const evalTask: StrategyEvaluationTask = request.evaluationTask ?? {
      userMessageExcerpt: request.prompt.slice(0, 200),
    };

    const candidates: MediaCandidateRecord[] = await Promise.all(
      generations.map((gen) =>
        this.evaluateCandidate(gen, request.constraints, evalTask, bestOfN.skipJudges)
      )
    );

    const totalJudgeCostUsd = candidates.reduce(
      (sum, c) => sum + c.criticResults.reduce((s, cr) => s + (cr.result.judgeCostUsd ?? 0), 0),
      0
    );
    const totalGenerationCostUsd = candidates.reduce(
      (sum, c) => sum + (c.artifact.cost_usd ?? 0),
      0
    );
    const reportedGenerationCostUsd = candidates.reduce(
      (sum, c) =>
        sum + (isReportedCostSource(c.artifact.cost_source) ? (c.artifact.cost_usd ?? 0) : 0),
      0
    );

    const nonOutliers = candidates.filter((c) => !c.outlierDetection.outlier);
    const pool = nonOutliers.length > 0 ? nonOutliers : candidates;
    const best = pickBestCandidate(pool);
    const degraded = nonOutliers.length === 0 && candidates.length > 0;

    log.info(
      {
        requestId: request.requestId,
        candidateCount: candidates.length,
        validCandidateCount: nonOutliers.length,
        bestCandidateIndex: best?.index,
        degraded,
        totalJudgeCostUsd,
        totalGenerationCostUsd,
        reportedGenerationCostUsd,
      },
      'MediaConsensusStrategy completed'
    );

    return {
      bestCandidateIndex: best?.index,
      bestArtifact: best?.artifact,
      candidates,
      totalJudgeCostUsd,
      totalGenerationCostUsd,
      reportedGenerationCostUsd,
      totalDurationMs: Date.now() - startTime,
      degraded,
      degradedReason: degraded ? 'all_candidates_outliers' : undefined,
      qualityJudgingUnavailableReason: isNonVisual
        ? `no_judge_for_modality:${request.capability}`
        : bestOfN.skipJudges
          ? BESTOFN_JUDGES_SKIPPED_REASON
          : this.qualityJudgingUnavailableReason,
    };
  }

  // ─── Generation ─────────────────────────────────────────────────────

  private async generateCandidate(
    request: MediaConsensusRequest,
    index: number
  ): Promise<{
    index: number;
    artifact: AilinArtifact;
    durationMs: number;
    /** For `file` candidates the objective gate runs HERE (bytes are only
     *  in hand pre-upload) and travels with the record. */
    preGate?: DeterministicGateResult | FileGateResult;
  }> {
    const startedAt = Date.now();
    const candidateRequestId = `${request.requestId}-cand-${index}`;
    const errorArtifact = (message: string, durationMs: number): AilinArtifact => ({
      modality: modalityForCapability(request.capability),
      stage_name: request.stageName,
      stage_index: request.stageIndex,
      error: message,
      duration_ms: durationMs,
    });
    try {
      if (request.capability === 'video_generation') {
        const result = await this.deps.videoService!.generateVideo({
          ...request.videoOptions,
          prompt: request.prompt,
          n: 1,
          userContext: request.userContext,
          requestId: candidateRequestId,
        });
        const durationMs = Date.now() - startedAt;
        return { index, artifact: videoResultToArtifact(result, request, durationMs), durationMs };
      }

      if (request.capability === 'image_generation') {
        const result = await this.deps.imagesService!.generateImages({
          size: '1024x1024',
          quality: 'standard',
          responseFormat: 'url',
          style: 'vivid',
          ...request.imageOptions,
          prompt: request.prompt,
          n: 1,
          userContext: request.userContext,
          requestId: candidateRequestId,
        });
        const durationMs = Date.now() - startedAt;
        return { index, artifact: imageResultToArtifact(result, request, durationMs), durationMs };
      }

      if (request.capability === 'audio_generation') {
        const constraints = (request.constraints ?? {}) as Partial<import('./media-planner-types').AudioConstraintSet>;
        const result = await this.deps.audioService!.synthesizeSpeech({
          text: request.prompt,
          ...(constraints.voice ? { voice: constraints.voice } : {}),
          ...(constraints.format ? { format: constraints.format } : {}),
          userContext: request.userContext,
          requestId: candidateRequestId,
        });
        const durationMs = Date.now() - startedAt;
        return {
          index,
          artifact: await audioBufferToArtifact(result, request, durationMs, this.deps.fileInvoker),
          durationMs,
        };
      }

      if (request.capability === 'music_generation') {
        const result = await this.deps.musicService!.generateMusic({
          prompt: request.prompt,
          userContext: request.userContext,
          requestId: candidateRequestId,
        });
        const durationMs = Date.now() - startedAt;
        const artifact = await audioBufferToArtifact(result, request, durationMs, this.deps.fileInvoker);
        return { index, artifact, durationMs };
      }

      // request.capability === 'file_generation'
      const constraints = request.constraints as
        | import('./media-planner-types').FileConstraintSet
        | undefined;
      const rendered = await this.deps.fileInvoker!.generateFile({
        format: constraints!.format,
        prompt: request.prompt,
        ...(constraints?.filenameBase ? { filenameBase: constraints.filenameBase } : {}),
        userContext: request.userContext,
        requestId: candidateRequestId,
      });
      // Objective gate BEFORE upload, while the bytes are in hand — the
      // uploaded artifact is delivered by URL only (inline base64 broke an
      // SSE response in the 2026-09-30 incident), so a post-upload gate
      // would have nothing to probe.
      const fileGate = runFileDeterministicGate(rendered.buffer, rendered.filename, constraints);
      let artifact: AilinArtifact;
      try {
        const stored = await this.deps.fileInvoker!.storeArtifact({
          buffer: rendered.buffer,
          filename: rendered.filename,
          userContext: request.userContext,
          requestId: candidateRequestId,
        });
        artifact = {
          modality: 'file',
          stage_name: request.stageName,
          stage_index: request.stageIndex,
          url: stored.url,
          filename: rendered.filename,
          mime_type: rendered.mimeType,
          provider: 'files-storage',
          model: rendered.model,
          duration_ms: Date.now() - startedAt,
          metadata: { fileGate },
        };
      } catch (storeErr) {
        // Unconfigured bucket / storage outage: graceful inline fallback
        // (same posture as ensureArtifactDeliveryUrl) — the gate verdict
        // above still applies to these bytes.
        const message = storeErr instanceof Error ? storeErr.message : String(storeErr);
        log.warn(
          { requestId: candidateRequestId, error: message },
          'MediaConsensusStrategy: file artifact storage failed — inlining bytes as fallback'
        );
        artifact = {
          modality: 'file',
          stage_name: request.stageName,
          stage_index: request.stageIndex,
          b64_json: rendered.buffer.toString('base64'),
          filename: rendered.filename,
          mime_type: rendered.mimeType,
          model: rendered.model,
          duration_ms: Date.now() - startedAt,
          metadata: { fileGate },
        };
      }
      return { index, artifact, durationMs: Date.now() - startedAt, preGate: fileGate };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        { requestId: candidateRequestId, index, error: message },
        'MediaConsensusStrategy: candidate generation failed'
      );
      return {
        index,
        artifact: errorArtifact(message, durationMs),
        durationMs,
      };
    }
  }

  // ─── Gate + judge ───────────────────────────────────────────────────

  private async evaluateCandidate(
    gen: {
      index: number;
      artifact: AilinArtifact;
      durationMs: number;
      preGate?: DeterministicGateResult | FileGateResult;
    },
    constraints: PlannerConstraintSet | undefined,
    evalTask: StrategyEvaluationTask,
    skipJudges = false
  ): Promise<MediaCandidateRecord> {
    // File candidates were gated at generation time (bytes never leave in
    // hand after upload); audio/music/video/image go through the ffprobe gate.
    const gate =
      gen.preGate ??
      (await runDeterministicMediaGate(
        gen.artifact,
        constraints as MediaConstraintSet | undefined
      ));
    const executionFailed = Boolean(gen.artifact.error);

    // Deterministic gate outranks the (paid, subjective) judge for objective
    // constraints — a candidate that fails it never reaches a critic call.
    if (executionFailed || gate.status === 'fail') {
      const reconciled: EvaluationResult = {
        scoringMode: 'composite',
        evaluatorId: 'media-consensus-reconciler',
        score: 0,
        verdict: 'fail',
        structural: {
          nonEmpty: !executionFailed,
          meetsMinLength: true,
          executionError: executionFailed,
        },
        notes: executionFailed
          ? `generation failed: ${gen.artifact.error}`
          : `deterministic gate failed: ${gate.violations
              .map((v) => `${v.constraint} expected ${v.expected}, got ${v.actual}`)
              .join('; ')}`,
        validationStatus: 'fully_validated',
      };
      const outlierDetection = detectOutlier({
        executionFailed,
        evaluation: reconciled,
        modelId: `candidate-${gen.index}`,
      });
      return {
        index: gen.index,
        artifact: gen.artifact,
        generationDurationMs: gen.durationMs,
        gate,
        criticResults: [],
        reconciledEvaluation: reconciled,
        outlierDetection,
      };
    }

    const sampledFrames = await sampleFramesForCandidate(gen.artifact);
    const candidateArtifact: MediaCandidateArtifact = {
      kind: 'media',
      artifact: gen.artifact,
      sampledFrames,
    };

    // Independent critic calls — asymmetric visibility is structural: each
    // `evaluate()` call receives only the candidate, never sibling verdicts.
    // Audio/file candidates are skipped entirely (no critic role exists for
    // those modalities — paying for a vision critic to guess at a waveform
    // or a spreadsheet would fabricate signal); the result-level
    // `qualityJudgingUnavailableReason` (`no_judge_for_modality:<cap>`) is
    // what records the skip for the audit trail.
    const isNonVisualCandidate =
      gen.artifact.modality === 'audio' || gen.artifact.modality === 'file';
    // `skipJudges`: the best-of-N guard (enforce) runs one candidate, so a judge
    // call would select nothing.
    const skipCritics = isNonVisualCandidate || skipJudges;
    const criticResults = skipCritics
      ? []
      : await Promise.all(
          this.critics.map(async (critic) => ({
            role: critic.role,
            result: await critic.evaluator.evaluate({
              task: evalTask,
              output: '',
              strategyName: 'media-consensus',
              role: 'voter' as const,
              candidate: candidateArtifact,
            }),
          }))
        );

    const reconciled = reconcileCriticResults(criticResults, this.critics);
    const outlierDetection = detectOutlier({
      executionFailed: false,
      evaluation: reconciled,
      modelId: `candidate-${gen.index}`,
    });

    return {
      index: gen.index,
      artifact: gen.artifact,
      generationDurationMs: gen.durationMs,
      gate,
      criticResults,
      reconciledEvaluation: reconciled,
      outlierDetection,
    };
  }
}

// ─── Module-level pure helpers (exported for tests) ────────────────────

/**
 * Reconcile independent critic verdicts into a single `composite`
 * `EvaluationResult`, AFTER THE FACT — never via live debate (see module
 * doc). Score is a weight-average of critics that emitted one; verdict is
 * conservative (`fail` beats `uncertain` beats `pass`) since a generated
 * media candidate is comparatively expensive to have gotten wrong.
 */
export function reconcileCriticResults(
  criticResults: ReadonlyArray<{ readonly role: MediaCriticRole; readonly result: EvaluationResult }>,
  critics: readonly MediaCriticConfig[]
): EvaluationResult {
  if (criticResults.length === 0) {
    return {
      scoringMode: 'unavailable',
      evaluatorId: 'media-consensus-reconciler',
      score: undefined,
      verdict: 'uncertain',
      structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      notes: 'no critics configured',
      validationStatus: 'unavailable',
    };
  }

  const weightByRole = new Map(critics.map((c) => [c.role, c.weight ?? 1] as const));
  let weightedSum = 0;
  let weightTotal = 0;
  let anyFail = false;
  let anyUncertain = false;

  for (const { role, result } of criticResults) {
    if (result.verdict === 'fail') anyFail = true;
    else if (result.verdict === 'uncertain') anyUncertain = true;
    if (result.score !== undefined) {
      const weight = weightByRole.get(role) ?? 1;
      weightedSum += result.score * weight;
      weightTotal += weight;
    }
  }

  const score = weightTotal > 0 ? weightedSum / weightTotal : undefined;
  const verdict: EvaluationVerdict = anyFail ? 'fail' : anyUncertain ? 'uncertain' : 'pass';
  const validationStatus = criticResults.some((c) => c.result.validationStatus === 'fully_validated')
    ? 'fully_validated'
    : 'unavailable';

  return {
    scoringMode: 'composite',
    evaluatorId: 'media-consensus-reconciler',
    score,
    verdict,
    structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
    subResults: criticResults.map((c) => ({ name: c.role, result: c.result })),
    validationStatus,
    notes: `reconciled from ${criticResults.length} independent critic(s)`,
  };
}

/** Pick the highest-`reconciledEvaluation.score` candidate from `pool`. An
 *  `undefined` score ranks last (treated as `-Infinity`), so a scored
 *  candidate always beats an unscored one; the first survivor wins when
 *  none is scored — stable, deterministic for a given generation order. */
export function pickBestCandidate(
  pool: readonly MediaCandidateRecord[]
): MediaCandidateRecord | undefined {
  if (pool.length === 0) return undefined;
  return pool.reduce((acc, cur) => {
    const a = acc.reconciledEvaluation.score ?? -Infinity;
    const b = cur.reconciledEvaluation.score ?? -Infinity;
    return b > a ? cur : acc;
  });
}

/**
 * Sample frames for a visual candidate, reusing
 * `services/media/ffmpeg-media-toolkit.ts` — NEVER reimplemented here. An
 * image candidate's single "frame" is the image itself (no ffmpeg needed);
 * a video candidate is sampled down to
 * `MEDIA_CONSENSUS_DEFAULT_JUDGE_FRAME_COUNT` frames. Returns `undefined`
 * (never throws) when there are no bytes to sample or the ffmpeg toolchain
 * is unavailable — `MediaJudgeEvaluator` degrades to `unavailable` rather
 * than fabricating a verdict without frames.
 */
export async function sampleFramesForCandidate(
  artifact: AilinArtifact
): Promise<readonly string[] | undefined> {
  if (!artifact.b64_json) return undefined;
  if (artifact.modality === 'image') {
    return [artifact.b64_json];
  }
  if (artifact.modality !== 'video') return undefined;

  try {
    const buffer = Buffer.from(artifact.b64_json, 'base64');
    if (buffer.length === 0) return undefined;
    const filename = artifact.filename ?? 'candidate.mp4';
    const frames = await extractFrames(buffer, filename, {
      maxFrames: MEDIA_CONSENSUS_DEFAULT_JUDGE_FRAME_COUNT,
    });
    return frames.map((f) => f.buffer.toString('base64'));
  } catch (err) {
    if (err instanceof MediaToolkitUnavailableError || err instanceof MediaProcessingError) {
      log.warn(
        { error: err.message },
        'MediaConsensusStrategy: frame sampling unavailable, judging without frames'
      );
      return undefined;
    }
    // An unexpected error (e.g. invalid base64) — degrade rather than crash
    // the whole candidate evaluation.
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ error: message }, 'MediaConsensusStrategy: unexpected frame-sampling failure');
    return undefined;
  }
}

function modalityForCapability(capability: MediaGenerationCapability): AilinArtifact['modality'] {
  switch (capability) {
    case 'video_generation':
      return 'video';
    case 'image_generation':
      return 'image';
    case 'audio_generation':
    case 'music_generation':
      return 'audio';
    case 'file_generation':
      return 'file';
  }
}

/**
 * Wrap a TTS/music audio buffer as an `AilinArtifact`, promoting the bytes
 * to a signed storage URL whenever a fileInvoker is available (inline base64
 * degraded an entire SSE response in the 2026-09-30 incident — URL delivery
 * is the scalable channel; inline remains the graceful fallback when
 * storage is unavailable).
 */
async function audioBufferToArtifact(
  result: { audioBuffer: Buffer; modelUsed: string; provider: string; format: string },
  request: MediaConsensusRequest,
  durationMs: number,
  fileInvoker: FileInvokerLike | undefined
): Promise<AilinArtifact> {
  const base: AilinArtifact = {
    modality: 'audio',
    stage_name: request.stageName,
    stage_index: request.stageIndex,
    provider: result.provider,
    model: result.modelUsed,
    mime_type: `audio/${result.format}`,
    duration_ms: durationMs,
  };
  if (!result.audioBuffer || result.audioBuffer.length === 0) {
    return { ...base, error: 'audio generation returned no usable output' };
  }
  if (fileInvoker) {
    try {
      const stored = await fileInvoker.storeArtifact({
        buffer: result.audioBuffer,
        filename: `${request.stageName}-${Date.now()}.${result.format || 'mp3'}`,
        userContext: request.userContext,
        requestId: request.requestId,
      });
      return { ...base, url: stored.url };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        { requestId: request.requestId, error: message },
        'MediaConsensusStrategy: audio artifact storage failed — inlining bytes as fallback'
      );
    }
  }
  return { ...base, b64_json: result.audioBuffer.toString('base64') };
}

/** Carries the cost and its provenance onto the artifact; absent stays absent. */
function artifactCostFields(result: {
  cost?: number | null;
  costSource?: CostSource;
}): Pick<AilinArtifact, 'cost_usd' | 'cost_source'> {
  if (typeof result.cost !== 'number') return {};
  return {
    cost_usd: result.cost,
    ...(result.costSource ? { cost_source: result.costSource } : {}),
  };
}

function videoResultToArtifact(
  result: VideoResult,
  request: MediaConsensusRequest,
  durationMs: number
): AilinArtifact {
  const video = result.videos[0];
  if (!video || (!video.url && !video.b64_json)) {
    return {
      modality: 'video',
      stage_name: request.stageName,
      stage_index: request.stageIndex,
      error: 'video generation returned no usable output',
      duration_ms: durationMs,
      provider: result.provider,
      model: result.modelUsed,
    };
  }
  return {
    modality: 'video',
    stage_name: request.stageName,
    stage_index: request.stageIndex,
    url: video.url,
    b64_json: video.b64_json,
    provider: result.provider,
    model: result.modelUsed,
    duration_ms: durationMs,
    ...artifactCostFields(result),
  };
}

function imageResultToArtifact(
  result: ImageResult,
  request: MediaConsensusRequest,
  durationMs: number
): AilinArtifact {
  const image = result.images[0];
  if (!image || (!image.url && !image.b64_json)) {
    return {
      modality: 'image',
      stage_name: request.stageName,
      stage_index: request.stageIndex,
      error: 'image generation returned no usable output',
      duration_ms: durationMs,
      provider: result.provider,
      model: result.modelUsed,
    };
  }
  return {
    modality: 'image',
    stage_name: request.stageName,
    stage_index: request.stageIndex,
    url: image.url,
    b64_json: image.b64_json,
    revised_prompt: image.revised_prompt,
    provider: result.provider,
    model: result.modelUsed,
    duration_ms: durationMs,
    ...artifactCostFields(result),
  };
}
