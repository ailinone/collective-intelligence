// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaPlannerStrategy — a thin agentic sequencing layer
 * over the existing capability surface.
 *
 * Per the published architecture (§3.1): treats each capability as a
 * callable tool dispatched through `executeCapabilityByPlan`
 * (non-generation actions) or `MediaConsensusStrategy` (generation-heavy
 * steps — a video, an image), running a BOUNDED turn loop whose final
 * response schema hard-requires an `unmetConstraints[]` field.
 *
 * Gated entirely behind `MEDIA_PLANNER_ENABLED` (default false) — see
 * `media-planner-gate.ts`'s `resolveMediaPlanRouting`, the single choke
 * point every caller must go through. With the flag off, that function
 * short-circuits before any heuristic text-scanning runs, so this class is
 * never reached.
 *
 * ── Part 1 dependency (media-consensus-strategy) ───────────────────────
 * This file was built against `origin/main`, which does NOT yet contain
 * Part 1's `MediaConsensusStrategy`. Rather than import a file that
 * doesn't exist on this branch, generation actions are dispatched through
 * the STRUCTURAL `MediaConsensusExecutor` interface declared in
 * `media-planner-types.ts` (a verified mirror of Part 1's real public
 * shape — see that file's doc comment). `MediaPlannerDeps.mediaConsensusExecutor`
 * is optional; when absent (true today, on `main`), a `generate` action
 * degrades to an `unmetConstraints` entry instead of throwing — the same
 * fail-open-on-missing-dependency posture the rest of this architecture
 * commits to for the not-yet-landed catalog fields. Once Part 1
 * merges, the caller wiring this strategy up (see the new route in
 * `capabilities-routes.ts`) should construct a real `MediaConsensusStrategy`
 * and pass it in — no change needed here, by construction.
 */
import { nanoid } from 'nanoid';
import { imageSize } from 'image-size';
import { ensureArtifactDeliveryUrl } from '../artifact-delivery';
import { safeFetch, EgressBlockedError } from '@/broadcast/infrastructure/destinations/safe-http';
import type {
  AilinArtifact,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
} from '@/types';
import { BaseStrategy, safeResponseContent, type StrategyMetadata } from '../base-strategy';
import {
  getCapabilityExecutionPlan,
  listCapabilityDefinitions,
  type CapabilityExecutionPlan,
} from '@/core/capabilities/capability-registry';
import {
  getCapabilityExecutionService,
  type CapabilityExecutionResult,
  type CapabilityExecutionService,
} from '@/services/capability-execution-service';
import type {
  CapabilityModeResult,
  CapabilityRequestBody,
} from '@/routes/capabilities/capabilities-routes';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import { findNativeCollapseModel } from './media-planner-gate';
import { runInsideMediaPlanner } from './media-planner-reentry-guard';
import { LANGUAGE_MIRROR_DIRECTIVE } from '../prompts/language-directive';
import type { MediaConstraintSet } from './media-planner-types';
import { persistMediaPlanRun } from './media-planner-repository';
import { runImageDeterministicGate, type ImageEditConstraintSet } from './image-deterministic-gate';
import type { EvaluationResult } from './evaluation/strategy-output-evaluator';
import {
  MEDIA_GENERATION_CAPABILITIES,
  PlannerActionSchema,
  type MediaConsensusExecutor,
  type MediaGenerationCapability,
  type PlannerAction,
  type PlannerBudget,
  type PlannerState,
  type PlannerStopReason,
  type PlannerTurn,
  type PlannerTurnOutcome,
} from './media-planner-types';
import type { DocumentReviewExecutor, DocumentReviewRequest } from './document-review-strategy';
import { wrapUntrustedModelOutput } from '@/core/coordination/collective-prompt-safety';

const log = logger.child({ component: 'media-planner-strategy' });

/** Bounded repair round-trips for a schema-invalid planner action before the turn is consumed as an error. */
const PLANNER_ACTION_PARSE_ATTEMPTS = 2;

// ─── Dependency injection ──────────────────────────────────────────────

/**
 * Dispatch one non-generation capability through the UNMODIFIED
 * `executeCapabilityByPlan` (capabilities-routes.ts). The route layer binds
 * `envelope` / the live `FastifyRequest` (when it has one) / `requestId` /
 * the constructed services object via closure — this strategy only ever
 * supplies `plan` + `body` + the request-scoped `context` per action.
 * `context` is always the SAME `OrchestrationContext` this strategy's own
 * `execute()` already received (chat/triage safety-net callers have no
 * live `FastifyRequest` to derive one from, so it must travel as a normal
 * call-time argument, not be re-derived from a request each mode function
 * used to do internally — see capabilities-routes.ts's `executeCapabilityByPlan`
 * doc comment for the full rationale).
 */
export type CapabilityDispatcher = (
  plan: CapabilityExecutionPlan,
  body: CapabilityRequestBody,
  context: OrchestrationContext
) => Promise<{ result: CapabilityModeResult; fallbackUsed: boolean }>;

/**
 * Structural interface for the before/after image-edit judge (Section D).
 * `MediaJudgeEvaluator.evaluateImageEdit` already satisfies this shape —
 * TypeScript structural typing means a real instance can be passed in with
 * no adapter code, exactly like `MediaConsensusExecutor` above.
 */
export interface ImageEditJudge {
  evaluateImageEdit(input: {
    readonly editInstruction: string;
    readonly preArtifact: AilinArtifact;
    readonly postArtifact: AilinArtifact;
  }): Promise<EvaluationResult>;
}

export interface MediaPlannerDeps {
  readonly capabilityDispatcher?: CapabilityDispatcher;
  readonly mediaConsensusExecutor?: MediaConsensusExecutor;
  /** Optional — when absent, `pdf_understanding` capability_call actions
   *  dispatch exactly as before (raw extraction, no critic review). See
   *  document-review-strategy.ts. */
  readonly documentReviewExecutor?: DocumentReviewExecutor;
  /** Falls back to the real singleton (`getCapabilityExecutionService()`) —
   *  only overridden in tests. */
  readonly capabilityExecutionService?: Pick<CapabilityExecutionService, 'executeWithCapabilities'>;
  /** Overrides `config.mediaPlanner.maxTurns` for this instance (tests). */
  readonly maxTurns?: number;
  /** Overrides `config.mediaPlanner.costCeilingMultiplier` for this instance (tests). */
  readonly costCeilingMultiplier?: number;
  /** Forwarded to `mediaConsensusExecutor.execute()` as `candidateCount` when set. */
  readonly candidateCount?: number;
  /** Injectable clock for deterministic duration assertions in tests. */
  readonly now?: () => number;
  /** Optional before/after vision-judge for `edit` actions (Section D). When
   *  absent, an edit that passes the deterministic gate is accepted without
   *  a subjective quality check — the same fail-open-on-missing-dependency
   *  posture `generate` already has for `mediaConsensusExecutor`. */
  readonly imageEditJudge?: ImageEditJudge;
  /** Bounded retry count for `edit` actions. Default 2, per the approved
   *  design ("Bounded retry: ... up to 2 times"). */
  readonly maxEditAttempts?: number;
  /** Universal planner (2026-10-19, `MEDIA_PLANNER_UNIVERSAL_GENERATION`):
   *  generation capabilities offered as `generate` tools beyond the
   *  video/image baseline (audio/music/file). Absent/undefined = legacy
   *  behavior, byte-identical to the pre-universal planner (manifest, prompt
   *  and dispatch all fall back). A `generate` action naming a capability
   *  outside this set fails closed as a `generation_result success:false`
   *  turn, which the planner declares in `unmetConstraints`. */
  readonly allowedGenerationCapabilities?: ReadonlySet<MediaGenerationCapability>;
}

// ─── Small local helpers ────────────────────────────────────────────────

function extractLastUserText(request: ChatRequest): string {
  const messages = request.messages ?? [];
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

/**
 * A reference image attached to the triggering user turn (multimodal
 * `image_url` content part), by URL: a `data:` URI or a fetchable
 * `http(s)://` URL. Everything else is out of scope on purpose.
 */
interface UserImageAttachment {
  readonly url: string;
}

/** `stage_name` of the artifact seeded from a user-attached reference image. */
const USER_REFERENCE_STAGE_NAME = 'media-plan-user-reference';

/** Appended to the planner's view of the request when a reference image was seeded. */
const REFERENCE_IMAGE_PLANNER_NOTE =
  '[A reference image was attached to this message and is available as artifact index 0. Use the "edit" action with sourceArtifactIndex: 0 to edit it directly, instead of generating a new image from scratch, unless the user explicitly asked for something unrelated to that image.]';

function isUserReferenceArtifact(artifact: AilinArtifact): boolean {
  return artifact.stage_name === USER_REFERENCE_STAGE_NAME;
}

/**
 * `extractLastUserText` above only reads the `text` parts of the last user
 * message, so a multimodal `image_url` part ("edit this photo...") never
 * reached the planner and `runImageEdit` always failed with "no artifact has
 * been produced yet to edit". This reads the same last user message, looking
 * for the first `image_url` part instead of text.
 */
function extractLastUserImageAttachment(request: ChatRequest): UserImageAttachment | undefined {
  const messages = request.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const content = message.content;
    if (!Array.isArray(content)) return undefined;
    for (const part of content) {
      if (part.type === 'image_url' && part.image_url?.url) {
        return { url: part.image_url.url };
      }
    }
    return undefined;
  }
  return undefined;
}

/** Decoded-bytes cap for a user-attached reference image. Matches the ~10MB
 *  binary (~13MB base64) inline-delivery cap orchestration-engine.ts already
 *  applies to generated media. */
const MAX_REFERENCE_IMAGE_BYTES = 10 * 1024 * 1024;
const REFERENCE_IMAGE_FETCH_TIMEOUT_MS = 10_000;

/**
 * Verify the bytes are an actually decodable image, not just a response that
 * claims to be one via Content-Type or a `data:` URI with an arbitrary mime
 * label. `image-size` is the same header-only reader `image-deterministic-gate.ts`
 * uses; a throw means "not a real image", never a crash.
 */
function looksLikeRealImage(buffer: Buffer): boolean {
  try {
    imageSize(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a user-attached `image_url` into a seed `AilinArtifact` usable as
 * an edit source. Two shapes only:
 *   - `data:<mime>;base64,<payload>`: decoded inline, no network call.
 *   - `http(s)://...`: fetched through `safeFetch`, the shared SSRF-safe
 *     egress guard (DNS-pinned connect, loopback/private/link-local/metadata
 *     addresses denied on every hop including redirects, bounded body). The
 *     URL is user-controlled, so it must never go through a bare `fetch()`.
 * Anything else (unsupported scheme, blocked egress, over the cap, not an
 * actual image) returns `undefined` instead of throwing: the planner then
 * behaves as before (no seed artifact, `edit` fails closed with its existing
 * "no artifact has been produced yet" message).
 */
async function resolveUserImageAttachmentArtifact(
  attachment: UserImageAttachment,
  requestId: string
): Promise<AilinArtifact | undefined> {
  const dataUriMatch = attachment.url.match(/^data:([^;,]+);base64,(.+)$/s);
  if (dataUriMatch) {
    const [, mimeType, base64] = dataUriMatch;
    const approxBytes = Math.ceil((base64.length * 3) / 4);
    if (approxBytes > MAX_REFERENCE_IMAGE_BYTES) {
      log.warn(
        { requestId, approxBytes },
        'User-attached reference image data URI exceeds size cap; ignoring attachment'
      );
      return undefined;
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!looksLikeRealImage(buffer)) {
      log.warn(
        { requestId },
        'User-attached reference image data URI is not a decodable image; ignoring attachment'
      );
      return undefined;
    }
    return {
      modality: 'image',
      stage_name: USER_REFERENCE_STAGE_NAME,
      stage_index: -1,
      b64_json: base64,
      mime_type: mimeType,
    };
  }

  if (!/^https?:\/\//i.test(attachment.url)) {
    log.warn(
      { requestId, scheme: attachment.url.split(':')[0] },
      'User-attached reference image uses an unsupported URL scheme; ignoring attachment'
    );
    return undefined;
  }

  try {
    const response = await safeFetch(attachment.url, {
      method: 'GET',
      timeoutMs: REFERENCE_IMAGE_FETCH_TIMEOUT_MS,
      maxResponseBytes: MAX_REFERENCE_IMAGE_BYTES,
    });
    if (response.status < 200 || response.status >= 300) {
      log.warn(
        { requestId, status: response.status },
        'Failed to fetch user-attached reference image; ignoring attachment'
      );
      return undefined;
    }
    const contentType = response.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('image/')) {
      log.warn(
        { requestId, contentType },
        'User-attached reference image URL did not return an image content-type; ignoring attachment'
      );
      return undefined;
    }
    if (!looksLikeRealImage(response.body)) {
      log.warn(
        { requestId },
        'User-attached reference image URL did not return a decodable image; ignoring attachment'
      );
      return undefined;
    }
    return {
      modality: 'image',
      stage_name: USER_REFERENCE_STAGE_NAME,
      stage_index: -1,
      b64_json: response.body.toString('base64'),
      mime_type: contentType,
    };
  } catch (err) {
    if (err instanceof EgressBlockedError) {
      log.warn(
        { requestId, reason: err.reason },
        'User-attached reference image URL blocked by the SSRF egress guard; ignoring attachment'
      );
    } else {
      log.warn(
        { requestId, error: getErrorMessage(err) },
        'Error fetching user-attached reference image; ignoring attachment'
      );
    }
    return undefined;
  }
}

function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1] : trimmed;
}

/**
 * `CapabilityModeResult.data` is `unknown` (it's built generically for
 * every capability's response shape) — narrow it defensively rather than
 * trusting the JSON shape blindly. Mirrors the response shape
 * `capabilities-routes.ts`'s `image_editing` branch actually returns:
 * `{ data: { data: Array<{ url?, b64_json?, revised_prompt? }> } }`.
 */
function extractEditedArtifact(
  result: CapabilityModeResult,
  action: Extract<PlannerAction, { kind: 'edit' }>
): AilinArtifact {
  const outer = result.data as { data?: unknown } | undefined;
  const images = Array.isArray(outer?.data) ? (outer.data as Array<Record<string, unknown>>) : [];
  const first = images[0];
  const url = typeof first?.url === 'string' ? first.url : undefined;
  const b64Json = typeof first?.b64_json === 'string' ? first.b64_json : undefined;
  if (!first || (!url && !b64Json)) {
    return {
      modality: 'image',
      stage_name: 'media-plan-edit',
      stage_index: 0,
      error: 'image edit call returned no usable output',
    };
  }
  return {
    modality: 'image',
    stage_name: 'media-plan-edit',
    stage_index: 0,
    url,
    b64_json: b64Json,
    revised_prompt: typeof first.revised_prompt === 'string' ? first.revised_prompt : undefined,
    provider: result.resolvedProvider,
    model: result.resolvedModel,
    metadata: { editInstruction: action.prompt },
  };
}

/**
 * Video counterpart of {@link extractEditedArtifact}. `capabilities-routes.ts`'s
 * `video_editing` branch (shared with `video_generation`/`video_to_video`/
 * `image_to_video`) returns the SAME outer shape (`{ data: { data:
 * Array<{ url?, b64_json? }> } }`, via `services.video.generateVideo`'s
 * `VideoResult.videos`), only `url`/`b64_json` instead of a
 * `revised_prompt`-bearing image record.
 */
function extractEditedVideoArtifact(
  result: CapabilityModeResult,
  action: Extract<PlannerAction, { kind: 'edit' }>
): AilinArtifact {
  const outer = result.data as { data?: unknown } | undefined;
  const videos = Array.isArray(outer?.data) ? (outer.data as Array<Record<string, unknown>>) : [];
  const first = videos[0];
  const url = typeof first?.url === 'string' ? first.url : undefined;
  const b64Json = typeof first?.b64_json === 'string' ? first.b64_json : undefined;
  if (!first || (!url && !b64Json)) {
    return {
      modality: 'video',
      stage_name: 'media-plan-edit',
      stage_index: 0,
      error: 'video edit call returned no usable output',
    };
  }
  return {
    modality: 'video',
    stage_name: 'media-plan-edit',
    stage_index: 0,
    url,
    b64_json: b64Json,
    provider: result.resolvedProvider,
    model: result.resolvedModel,
    metadata: { editInstruction: action.prompt },
  };
}

/**
 * `EditAction.constraints` is a union of the image shape
 * (`dimensions`/`format`) and the video shape (`durationSec`/`resolution`/
 * `requireAudioTrack`), see `media-planner-types.ts`'s doc comment on
 * `EditActionSchema`. `runImageDeterministicGate` only understands the
 * image shape, so narrow here rather than widening that gate's own type to
 * accept a shape it never checks.
 */
function asImageEditConstraints(
  constraints: Extract<PlannerAction, { kind: 'edit' }>['constraints']
): ImageEditConstraintSet | undefined {
  if (!constraints) return undefined;
  if (
    'durationSec' in constraints ||
    'resolution' in constraints ||
    'requireAudioTrack' in constraints
  ) {
    return undefined;
  }
  return constraints as ImageEditConstraintSet;
}

interface PdfCapabilityResultData {
  readonly text: string;
  readonly metadata: { readonly pageCount: number };
}

/** Narrow, defensive guard — `CapabilityModeResult.data` is typed `unknown`.
 *  Returns `undefined` (never throws) on anything that doesn't look like a
 *  pdf_understanding result, so the caller falls through to the unchanged
 *  plain `capability_result` outcome. */
function extractPdfCapabilityData(data: unknown): PdfCapabilityResultData | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const rec = data as Record<string, unknown>;
  if (typeof rec.text !== 'string' || rec.text.trim().length === 0) return undefined;
  const metadata = rec.metadata;
  const pageCount =
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof (metadata as Record<string, unknown>).pageCount === 'number'
      ? ((metadata as Record<string, unknown>).pageCount as number)
      : 0;
  return { text: rec.text, metadata: { pageCount } };
}

function buildChatResponse(
  content: string,
  model: string,
  finishReason: 'stop' | 'length' = 'stop'
): ChatResponse {
  return {
    id: `media-plan-${nanoid()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
  };
}

/** Token budget for a capability result read back by the planner. */
function capabilityResultMaxTokens(): number {
  const n = Number(process.env.MEDIA_PLANNER_CAPABILITY_RESULT_MAX_TOKENS);
  return Number.isFinite(n) && n >= 100 ? Math.min(Math.floor(n), 20_000) : 1_500;
}

const BINARY_RUN = /(?:data:[\w/+.-]+;base64,)?[A-Za-z0-9+/=]{512,}/g;

/**
 * A capability's `result.data`, reduced to what the planner can use as text:
 * JSON with base64/data-URL runs replaced by a size note, bounded by an
 * estimated-token budget with the cut stated. Never throws.
 */
export function summarizeCapabilityResultData(
  data: unknown
): { resultExcerpt?: string; resultTruncated?: boolean } {
  if (data === undefined || data === null) return {};
  let text: string;
  try {
    text = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  } catch {
    return {};
  }
  if (typeof text !== 'string') return {};
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed === '{}' || trimmed === '[]') return {};
  const maxChars = capabilityResultMaxTokens() * 4;
  // Bound before the regex scan so a huge payload cannot cost unbounded work.
  const bounded = text.length > maxChars * 8 ? text.slice(0, maxChars * 8) : text;
  const compact = bounded.replace(BINARY_RUN, (run) => `[binary payload, ${run.length} chars omitted]`);
  if (compact.length <= maxChars && bounded.length === text.length) {
    return { resultExcerpt: compact };
  }
  const kept = compact.slice(0, maxChars);
  const omittedTokens = Math.max(1, Math.ceil((text.length - kept.length) / 4));
  return {
    resultExcerpt: `${kept}\n[… result truncated: about ${omittedTokens} more tokens not shown …]`,
    resultTruncated: true,
  };
}

function summarizeTurnForTranscript(turn: PlannerTurn): string {
  const outcome = turn.outcome;
  switch (outcome.type) {
    case 'capability_result': {
      const head = `Turn ${turn.turnIndex}: called capability "${outcome.capability}" — ${outcome.success ? 'succeeded' : 'failed'} (${outcome.summary})`;
      if (!outcome.resultExcerpt) return head;
      const block = wrapUntrustedModelOutput(`${outcome.capability}_result`, outcome.resultExcerpt);
      return block ? `${head}\nResult${outcome.resultTruncated ? ' (truncated)' : ''}:\n${block}` : head;
    }
    case 'document_review_result':
      return `Turn ${turn.turnIndex}: document review via "${outcome.capability}" — ${outcome.success ? 'succeeded' : 'failed'}${outcome.degraded ? ' (degraded)' : ''} (${outcome.pageCount} pages, ${outcome.issueCount} issue(s)): ${outcome.summary}`;
    case 'generation_result':
      return `Turn ${turn.turnIndex}: generated via "${outcome.capability}" — ${outcome.success ? 'succeeded' : 'failed'}${outcome.degraded ? ' (degraded)' : ''} (${outcome.summary})`;
    case 'edit_result':
      return outcome.success
        ? `Turn ${turn.turnIndex}: image edit verified after ${outcome.attempts} attempt(s) (${outcome.summary})`
        : `Turn ${turn.turnIndex}: image edit FAILED verification after ${outcome.attempts} attempt(s) — you MUST name this in the final action's unmetConstraints (${outcome.summary})`;
    case 'native_collapse':
      return `Turn ${turn.turnIndex}: model "${outcome.modelId}" natively satisfies constraints for "${outcome.capability}" — skipped decomposition (${outcome.summary})`;
    case 'final':
      return `Turn ${turn.turnIndex}: final response produced (unmetConstraints: ${outcome.unmetConstraints.length > 0 ? outcome.unmetConstraints.join('; ') : 'none'})`;
    case 'error':
      return `Turn ${turn.turnIndex}: error — ${outcome.message}`;
  }
}

// ─── System prompt + tool manifest ─────────────────────────────────────

interface PlannerToolManifestEntry {
  readonly capability: string;
  readonly kind: 'generate' | 'capability_call';
  readonly maturity: string;
}

/**
 * Built dynamically from the LIVE capability registry
 * (`listCapabilityDefinitions()`, itself derived from `CAPABILITY_OVERRIDES`
 * in `capability-registry.ts`) — never a hardcoded capability list. Only
 * capabilities the registry marks `supportsExecute` are offered as tools.
 */
export function buildPlannerToolManifest(
  allowedGenerationCapabilities?: ReadonlySet<MediaGenerationCapability>
): PlannerToolManifestEntry[] {
  const entries: PlannerToolManifestEntry[] = listCapabilityDefinitions()
    .filter((definition) => definition.supportsExecute)
    .map((definition) => ({
      capability: definition.id,
      kind:
        (allowedGenerationCapabilities ?? MEDIA_GENERATION_CAPABILITIES).has(definition.id) &&
        MEDIA_GENERATION_CAPABILITIES.has(definition.id)
          ? 'generate'
          : 'capability_call',
      maturity: definition.maturity,
    }));

  if (!allowedGenerationCapabilities) return entries;

  // Universal planner: offer the extra generation capabilities (audio/music/
  // file) even though the capability registry doesn't carry them as
  // `supportsExecute` execute-routes — a `generate` action dispatches through
  // MediaConsensusStrategy, not through the registry.
  const present = new Set(entries.map((e) => e.capability));
  for (const capability of allowedGenerationCapabilities) {
    if (present.has(capability)) continue;
    entries.push({ capability, kind: 'generate', maturity: 'experimental' });
  }
  return entries;
}

function buildPlannerSystemPrompt(
  manifest: readonly PlannerToolManifestEntry[],
  turnIndex: number,
  maxTurns: number
): string {
  const generateTools = manifest.filter((t) => t.kind === 'generate');
  const callTools = manifest.filter((t) => t.kind === 'capability_call');
  const generateCapabilityNames = generateTools.map((t) => t.capability);
  // Per-modality constraint documentation — the legacy video/image-only
  // planner rendered EXACTLY the two strings below; keep them byte-identical
  // when no universal capabilities are offered (flag-off characterization).
  const isUniversal = !(
    generateCapabilityNames.length === 2 &&
    generateCapabilityNames.includes('video_generation') &&
    generateCapabilityNames.includes('image_generation')
  );
  const generateSchemaLine = isUniversal
    ? '  {"kind":"generate","capability":"<one of: ' +
      generateCapabilityNames.join('|') +
      '">,"prompt":"...","constraints"?:{"durationSec"?:{"minSec"?:number,"maxSec"?:number},"resolution"?:{"width"?:number,"height"?:number,"tolerancePct"?:number},"requireAudioTrack"?:boolean,"format"?:"mp3"|"wav"|"opus"|"aac","voice"?:"string","codeLanguage"?:"string","maxPages"?:number,"filenameBase"?:"string"},"reasoning"?:"..."} — constraints depend on the capability: video/image take durationSec/resolution/requireAudioTrack; audio_generation and music_generation take durationSec/format/voice; file_generation REQUIRES format ("csv"|"json"|"markdown"|"docx"|"xlsx"|"pdf"|"pptx"|"zip"|"code", plus codeLanguage for "code", maxPages for "pdf")'
    : '  {"kind":"generate","capability":"video_generation"|"image_generation","prompt":"...","constraints"?:{"durationSec"?:{"minSec"?:number,"maxSec"?:number},"resolution"?:{"width"?:number,"height"?:number,"tolerancePct"?:number},"requireAudioTrack"?:boolean},"reasoning"?:"..."}';
  const missingCapabilityExample = isUniversal
    ? 'a capability not in the tool lists above'
    : 'a dedicated music-generation capability';
  return [
    'You are the planning layer for a multi-modal media composition request.',
    'You decompose the request into a bounded sequence of tool calls and finish with a single JSON final response.',
    '',
    `This is turn ${turnIndex + 1} of at most ${maxTurns}.`,
    '',
    'Available generation tools (dispatched through a multi-candidate, judged consensus pipeline):',
    generateTools.map((t) => `- ${t.capability} (${t.maturity})`).join('\n') || '(none)',
    '',
    'Available non-generation capability tools:',
    callTools.map((t) => `- ${t.capability} (${t.maturity})`).join('\n') || '(none)',
    '',
    'Respond with EXACTLY ONE JSON object, no prose, no markdown fences, matching one of:',
    generateSchemaLine,
    '  {"kind":"edit","prompt":"...describe the edit...","sourceArtifactIndex"?:number,"constraints"?:{"dimensions"?:{"width"?:number,"height"?:number,"tolerancePct"?:number},"format"?:"png"|"jpeg"|"webp"|"..."},"reasoning"?:"..."} — use this (NOT capability_call) whenever the user wants to EDIT an existing image or video; sourceArtifactIndex may point to an image or a video artifact produced earlier (default: the most recent one), and the edit runs on that artifact\'s media type; for an image the edit is verified against constraints.dimensions/format and retried on failure; for a video constraints use durationSec/resolution and the edit is not verified',
    '  {"kind":"capability_call","capability":"<one of the non-generation tools above>","body"?:{...arbitrary capability-specific fields...},"reasoning"?:"..."}',
    '  {"kind":"final","content":"...user-facing answer...","unmetConstraints":["...describe each constraint you could NOT satisfy, or an empty array if none"],"reasoning"?:"..."}',
    '',
    `CRITICAL: "unmetConstraints" is REQUIRED on the final action — never omit it. If a capability the user asked for genuinely does not exist in the tool lists above (e.g. ${missingCapabilityExample}), do NOT invent a call for it — name it in "unmetConstraints" instead.`,
    'Only ever emit "final" once every constraint you can address has been addressed, or you judge further tool calls would not help.',
    '',
    // Injected LAST so it is the strongest signal (same placement rule as the
    // execution system prompt). Without it the planner's final.content can
    // drift to English when the user wrote in another language: this loop
    // never passes through any synthesis prompt that carries the directive.
    LANGUAGE_MIRROR_DIRECTIVE,
    'EXCEPTION to the LANGUAGE rule above: the "prompt" field of generate/edit/capability_call actions is sent straight to a media generator — write it in English for best generation quality. Everything user-facing (final.content, unmetConstraints descriptions, reasoning) must follow the LANGUAGE rule.',
  ].join('\n');
}

// ─── The strategy ───────────────────────────────────────────────────────

export class MediaPlannerStrategy extends BaseStrategy {
  constructor(private readonly deps: MediaPlannerDeps = {}) {
    super();
  }

  getMetadata(): StrategyMetadata {
    return {
      id: 'media-planner',
      name: 'media-planner',
      displayName: 'Media Composition Planner',
      description:
        'Agentic sequencing layer that decomposes a multi-modal media request into a bounded loop of capability calls and media-generation consensus rounds. Gated behind MEDIA_PLANNER_ENABLED; not part of the normal triage-selectable strategy set.',
      minModels: 1,
      maxModels: 1,
      estimatedCostMultiplier: 3.0,
      estimatedQualityBoost: 0.2,
      estimatedDurationMultiplier: 4.0,
      suitableFor: ['analysis', 'creative'],
    };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    return runInsideMediaPlanner(async () => {
    const startedAt = this.deps.now?.() ?? Date.now();
    const maxTurns = this.deps.maxTurns ?? config.mediaPlanner.maxTurns;
    const costCeilingMultiplier = this.deps.costCeilingMultiplier ?? config.mediaPlanner.costCeilingMultiplier;
    const requestId = context.requestId || nanoid();

    // A reference image attached to this turn (e.g. "remove the background
    // from this photo") is seeded as artifact index 0 so an `edit` action can
    // target it with no prior `generate`. Only the triggering turn's own
    // attachment: editing an artifact from an earlier turn of the conversation
    // would need conversation-scoped artifact persistence the planner lacks.
    const userImageAttachment = extractLastUserImageAttachment(request);
    const referenceArtifact = userImageAttachment
      ? await resolveUserImageAttachmentArtifact(userImageAttachment, requestId)
      : undefined;

    const state: PlannerState = {
      // F2 (2026-10-19): when the media-routing classifier produced an
      // enriched, self-contained brief, it REPLACES the raw last user
      // message as the planner's working request. `ChatRequest` itself is
      // never touched. The reference image note is added only to the
      // planner prompt (see decideNextActionWithRepair), so this field stays
      // the user's own text for persistence and the degraded summary.
      originalRequest: context.mediaRouting?.enrichedPrompt ?? extractLastUserText(request),
      turns: [],
      artifacts: referenceArtifact ? [referenceArtifact] : [],
      budget: { maxTurns, costCeilingMultiplier } satisfies PlannerBudget,
    };

    log.info(
      { requestId, maxTurns, costCeilingMultiplier, organizationId: context.organizationId },
      'MediaPlannerStrategy starting bounded turn loop'
    );

    // F3 narration (minimal): emit into the request's observer feed when one
    // is present (tool-offer path inside a narrated execution). No-op on the
    // paths that run without a wired feed (REST route, non-streaming safety
    // net) — emissions are fire-and-forget and never block the loop.
    this.emitObserverEvent(context, {
      type: 'phase_start',
      summary: `Planning a multi-part media composition (up to ${maxTurns} steps).`,
      metadata: {
        requestId,
        requiredCapabilities: [...(context.requiredCapabilities ?? [])],
        maxTurns,
      },
    });

    let finalContent: string | undefined;
    let unmetConstraints: string[] = [];
    let stopReason: PlannerStopReason = 'turn_cap_exhausted';
    let totalJudgeCostUsd = 0;
    let baselineCallCostUsd = 0;

    for (let turnIndex = 0; turnIndex < maxTurns; turnIndex++) {
      const turnStartedAt = this.deps.now?.() ?? Date.now();
      let action: PlannerAction | undefined;
      let rawActionParseError: string | undefined;

      try {
        action = await this.decideNextActionWithRepair(context, state, turnIndex, maxTurns);
      } catch (err) {
        rawActionParseError = getErrorMessage(err);
      }

      if (!action) {
        state.turns.push({
          turnIndex,
          action: undefined,
          rawActionParseError,
          outcome: { type: 'error', message: rawActionParseError ?? 'planner produced no action' },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        continue; // consume the turn but keep the loop bounded — don't hard-abort on one bad parse
      }

      if (action.kind === 'final') {
        finalContent = action.content;
        unmetConstraints = [...action.unmetConstraints];
        state.turns.push({
          turnIndex,
          action,
          outcome: { type: 'final', unmetConstraints: action.unmetConstraints },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        stopReason = 'final';
        break;
      }

      if (action.kind === 'generate') {
        // Fail-closed flag guard (universal planner): a generate action
        // naming a capability outside the allowed set is NOT dispatched —
        // it becomes a failed generation turn the planner must declare in
        // `unmetConstraints`, exactly like an unwired mediaConsensusExecutor.
        if (
          this.deps.allowedGenerationCapabilities &&
          !this.deps.allowedGenerationCapabilities.has(action.capability)
        ) {
          state.turns.push({
            turnIndex,
            action,
            outcome: {
              type: 'generation_result',
              capability: action.capability,
              success: false,
              summary: `generation capability "${action.capability}" is not enabled for this planner (universal generation off)`,
              hasArtifact: false,
            },
            durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
            costUsd: 0,
          });
          continue;
        }

        // Universal constraints are a union (media|audio|file); the collapse
        // check only consumes the media shape, so exclude the audio/file
        // shapes (both carry `format`; audio additionally `voice`).
        const mediaConstraints =
          action.constraints && !('format' in action.constraints) && !('voice' in action.constraints)
            ? (action.constraints as MediaConstraintSet)
            : undefined;
        const collapse = findNativeCollapseModel(context.models, action.capability, mediaConstraints);
        if (collapse) {
          const outcome = await this.runNativeCollapse(action, collapse.model.id, context, turnIndex, state);
          state.turns.push({
            turnIndex,
            action,
            outcome,
            durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
            costUsd: 0,
          });
          continue;
        }

        if (!this.deps.mediaConsensusExecutor) {
          const summary =
            'MediaConsensusStrategy dependency not wired (its feature branch has not merged / the executor has not been injected yet)';
          state.turns.push({
            turnIndex,
            action,
            outcome: { type: 'generation_result', capability: action.capability, success: false, summary, hasArtifact: false },
            durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
            costUsd: 0,
          });
          continue;
        }

        this.emitObserverEvent(context, {
          type: 'phase_start',
          round: turnIndex,
          totalRounds: maxTurns,
          summary: `Generating ${action.capability} (step ${turnIndex + 1} of ${maxTurns}).`,
          metadata: { kind: 'generate', capability: action.capability },
        });

        const consensusResult = await this.deps.mediaConsensusExecutor.execute({
          capability: action.capability,
          prompt: action.prompt,
          stageName: `media-plan-turn-${turnIndex}`,
          stageIndex: turnIndex,
          constraints: action.constraints,
          candidateCount: this.deps.candidateCount,
          userContext: context,
          requestId: `${requestId}-turn-${turnIndex}`,
        });

        if (consensusResult.bestArtifact) state.artifacts.push(consensusResult.bestArtifact);
        // Only provider/hub-reported generation cost counts: a cost imputed from a static
        // pricing table is treated as absent, so a fictitious price never becomes the baseline.
        const turnGenerationCostUsd = consensusResult.reportedGenerationCostUsd ?? 0;
        const turnCostUsd = consensusResult.totalJudgeCostUsd + turnGenerationCostUsd;
        totalJudgeCostUsd += turnCostUsd;
        if (baselineCallCostUsd === 0) {
          // Prefer reported generation cost: it is the direct cost of one generation
          // call, more precise than judge cost (a proxy).
          if (turnGenerationCostUsd > 0) {
            baselineCallCostUsd = turnGenerationCostUsd;
          } else if (consensusResult.totalJudgeCostUsd > 0) {
            baselineCallCostUsd = consensusResult.totalJudgeCostUsd;
          }
        }

        // `qualityJudgingUnavailableReason` (e.g. "no_judge_for_modality:music_generation")
        // is an internal audit label, not a failure signal — it is set
        // unconditionally for every audio/music/file generation (no vision
        // critic exists for those modalities by design; see
        // media-consensus-strategy.ts). It must stay OUT of this summary:
        // `summarizeTurnForTranscript` below interpolates `summary` into the
        // transcript the planner LLM reads back on its NEXT turn, and a live
        // run (2026-11-12, single-music-ambient-en-33) showed the model
        // pattern-match on the word "unavailable" inside this label and
        // falsely declare, in its own final response, that the capability it
        // had just used SUCCESSFULLY was unavailable — a self-contradicting
        // reply (real artifact + false capability-gap claim) that also
        // corrupts the hard-criteria signal for any eval reading unmetConstraints.
        // The raw reason is still recorded below in the observer event and
        // the turn's `outcome.qualityJudgingUnavailableReason` for audit
        // trail — only the natural-language summary text drops it.
        const generationSummary = consensusResult.degraded
          ? `degraded: ${consensusResult.degradedReason ?? 'all candidates failed'}`
          : `best candidate #${consensusResult.bestCandidateIndex} selected from ${consensusResult.candidates.length} generated`;

        this.emitObserverEvent(context, {
          type: 'quality_assessment',
          round: turnIndex,
          totalRounds: maxTurns,
          summary: generationSummary,
          metadata: {
            capability: action.capability,
            candidates: consensusResult.candidates.length,
            bestCandidateIndex: consensusResult.bestCandidateIndex,
            degraded: consensusResult.degraded,
            ...(consensusResult.qualityJudgingUnavailableReason
              ? { qualityJudgingUnavailableReason: consensusResult.qualityJudgingUnavailableReason }
              : {}),
          },
        });

        state.turns.push({
          turnIndex,
          action,
          outcome: {
            type: 'generation_result',
            capability: action.capability,
            success: !consensusResult.degraded,
            summary: generationSummary,
            degraded: consensusResult.degraded,
            hasArtifact: Boolean(consensusResult.bestArtifact),
            ...(consensusResult.qualityJudgingUnavailableReason
              ? { qualityJudgingUnavailableReason: consensusResult.qualityJudgingUnavailableReason }
              : {}),
          },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: turnCostUsd,
        });

        // Cost ceiling (§8): a MULTIPLIER of a single call's own cost, never
        // a fixed dollar figure. Both the baseline and the spend are built only from
        // reported cost (judge cost or provider/hub-reported generation cost). Most
        // media-generation provider adapters still report none, so the ceiling is a
        // no-op for them (spend stays 0, baseline stays 0) and `maxTurns` is the only
        // bound. There is deliberately no estimated fallback: an invented price must
        // not become data.
        if (baselineCallCostUsd > 0 && totalJudgeCostUsd > costCeilingMultiplier * baselineCallCostUsd) {
          stopReason = 'cost_ceiling_exhausted';
          break;
        }
        continue;
      }

      if (action.kind === 'edit') {
        // Dispatch to `image_editing` or `video_editing` based on the
        // referenced source artifact's modality. There is no separate
        // action kind or discriminant field on `EditAction` for this, see
        // `media-planner-types.ts`'s doc comment on `EditActionSchema`.
        const editSourceIndex = action.sourceArtifactIndex ?? state.artifacts.length - 1;
        const editSource = state.artifacts[editSourceIndex];
        const editCapability: 'image_editing' | 'video_editing' =
          editSource?.modality === 'video' ? 'video_editing' : 'image_editing';
        this.emitObserverEvent(context, {
          type: 'phase_start',
          round: turnIndex,
          totalRounds: maxTurns,
          summary: `${editCapability === 'video_editing' ? 'Editing a video' : 'Editing an image'} (step ${turnIndex + 1} of ${maxTurns}).`,
          metadata: { kind: 'edit', capability: editCapability },
        });
        const outcome =
          editCapability === 'video_editing'
            ? await this.runVideoEdit(action, state, context)
            : await this.runImageEdit(action, state, context);
        const editMeta =
          outcome.type === 'edit_result'
            ? { success: outcome.success, attempts: outcome.attempts }
            : { success: false };
        this.emitObserverEvent(context, {
          type: 'round_complete',
          round: turnIndex,
          totalRounds: maxTurns,
          summary: outcome.type === 'edit_result' ? outcome.summary : undefined,
          metadata: { kind: 'edit', capability: editCapability, ...editMeta },
        });
        state.turns.push({
          turnIndex,
          action,
          outcome,
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        continue;
      }

      // action.kind === 'capability_call'
      if (!this.deps.capabilityDispatcher) {
        state.turns.push({
          turnIndex,
          action,
          outcome: {
            type: 'capability_result',
            capability: action.capability,
            success: false,
            summary: 'capability dispatcher not wired',
          },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        continue;
      }

      const plan = getCapabilityExecutionPlan(action.capability);
      if (!plan) {
        state.turns.push({
          turnIndex,
          action,
          outcome: {
            type: 'capability_result',
            capability: action.capability,
            success: false,
            summary: `unknown capability "${action.capability}" — not in the live capability registry`,
          },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        continue;
      }

      this.emitObserverEvent(context, {
        type: 'phase_start',
        round: turnIndex,
        totalRounds: maxTurns,
        summary: `Running ${plan.id} (step ${turnIndex + 1} of ${maxTurns}).`,
        metadata: { kind: 'capability_call', capability: plan.id },
      });

      try {
        const { result, fallbackUsed } = await this.deps.capabilityDispatcher(
          plan,
          (action.body ?? {}) as CapabilityRequestBody,
          context
        );

        // pdf_understanding gets routed through the critic fan-out instead
        // of the raw extraction — document review becomes a first-class
        // planner path, not a separate strategy class (Section C). Every
        // other capability's dispatch is byte-for-byte unchanged below.
        // Fails open (falls through to the plain outcome) when the
        // dependency isn't wired or the result doesn't look like a PDF
        // result — never throws, never silently drops the extraction.
        if (plan.id === 'pdf_understanding' && this.deps.documentReviewExecutor) {
          const pdfData = extractPdfCapabilityData(result.data);
          if (pdfData) {
            const bodyFilename = action.body?.filename;
            const reviewRequest: DocumentReviewRequest = {
              documentText: pdfData.text,
              pageCount: pdfData.metadata.pageCount,
              filename: typeof bodyFilename === 'string' && bodyFilename.trim().length > 0 ? bodyFilename : 'document.pdf',
              userMessageExcerpt: state.originalRequest.slice(0, 200),
              userContext: context,
              requestId: `${requestId}-turn-${turnIndex}-doc-review`,
            };
            const review = await this.deps.documentReviewExecutor.execute(reviewRequest);

            totalJudgeCostUsd += review.totalCostUsd;
            if (baselineCallCostUsd === 0 && review.totalCostUsd > 0) {
              baselineCallCostUsd = review.totalCostUsd;
            }

            state.turns.push({
              turnIndex,
              action,
              outcome: {
                type: 'document_review_result',
                capability: plan.id,
                success: true,
                summary: review.reportText,
                pageCount: pdfData.metadata.pageCount,
                issueCount: review.totalIssueCount,
                degraded: review.degraded,
              },
              durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
              costUsd: review.totalCostUsd,
            });

            if (baselineCallCostUsd > 0 && totalJudgeCostUsd > costCeilingMultiplier * baselineCallCostUsd) {
              stopReason = 'cost_ceiling_exhausted';
              break;
            }
            continue;
          }
        }

        state.turns.push({
          turnIndex,
          action,
          outcome: {
            type: 'capability_result',
            capability: plan.id,
            success: true,
            summary: `dispatched via ${result.executionPath}`,
            executionPath: result.executionPath,
            fallbackUsed,
            ...summarizeCapabilityResultData(result.data),
          },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
      } catch (err) {
        state.turns.push({
          turnIndex,
          action,
          outcome: {
            type: 'capability_result',
            capability: plan.id,
            success: false,
            summary: getErrorMessage(err),
          },
          durationMs: (this.deps.now?.() ?? Date.now()) - turnStartedAt,
          costUsd: 0,
        });
        this.emitObserverEvent(context, {
          type: 'round_complete',
          round: turnIndex,
          totalRounds: maxTurns,
          summary: `${plan.id} failed: ${getErrorMessage(err).slice(0, 200)}`,
          metadata: { capability: plan.id, success: false },
        });
      }
    }

    if (stopReason !== 'final') {
      unmetConstraints = [
        ...unmetConstraints,
        stopReason === 'cost_ceiling_exhausted'
          ? 'planner stopped: cost ceiling exhausted before a final response was produced'
          : 'planner stopped: turn budget exhausted before a final response was produced',
      ];
      finalContent = await this.synthesizeDegradedSummary(state, unmetConstraints, context);
    }

    const totalDuration = (this.deps.now?.() ?? Date.now()) - startedAt;

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary:
        stopReason === 'final'
          ? `Composition complete: ${state.artifacts.length} artifact(s), ${unmetConstraints.length} unmet constraint(s).`
          : `Planner stopped early (${stopReason}); falling back to a degraded summary.`,
      metadata: {
        stopReason,
        turnsExecuted: state.turns.length,
        artifacts: state.artifacts.length,
        unmetConstraints: unmetConstraints.length,
        totalJudgeCostUsd,
      },
    });

    await persistMediaPlanRun({
      organizationId: context.organizationId,
      userId: context.userId,
      requestId,
      state,
      stopReason,
      totalCostUsd: totalJudgeCostUsd,
      totalDurationMs: totalDuration,
      unmetConstraints,
    });

    return {
      strategyUsed: 'media-planner',
      modelsUsed: [],
      finalResponse: buildChatResponse(finalContent ?? '', this.getMetadata().name),
      totalCost: totalJudgeCostUsd,
      totalDuration,
      ...(stopReason === 'final' ? {} : { qualityScore: 0 }),
      metadata: {
        mediaPlanner: true,
        turnsExecuted: state.turns.length,
        maxTurns,
        stopReason,
        unmetConstraints,
        plan: state.turns.map((turn) => ({
          turnIndex: turn.turnIndex,
          actionKind: turn.action?.kind,
          outcome: turn.outcome,
          durationMs: turn.durationMs,
          costUsd: turn.costUsd,
        })),
        ...(stopReason === 'final' ? {} : { degraded: true, degraded_reason: `media_planner_${stopReason}` }),
      },
      artifacts: state.artifacts.length > 0 ? state.artifacts : undefined,
    };
    }); // runInsideMediaPlanner
  }

  // ─── Turn mechanics ─────────────────────────────────────────────────

  /**
   * A schema-invalid action normally burns the whole turn (the turn loop
   * consumes it and continues). Two of those at maxTurns=3 leave a single
   * productive turn — observed live 2026-11-02: turn 0 died on an invalid
   * union discriminator for `kind`, turn 2 on `tolerancePct > 1`, and the
   * run ended turn_cap_exhausted with only the middle turn productive.
   * One bounded repair round-trip that feeds the validator issues back to
   * the planner model recovers the turn without weakening the schema.
   */
  private async decideNextActionWithRepair(
    context: OrchestrationContext,
    state: PlannerState,
    turnIndex: number,
    maxTurns: number
  ): Promise<PlannerAction> {
    const manifest = buildPlannerToolManifest(this.deps.allowedGenerationCapabilities);
    const systemPrompt = buildPlannerSystemPrompt(manifest, turnIndex, maxTurns);
    const transcript = state.turns.map(summarizeTurnForTranscript).join('\n') || '(no actions taken yet)';
    const referenceNote = state.artifacts.some(isUserReferenceArtifact)
      ? `\n\n${REFERENCE_IMAGE_PLANNER_NOTE}`
      : '';
    const baseMessages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: `Original request:\n${state.originalRequest}${referenceNote}\n\nTranscript so far:\n${transcript}\n\nRespond with a single JSON action object as instructed.`,
      },
    ];

    let validationError: string | undefined;
    for (let attempt = 1; attempt <= PLANNER_ACTION_PARSE_ATTEMPTS; attempt++) {
      const attemptMessages: ChatMessage[] = validationError
        ? [
            ...baseMessages,
            {
              role: 'user',
              content: `Your previous response failed schema validation and was discarded:\n${validationError}\nRespond again with a single corrected JSON action object as instructed.`,
            },
          ]
        : baseMessages;
      const raw = await this.callPlannerModel(attemptMessages, context);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stripJsonCodeFence(raw));
      } catch (err) {
        validationError = `the response was not valid JSON (${getErrorMessage(err)})`;
        continue;
      }
      const result = PlannerActionSchema.safeParse(parsedJson);
      if (result.success) {
        return result.data;
      }
      validationError = result.error.issues
        .map((issue) => `- path "${issue.path.join('.')}" (${issue.code}): ${issue.message}`)
        .join('\n');
    }
    throw new Error(
      `planner action failed schema validation after ${PLANNER_ACTION_PARSE_ATTEMPTS} attempt(s):\n${validationError}`
    );
  }

  /**
   * The planner's own reasoning call — routed through "the existing chat
   * CapabilityExecutionService, no new model-calling code path" per the
   * architecture. Prefers `context.invoker.chat()` when available: it is
   * the SAME underlying chat machinery, but additionally supports
   * `responseFormat: 'json_object'` and `strategy: 'single'` (both already
   * relied on by `generateFile()` in `capability-invoker.ts` for exactly
   * this "force structured JSON, never re-enter the full triage pipeline"
   * need — reusing that documented lesson rather than rediscovering it).
   * Falls back to `CapabilityExecutionService.executeWithCapabilities`
   * directly when no invoker is present in this context.
   */
  private async callPlannerModel(messages: ChatMessage[], context: OrchestrationContext): Promise<string> {
    if (context.invoker) {
      const response = await context.invoker.chat(messages, {
        temperature: 0.2,
        responseFormat: 'json_object',
        strategy: 'single',
      });
      return safeResponseContent(response);
    }

    const service = this.deps.capabilityExecutionService ?? getCapabilityExecutionService();
    const result: CapabilityExecutionResult = await service.executeWithCapabilities(messages, {
      requiredCapabilities: ['chat'],
      organizationId: context.organizationId,
      userId: context.userId,
      taskType: 'analysis',
      strategy: 'single',
    });
    if (!result.success || !result.response) {
      throw new Error(result.error ?? 'MediaPlannerStrategy: planner model call failed');
    }
    return safeResponseContent(result.response);
  }

  /**
   * §3.3 native joint-collapse: a single model already satisfies every
   * stated constraint, so skip `MediaConsensusStrategy` entirely and issue
   * one direct call through the existing `CapabilityInvoker`
   * (`generateVideo` / `generateImage` — already on `main`, no Part 1
   * dependency) pinned to that model.
   */
  private async runNativeCollapse(
    action: Extract<PlannerAction, { kind: 'generate' }>,
    modelId: string,
    context: OrchestrationContext,
    turnIndex: number,
    state: PlannerState
  ): Promise<PlannerTurnOutcome> {
    const invoker = context.invoker;
    if (!invoker) {
      return {
        type: 'native_collapse',
        capability: action.capability,
        modelId,
        summary: 'native collapse skipped: no CapabilityInvoker in this context',
        hasArtifact: false,
      };
    }
    try {
      if (action.capability === 'video_generation') {
        // `constraints` is the universal union (media|audio|file); duration
        // only exists on the media shape, so narrow by membership — an
        // audio/file constraint set simply contributes no duration.
        const durationSec =
          action.constraints && 'durationSec' in action.constraints
            ? action.constraints.durationSec
            : undefined;
        const result = await invoker.generateVideo({
          prompt: action.prompt,
          model: modelId,
          duration: durationSec?.minSec ?? durationSec?.maxSec,
        });
        const video = result.videos[0];
        if (video && (video.url || video.b64_json)) {
          // URL-delivery normalization (artifact-delivery.ts) — same rules as
          // the engine's triage-plan media stages: real URL passes through,
          // inline b64 is uploaded and delivered by signed URL with a
          // graceful inline fallback.
          const delivery = await ensureArtifactDeliveryUrl('video', video, {
            invoker: context.invoker,
            log,
            requestId: context.requestId,
          });
          state.artifacts.push({
            modality: 'video',
            stage_name: `media-plan-turn-${turnIndex}`,
            stage_index: turnIndex,
            url: delivery.url ?? video.url,
            b64_json: delivery.b64Json ?? video.b64_json,
            provider: result.provider,
            model: result.model,
          } satisfies AilinArtifact);
          return {
            type: 'native_collapse',
            capability: action.capability,
            modelId,
            summary: `single native call satisfied all stated constraints`,
            hasArtifact: true,
          };
        }
        return {
          type: 'native_collapse',
          capability: action.capability,
          modelId,
          summary: 'native collapse call returned no usable output',
          hasArtifact: false,
        };
      }

      const result = await invoker.generateImage({ prompt: action.prompt, model: modelId });
      const image = result.images[0];
      if (image && (image.url || image.b64_json)) {
        // URL-delivery normalization (artifact-delivery.ts) — see the video
        // branch above.
        const delivery = await ensureArtifactDeliveryUrl('image', image, {
          invoker: context.invoker,
          log,
          requestId: context.requestId,
        });
        state.artifacts.push({
          modality: 'image',
          stage_name: `media-plan-turn-${turnIndex}`,
          stage_index: turnIndex,
          url: delivery.url ?? image.url,
          b64_json: delivery.b64Json ?? image.b64_json,
          revised_prompt: image.revised_prompt,
          provider: result.provider,
          model: result.model,
        } satisfies AilinArtifact);
        return {
          type: 'native_collapse',
          capability: action.capability,
          modelId,
          summary: 'single native call satisfied all stated constraints',
          hasArtifact: true,
        };
      }
      return {
        type: 'native_collapse',
        capability: action.capability,
        modelId,
        summary: 'native collapse call returned no usable output',
        hasArtifact: false,
      };
    } catch (err) {
      return {
        type: 'native_collapse',
        capability: action.capability,
        modelId,
        summary: `native collapse call failed: ${getErrorMessage(err)}`,
        hasArtifact: false,
      };
    }
  }

  /**
   * §D "Image editing with verify": dispatch through the EXISTING,
   * UNMODIFIED `image_editing` capability plan (the same
   * `capabilityDispatcher`/`executeCapabilityByPlan` path a `capability_call`
   * action already uses), then gate the result with
   * `runImageDeterministicGate` and, if a judge is wired, confirm the edit
   * instruction was followed via `ImageEditJudge.evaluateImageEdit`.
   *
   * Bounded retry (default 2 attempts, `deps.maxEditAttempts` overridable):
   * NOTE this does NOT mirror a "retry-on-gate-fail loop inside
   * `MediaConsensusStrategy`" — no such loop exists there (it generates N
   * candidates in parallel and filters outliers, never re-generates one).
   * This loop instead mirrors this class's OWN outer turn loop shape
   * (`execute()` above): keep trying up to a bound, and on exhaustion
   * produce a plain-language failure reason instead of throwing. It reuses
   * `MediaConsensusStrategy.evaluateCandidate`'s real, worth-keeping
   * property — the deterministic gate outranks the (paid) judge, so a gate
   * failure never reaches a judge call.
   */
  private async runImageEdit(
    action: Extract<PlannerAction, { kind: 'edit' }>,
    state: PlannerState,
    context: OrchestrationContext
  ): Promise<PlannerTurnOutcome> {
    const sourceIndex = action.sourceArtifactIndex ?? state.artifacts.length - 1;
    const source = state.artifacts[sourceIndex];
    if (!source || !source.b64_json) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary:
          sourceIndex < 0 || !state.artifacts.length
            ? 'no artifact has been produced yet to edit'
            : `artifact at index ${sourceIndex} has no inline image bytes to edit`,
        hasArtifact: false,
      };
    }
    if (!this.deps.capabilityDispatcher) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary: 'capability dispatcher not wired',
        hasArtifact: false,
      };
    }
    const plan = getCapabilityExecutionPlan('image_editing');
    if (!plan) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary: 'image_editing not in the live capability registry',
        hasArtifact: false,
      };
    }

    const maxAttempts = Math.max(1, this.deps.maxEditAttempts ?? 2);
    let lastFailureReason = 'unknown failure';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let edited: AilinArtifact;
      try {
        const { result } = await this.deps.capabilityDispatcher(
          plan,
          {
            image_base64: source.b64_json,
            prompt: action.prompt,
            response_format: 'b64_json',
          },
          context
        );
        edited = extractEditedArtifact(result, action);
        // URL-delivery normalization (see artifact-delivery.ts): an edit
        // result is b64-only by construction (response_format above), so
        // without this its multi-MB payload ships inline — stripped to an
        // omission marker on streaming — instead of a fetchable signed URL.
        edited = {
          ...edited,
          ...(await ensureArtifactDeliveryUrl('image', edited, {
            invoker: context.invoker,
            log,
            requestId: context.requestId,
          })),
        };
      } catch (err) {
        lastFailureReason = `edit call failed: ${getErrorMessage(err)}`;
        continue;
      }
      if (edited.error) {
        lastFailureReason = `edit call failed: ${edited.error}`;
        continue;
      }

      const gate = await runImageDeterministicGate(
        edited,
        asImageEditConstraints(action.constraints)
      );
      if (gate.status === 'fail') {
        lastFailureReason = `deterministic gate failed: ${gate.violations
          .map((v) => `${v.constraint} expected ${v.expected}, got ${v.actual}`)
          .join('; ')}`;
        continue;
      }

      if (this.deps.imageEditJudge) {
        // Only an explicit 'fail' verdict triggers a retry below — 'pass'
        // AND 'uncertain' are both treated as acceptance. This mirrors
        // `EvaluationVerdict`'s own documented semantics (see
        // `strategy-output-evaluator.ts`): 'uncertain' means the judge ran
        // but lacks objective evidence to commit to pass/fail, which is a
        // soft-pass elsewhere in this codebase (the outlier detector), not
        // grounds to spend another paid edit attempt.
        const judgeResult = await this.deps.imageEditJudge.evaluateImageEdit({
          editInstruction: action.prompt,
          preArtifact: source,
          postArtifact: edited,
        });
        if (judgeResult.verdict === 'fail') {
          lastFailureReason = `vision judge rejected the edit: ${judgeResult.notes ?? 'no rationale given'}`;
          continue;
        }
      }

      state.artifacts.push(edited);
      return {
        type: 'edit_result',
        success: true,
        attempts: attempt,
        summary: `edit verified after ${attempt} attempt(s)`,
        hasArtifact: true,
      };
    }

    return {
      type: 'edit_result',
      success: false,
      attempts: maxAttempts,
      summary: `edit failed verification after ${maxAttempts} attempt(s): ${lastFailureReason}`,
      hasArtifact: false,
    };
  }

  /**
   * Video counterpart of {@link runImageEdit}: dispatches through the
   * existing `video_editing` capability plan (same
   * `capabilityDispatcher`/`executeCapabilityByPlan` path, same bounded
   * retry shape). Two deliberate differences from the image path:
   *
   *  1. No deterministic gate. `runDeterministicMediaGate` (ffprobe-backed,
   *     `media-deterministic-gate.ts`) can check duration/resolution/audio
   *     track, but it only probes inline `b64_json` bytes and never fetches
   *     a remote URL. This call asks for `response_format: 'url'`, so the
   *     edited video arrives as a URL and the gate would skip it
   *     (`skipped_no_bytes`). `action.constraints` for a video edit is
   *     accepted by the schema (`media-planner-types.ts`) but not verified
   *     here. Closing this means downloading the result (size-capped) and
   *     running the gate on the bytes; not done yet.
   *  2. No judge hook. `ImageEditJudge.evaluateImageEdit` is image-specific
   *     (a before/after pixel comparison) and `MediaPlannerDeps` has no
   *     video equivalent. A dispatch that returns a usable artifact is
   *     accepted as-is.
   *
   * The source artifact must carry either `url` (preferred, videos are
   * typically delivered by URL, see `ensureArtifactDeliveryUrl`) or
   * `b64_json`. `capabilities-routes.ts`'s shared video branch reads
   * `requestBody.video` as either a plain URL or a `data:` URI, so a
   * `b64_json`-only source is sent as a `data:` URI rather than raw base64
   * (which that branch would otherwise forward verbatim as an invalid URL).
   */
  private async runVideoEdit(
    action: Extract<PlannerAction, { kind: 'edit' }>,
    state: PlannerState,
    context: OrchestrationContext
  ): Promise<PlannerTurnOutcome> {
    const sourceIndex = action.sourceArtifactIndex ?? state.artifacts.length - 1;
    const source = state.artifacts[sourceIndex];
    if (!source || (!source.url && !source.b64_json)) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary:
          sourceIndex < 0 || !state.artifacts.length
            ? 'no artifact has been produced yet to edit'
            : `artifact at index ${sourceIndex} has no video url/bytes to edit`,
        hasArtifact: false,
      };
    }
    if (!this.deps.capabilityDispatcher) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary: 'capability dispatcher not wired',
        hasArtifact: false,
      };
    }
    const plan = getCapabilityExecutionPlan('video_editing');
    if (!plan) {
      return {
        type: 'edit_result',
        success: false,
        attempts: 0,
        summary: 'video_editing not in the live capability registry',
        hasArtifact: false,
      };
    }

    const sourceVideo =
      source.url ?? `data:${source.mime_type ?? 'video/mp4'};base64,${source.b64_json}`;
    const maxAttempts = Math.max(1, this.deps.maxEditAttempts ?? 2);
    let lastFailureReason = 'unknown failure';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let edited: AilinArtifact;
      try {
        const { result } = await this.deps.capabilityDispatcher(
          plan,
          {
            video: sourceVideo,
            prompt: action.prompt,
            response_format: 'url',
          },
          context
        );
        edited = extractEditedVideoArtifact(result, action);
        edited = {
          ...edited,
          ...(await ensureArtifactDeliveryUrl('video', edited, {
            invoker: context.invoker,
            log,
            requestId: context.requestId,
          })),
        };
      } catch (err) {
        lastFailureReason = `edit call failed: ${getErrorMessage(err)}`;
        continue;
      }
      if (edited.error) {
        lastFailureReason = `edit call failed: ${edited.error}`;
        continue;
      }

      state.artifacts.push(edited);
      return {
        type: 'edit_result',
        success: true,
        attempts: attempt,
        summary: `video edit dispatched successfully after ${attempt} attempt(s)`,
        hasArtifact: true,
      };
    }

    return {
      type: 'edit_result',
      success: false,
      attempts: maxAttempts,
      summary: `video edit failed after ${maxAttempts} attempt(s): ${lastFailureReason}`,
      hasArtifact: false,
    };
  }

  /**
   * Degraded-stop summary. The deterministic text is the ONLY user-facing
   * planner content that is not model-written (the system prompt's LANGUAGE
   * directive cannot cover it), so a user who wrote in another language
   * would otherwise receive an English-only notice. One bounded best-effort
   * localization call through the same planner-model seam; any failure or
   * empty render falls back to the deterministic text.
   */
  private async synthesizeDegradedSummary(
    state: PlannerState,
    unmetConstraints: readonly string[],
    context: OrchestrationContext
  ): Promise<string> {
    const deterministic = this.deterministicDegradedSummary(state, unmetConstraints);
    try {
      const raw = await this.callPlannerModel(
        [
          {
            role: 'system',
            content:
              'You render a degraded-service notice for a media composition request. ' +
              'Respond with ONLY a JSON object {"content":"..."} — no prose, no markdown fences. ' +
              "Rewrite the deterministic summary in the SAME language the user's original request is written in " +
              '(detect it from the request text; mirror script and regional variety). ' +
              'Keep every fact of the summary: the artifact count and every unmet constraint. ' +
              'At most 3 sentences. Never add information or promises the summary does not contain.',
          },
          {
            role: 'user',
            content: `Original request:\n${state.originalRequest}\n\nDeterministic summary:\n${deterministic}`,
          },
        ],
        context
      );
      const parsed = JSON.parse(stripJsonCodeFence(raw)) as { content?: unknown };
      if (typeof parsed.content === 'string' && parsed.content.trim().length > 0) {
        return parsed.content.trim();
      }
    } catch (err) {
      log.warn(
        { error: getErrorMessage(err) },
        'degraded summary localization failed; using deterministic text'
      );
    }
    return deterministic;
  }

  private deterministicDegradedSummary(
    state: PlannerState,
    unmetConstraints: readonly string[]
  ): string {
    const producedArtifacts = state.artifacts.filter((a) => !isUserReferenceArtifact(a)).length;
    const lines = [
      `The media composition plan for "${state.originalRequest}" did not reach a final response.`,
      producedArtifacts > 0
        ? `${producedArtifacts} artifact(s) were produced before stopping.`
        : 'No artifacts were produced before stopping.',
      `Unmet: ${unmetConstraints.join('; ')}`,
    ];
    return lines.join(' ');
  }
}
