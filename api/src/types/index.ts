// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Core types for Ailin Dev API
 * These types match ailin-cli expectations
 */

import type { ToolResult } from './tool.js';
import type { InventoryRole } from '@/capability/inventory-role-policy';
import type { TierId, TierRate } from '@/services/pricing-tiers';
import type { CostSource } from '@/services/cost-normalization-service';

// ============================================
// Model & Provider Types
// ============================================

export interface Provider {
  id: string;
  name: string;
  displayName: string;
  status: 'active' | 'maintenance' | 'disabled';
  health: ProviderHealth;
  models: Model[];
  metadata?: Record<string, unknown>;
}

export interface ProviderHealth {
  status: 'healthy' | 'degraded' | 'down';
  lastCheck: Date;
  latency?: number;
  errorRate?: number;
}

export interface Model {
  id: string;
  providerId: string;
  provider: string; // Provider name
  name: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  inputCostPer1k: number;
  outputCostPer1k: number;
  /**
   * Pricing provenance when the catalog cost is NOT authoritative (Fase 1,
   * CFM_EFFECTIVE_COST). Set by orchestration's effective-cost enrichment on
   * the selection pool: 'genuinely_free' = zero-priced with free evidence
   * (self-hosted provider or metadata pricingSource), 'unknown' = zero-priced
   * with no evidence, cost rewritten to a conservative estimate; 'unconfirmed'
   * = priced, but the price is an estimate, stale or borrowed (R1-07; numbers
   * untouched, ranked after confirmed routes). Absent on rows whose catalog
   * price is confirmed.
   * See src/core/orchestration/effective-cost-enrichment.ts.
   */
  pricingProvenance?: 'genuinely_free' | 'unknown' | 'unconfirmed';
  /**
   * Legacy capability array (DEPRECATED — derived projection of `capabilityUris`).
   * Kept on the Model shape for the migration window so existing scoring code
   * (capabilityFit, isChatGenerationCapable, etc.) keeps working unchanged.
   * New consumers should prefer `capabilityUris` (canonical post-HCRA).
   */
  capabilities: ModelCapability[];
  /**
   * Canonical capability URI list (HCRA, ADR-022). Populated from the
   * `capability_uris` DB column. URIs are of the form
   * `http://ailin.dev/cap/v1/<slug>` and reference rows in
   * `capability_ontology`. Empty array if HCRA hasn't backfilled this row yet
   * (in which case selectors should fall back to `capabilities`).
   */
  capabilityUris?: string[];
  /**
   * Per-URI fused confidence (0..1) over the 8-source noisy-OR. Optional —
   * present when the row was processed by the capability-merger.
   */
  capabilityConfidence?: Record<string, number>;
  performance: ModelPerformance;
  status: 'active' | 'deprecated' | 'disabled' | 'maintenance' | 'legacy' | 'preview';
  /** Runtime balance status set by discovery. Selection uses this for soft-scoring. */
  balanceStatus?: 'has-credits' | 'no-credits' | 'unknown' | 'local';
  /**
   * Structural role of this row in the catalog (Gap 2 closure, 2026-04-30).
   * Orthogonal to `status` (catalog availability) and `lifecycleStatus`
   * (observation freshness). See `src/capability/inventory-role-policy.ts`
   * for the four-bucket taxonomy: primary | secondary | community | synthetic.
   *
   * Hybrid storage (Option C): when present, this is the value persisted in
   * the `inventory_role` column at discovery time. When absent, downstream
   * consumers (notably /v1/models) should derive it from the classifier as
   * a fallback so callers always see a non-null value.
   */
  inventoryRole?: InventoryRole;
  metadata?: Record<string, unknown>;
  tags?: string[];
  specializations?: string[];
}

export type ModelCapability =
  | 'chat'
  | 'code_generation'
  | 'code_completion'
  | 'coding'
  | 'code_review'
  | 'debugging'
  | 'refactoring'
  | 'documentation'
  | 'testing'
  | 'analysis'
  | 'qa'
  | 'vision'
  | 'multimodal'
  | 'function_calling'
  | 'tool_use'
  | 'streaming'
  | 'json_mode'
  | 'embeddings'
  | 'embedding'
  | 'reasoning'
  | 'thinking_mode'
  | 'text_generation'
  | 'web_search'
  | 'deep_research'
  | 'file_search'
  | 'image_generation'
  | 'image_editing'
  // Image-enhancement pipelines (e.g. Topaz): previously declared in
  // pinnedFallback inventories but missing from the enum, which broke the
  // pinned-fallback capability invariant. Added 2026-06-11.
  | 'image_upscale'
  | 'image_denoise'
  | 'video_generation'
  | 'video_editing'
  | 'video_understanding'
  | 'image_captioning'
  | 'visual_question_answering'
  | 'audio_generation'
  | 'speech_to_text'
  | 'text_to_speech'
  | 'tts'
  | 'listen'
  | 'transcription'
  | 'audio_input'
  | 'audio_output'
  | 'audio_to_audio'
  // Music/soundtrack composition — distinct from `audio_generation` (TTS):
  // structured composition plans, minutes-long output, no "spoken text"
  // input. Added 2026-09-06 for the ElevenLabs Music onboarding.
  | 'music_generation'
  | 'image_to_video'
  | 'video_to_video'
  | 'video_to_text'
  | 'video_transcription'
  | 'realtime_audio'
  | 'computer_use'
  | 'mcp'
  | 'deep_search'
  | 'completions'
  | 'code_interpreter'
  | 'diarization'
  | 'agents'
  | 'realtime'
  | 'audio'
  | 'deep_compute'
  | 'research'
  | 'health'
  | 'pdf_understanding'
  | 'translation'
  // Retrieval/rerank surfaces — Cohere `endpoints: ['rerank']`,
  // Voyage `rerank-2/2.5`, Jina rerank, etc. expose explicit endpoints
  // distinct from chat/embedding. Required for capability-search to
  // route "rerank" queries correctly.
  | 'reranking'
  | 'retrieval'
  // Specialty code-edit surface — Relace `apply-3` family and Morph
  // expose structured-edit application that is NOT general coding.
  // Distinct from `coding` (which covers code generation/completion).
  | 'code_edit'
  // Moderation / safety classifiers — `omni-moderation`, `text-moderation`,
  // `llamaguard`, `llama-guard` etc. are pure classifiers, distinct from
  // generative chat. The `safety` partner tag surfaces secondary uses
  // (assistance refusal, harm detection) so capability-search can group
  // them when policy routing requires "safety-rated" models.
  | 'moderation'
  | 'safety'
  // Long-context family — Moonshot Kimi (k2 line, 200k tokens), Claude
  // sonnet-4 (200k), GPT-4-turbo (128k), Gemini Pro (1M). Routing layer
  // uses this to direct workloads with long inputs to the right SKU
  // even when context-window numbers aren't comparable across families.
  | 'long_context'
  // ─── File-generation surfaces (promoted 2026-09-05) ──────────────────
  // These describe a DOWNLOADABLE ARTIFACT the platform renders, not a
  // provider-side model skill. They lived only in
  // `orchestration/capability-inference.ts#RequiredCapability` while the
  // triage prompt REQUIRED the LLM to emit them from "the capability
  // catalog provided" — a catalog built from MODEL_CAPABILITIES, which did
  // not contain them. The prompt contradicted itself; promoting them here
  // is the fix (the file-generation pipeline already consumes them in
  // `orchestration-engine.ts#FILE_GEN_FORMAT_CAPS`).
  //
  // `code_file_generation` is deliberately NOT named `code_generation` —
  // see the collision note in `capability-inference.ts`.
  | 'csv_generation'
  | 'json_generation'
  | 'markdown_generation'
  | 'docx_generation'
  | 'xlsx_generation'
  | 'pdf_generation'
  | 'pptx_generation'
  | 'zip_generation'
  | 'code_file_generation'
  | 'file_generation';

/**
 * Enum-like pattern for string unions (single source of truth, no casts):
 * - Type: union type for typing
 * - Exported array: iteration, validation, documentation (public API)
 * - Internal Set: O(1) lookup for type guard (not exported)
 * - Type guard: narrows string to union (public API)
 * - Normalizer: unknown -> union with safe default (public API)
 */

/** Runtime list of all valid ModelCapability values. Public: use for iteration or validation. */
export const MODEL_CAPABILITIES: readonly ModelCapability[] = [
  'chat',
  'code_generation',
  'code_completion',
  'coding',
  'code_review',
  'debugging',
  'refactoring',
  'documentation',
  'testing',
  'analysis',
  'qa',
  'vision',
  'multimodal',
  'function_calling',
  'tool_use',
  'streaming',
  'json_mode',
  'embeddings',
  'embedding',
  'reasoning',
  'thinking_mode',
  'text_generation',
  'web_search',
  'deep_research',
  'deep_search',
  'file_search',
  'image_generation',
  'image_editing',
  'image_upscale',
  'image_denoise',
  'video_generation',
  'video_editing',
  'video_understanding',
  'image_captioning',
  'visual_question_answering',
  'audio_generation',
  'speech_to_text',
  'text_to_speech',
  'tts',
  'listen',
  'transcription',
  'audio_input',
  'audio_output',
  'audio_to_audio',
  'music_generation',
  'image_to_video',
  'video_to_video',
  'video_to_text',
  'video_transcription',
  'realtime_audio',
  'computer_use',
  'mcp',
  'completions',
  'code_interpreter',
  'diarization',
  'agents',
  'realtime',
  'audio',
  'deep_compute',
  'research',
  'health',
  'pdf_understanding',
  'translation',
  // Retrieval/rerank + specialty code-edit (added 2026-04-28).
  'reranking',
  'retrieval',
  'code_edit',
  // Moderation/safety classifiers (added 2026-04-29 to mirror union).
  'moderation',
  'safety',
  // Long-context routing target (≥128k tokens; added 2026-04-28).
  'long_context',
  // File-generation surfaces (promoted 2026-09-05 — see the union).
  'csv_generation',
  'json_generation',
  'markdown_generation',
  'docx_generation',
  'xlsx_generation',
  'pdf_generation',
  'pptx_generation',
  'zip_generation',
  'code_file_generation',
  'file_generation',
];

const MODEL_CAPABILITIES_SET = new Set<string>(MODEL_CAPABILITIES);

/** Type guard: true if string is a valid ModelCapability. Use for narrowing. */
export function isModelCapability(s: string): s is ModelCapability {
  return MODEL_CAPABILITIES_SET.has(s);
}

/** Normalize unknown to ModelCapability[]; invalid entries are filtered out. Use when parsing JSON/DB. */
export function ensureModelCapabilityArray(value: unknown): ModelCapability[] {
  const strings = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  return strings.filter(isModelCapability);
}

/** Model lifecycle status. Same as Model['status']. */
export type ModelStatus = Model['status'];

/** Runtime list of all valid ModelStatus values. Public: use for iteration or validation. */
export const MODEL_STATUSES: readonly ModelStatus[] = [
  'active',
  'deprecated',
  'disabled',
  'maintenance',
  'legacy',
  'preview',
];

const MODEL_STATUS_SET = new Set<string>(MODEL_STATUSES);

/** Type guard: true if string is a valid ModelStatus. Use for narrowing. */
export function isModelStatus(s: string): s is ModelStatus {
  return MODEL_STATUS_SET.has(s);
}

/** Normalize unknown to ModelStatus; invalid values return 'active'. Use when parsing JSON/DB. */
export function ensureModelStatus(value: unknown): ModelStatus {
  return typeof value === 'string' && isModelStatus(value) ? value : 'active';
}

export interface ModelPerformance {
  latencyMs: number;
  throughput: number; // tokens/second
  quality: number; // 0-1 score
  reliability: number; // 0-1 score
  lastValidated?: Date;
}

// ============================================
// Chat Types (ailin-cli compatible)
// ============================================

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'function' | 'tool';
  content: string | MessageContent[];
  name?: string;
  function_call?: FunctionCall;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  tool_results?: ToolResult[];
  /**
   * Dedicated reasoning channel (DeepSeek-style convention, ci#750 owner
   * decision 2026-10-04): chain-of-thought text rides HERE —
   * `delta.reasoning_content` on streaming chunks, `message.reasoning_content`
   * on final responses — NEVER inside `content`. Provider adapters map their
   * vendor-specific reasoning surfaces (Anthropic `thinking` blocks,
   * DeepSeek/BytePlus/many OpenAI-compatible `reasoning_content`) onto this
   * single field. Additive/optional: providers that produced no reasoning
   * simply leave it unset, and every pre-existing producer/consumer of
   * `ChatMessage` is unaffected.
   */
  reasoning_content?: string;
  /**
   * 2026-09: marks a synthetic `role: 'system'` message that
   * `context-compaction-service.ts`'s `compact()` generated to summarize
   * older conversation turns, as distinct from the caller's originally-
   * authored system message(s). Additive/optional — every existing producer
   * and consumer of `ChatMessage` is unaffected. Provider adapters that
   * carry `system` content as cacheable blocks (see the Anthropic adapter's
   * `convertMessages()`) use this to keep the summary's turn-to-turn-
   * changing text OUT of the stable, cache_control-marked prefix; folding it
   * in would invalidate the entire cached block on every request.
   */
  isCompactionSummary?: boolean;
}

/**
 * Additive widening for media-capable judge prompts (MediaJudgeEvaluator).
 * `video_frame` / `audio_transcript` let a judge prompt carry a sampled video
 * frame or an audio transcript as a DISTINCT, labeled part instead of folding
 * them into an opaque `text` block — a consumer (or a future audio/video-native
 * provider) can tell "this is a machine-sampled frame / transcript" from
 * authored rubric prose. Existing `'text'|'image_url'`-only consumers are
 * unaffected: this is a union WIDENING, and every provider adapter that maps
 * content parts already does so via non-exhaustive `if/else if` chains (never
 * an exhaustive `switch` with a `never` fallthrough), so an unrecognised part
 * type is simply ignored by code that hasn't been taught about it yet.
 * `MediaJudgeEvaluator` itself never sends these two variants over the wire —
 * it normalizes them to plain `text`/`image_url` parts immediately before
 * building the provider `ChatRequest`, so every existing adapter keeps working
 * unmodified today.
 */
export type MessageContent =
  TextContent | ImageContent | VideoFrameContent | AudioTranscriptContent | VideoContent;

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'low' | 'high' | 'auto';
  };
}

/** A single sampled video frame, embedded as an image with its source offset. */
export interface VideoFrameContent {
  type: 'video_frame';
  image_url: {
    url: string;
    detail?: 'low' | 'high' | 'auto';
  };
  /** Offset of this frame inside the source video, in seconds. */
  timestamp_sec: number;
  /** False when `timestamp_sec` is a nominal sampling-grid estimate rather than
   *  a measured ffmpeg timestamp (mirrors `ExtractedFrame.timestampMeasured`
   *  in `services/media/ffmpeg-media-toolkit.ts`) — a consumer must not present
   *  an unmeasured offset as a fact. */
  timestamp_measured: boolean;
}

/**
 * A whole video as model input (data URI or URL). Only adapters that declare
 * `supportsNativeVideoInput()` translate it; every other adapter ignores the
 * part, which is why the native video path excludes them.
 */
export interface VideoContent {
  type: 'video_url';
  video_url: { url: string };
}

/** A machine transcript of an audio candidate, labeled distinctly from authored text. */
export interface AudioTranscriptContent {
  type: 'audio_transcript';
  text: string;
}

export interface FunctionCall {
  name: string;
  arguments: string; // JSON string
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: FunctionCall;
  /**
   * Wire-protocol slot for this tool call within a single assistant turn.
   *
   * Mirrors OpenAI's `delta.tool_calls[].index`: the streaming SSE wire
   * format sends multiple tool calls interleaved by this index — the first
   * chunk of a call carries `index` + `id` + `function.name`, and every
   * continuation chunk carries only `index` + a `function.arguments`
   * fragment (no `id`/`name` repeated). A client reconstructing concurrent
   * (parallel) tool calls from a stream MUST key accumulation on `index`,
   * not on array position, since a provider can interleave fragments for
   * several in-progress calls across the same stream.
   *
   * Optional and additive: non-streaming call sites (the final, complete
   * `message.tool_calls` array) do not need it — array position already
   * unambiguously identifies each call there. Every NEW construction site
   * (streaming or non-streaming) should still populate it so downstream
   * consumers have one consistent field to rely on instead of guessing
   * whether a given array is a complete message or an in-progress delta.
   */
  index?: number;
  /**
   * Provider-specific data attached to a call that the provider needs back when
   * the call is replayed in a later turn (same shape as Google's OpenAI-compatible
   * endpoint: `extra_content.google.thought_signature`). Opaque to everything but
   * the adapter that wrote it; additive and optional.
   */
  extra_content?: { google?: { thought_signature?: string } } & Record<string, unknown>;
}

export interface Tool {
  type: 'function';
  function: FunctionDefinition;
}

export interface FunctionDefinition {
  name: string;
  description?: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface AilinRuntimeConstraints {
  requiredCapabilities?: ModelCapability[];
  requiredTools?: string[];
  requiredEndpoint?: string;
  preferredProviders?: string[];
  excludedProviders?: string[];
  maxInputCostPer1k?: number;
  maxOutputCostPer1k?: number;
  maxAverageCostPer1k?: number;
  minContextWindow?: number;
  /** Enable explicit chain-of-thought reasoning in collective strategies.
   *  Models are prompted to expose reasoning inside <reasoning> tags.
   *  Reasoning is captured in ModelExecution.reasoning and passed to synthesizers.
   *  Cost: ~30-50% more tokens per participant. Default: false. */
  enable_reasoning?: boolean;
  /** Enable the Observer/Narrator — a fast local model (Ollama sidecar) that
   *  narrates the collective intelligence process in real-time on a SEPARATE
   *  SSE channel (ailin_metadata.type='observer'; delta.content stays empty, so
   *  naive OpenAI clients are unaffected). The narration model is DISCOVERED
   *  from the sidecar's /v1/models (no hardcoded model). Degrades to a silent
   *  no-op if no backend resolves.
   *  Default: ON (undefined/true enable it); set enable_observer:false to opt
   *  out, or OBSERVER_DEFAULT_ENABLED=false as a global kill-switch. */
  enable_observer?: boolean;

  /** Inline "process header": promote the FIRST observer narration to the MAIN
   *  channel (delta.content) so a naive OpenAI client sees visible opening tokens
   *  in ~4s instead of the ~30-52s silence before the collective's synthesis. The
   *  remaining narrations stay off-channel. Trade-off: it places a short process
   *  preamble INSIDE the answer message — nice for an interactive UI, surprising for
   *  a programmatic caller. Default: OFF (opt-in). Global default override via
   *  COLLECTIVE_INLINE_NARRATION=true. */
  inline_narration?: boolean;

  /**
   * Objective answer check for a task with a verifiable answer (best-of-N, #2).
   * SERIALIZABLE form of `OrchestrationContext.answerVerifier` — the engine
   * resolves it (answer-check-resolver.ts) into the in-process predicate before
   * dispatch, so an HTTP caller (e.g. the v4 benchmark driver) can arm the
   * verifier. When set and the resolved strategy is collective, a
   * checker-verified candidate overrides the judge-driven selection. Omit for
   * open-ended tasks — without it the collective has no objective edge.
   */
  answer_check?: import('../core/orchestration/verification/answer-check-resolver').AnswerCheckSpec;
  /** Tie-break among checker-passing candidates ('majority' default; 'min'/'max'
   *  for extremal tasks). Ignored without `answer_check`. */
  answer_check_among?: 'majority' | 'min' | 'max';
  /** What the checker inspects: 'final' (default — the extracted FINAL line) or
   *  'full' (the ENTIRE reply — for CODE / structured artefacts like a self-contained
   *  HTML canvas scene where the objective property is structural). */
  answer_check_scope?: 'final' | 'full';
  /** Completion signals for a 'full'-scope check (SERIALIZABLE form of the
   *  experiment task's `answerCheckCompletionAnyOf`): at least ONE must appear
   *  in a candidate for it to be verifiable (e.g. ['</html>', '</script>']).
   *  A structural check's needles sit near the START of the artifact, so a
   *  reply clipped at the token cap still contains them while being
   *  non-runnable — without a closing signal such a candidate must not be
   *  selected as "verified". Ignored for 'final' scope. */
  answer_check_completion_any_of?: readonly string[];
}

export interface AilinBillingProfile {
  enabled?: boolean;
  inputMarkupMultiplier?: number;
  outputMarkupMultiplier?: number;
  flatFeeUsd?: number;
  minimumChargeUsd?: number;
  maximumChargeUsd?: number;
  minInputCostPer1kUsd?: number;
  minOutputCostPer1kUsd?: number;
}

/**
 * Closed, graded "effort" contract for `ChatRequest.reasoning_effort` (2026-09).
 * Deliberately `'low' | 'medium' | 'high'` only — matching OpenAI's
 * public o-series API exactly — rather than the wider closed enum BytePlus
 * invented (`none/minimal/low/medium/high/xhigh/max`, see
 * byteplus-adapter.ts:265-272): the canonical, PUBLIC field targets the
 * common industry convention, and a per-provider adapter remains free to
 * fill in its own extra tiers around this 3-value core when it maps the
 * canonical field onto its native surface (a later PR's job, not this one's).
 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

/**
 * S0-07: key of `ChatRequest`'s engine-only provenance stamp — the tool
 * names the orchestration engine itself attached (`applyRecommendedTools`).
 * Symbol-keyed so no JSON request body can ever carry it; the tenant tool
 * allowlist (`isTenantAutoExecutable`, tool-registry.ts) trusts nothing else
 * as proof that a tool was not declared by the client.
 */
export const SERVER_ATTACHED_TOOL_NAMES: unique symbol = Symbol('ailin.serverAttachedToolNames');

/**
 * R1-31: key of `ChatRequest`'s engine-only tenant stamp — the organization and user the request
 * runs for, taken from the authenticated orchestration context. Symbol-keyed for the same reason
 * as `SERVER_ATTACHED_TOOL_NAMES`; every tool a strategy executes runs under this tenant.
 */
export const REQUEST_TENANT: unique symbol = Symbol('ailin.requestTenant');

export interface RequestTenant {
  organizationId?: string;
  userId?: string;
}

export interface ChatRequest {
  /** See `SERVER_ATTACHED_TOOL_NAMES`. Set only by the orchestration engine. */
  [SERVER_ATTACHED_TOOL_NAMES]?: readonly string[];
  /** See `REQUEST_TENANT`. Set only by the orchestration engine. */
  [REQUEST_TENANT]?: RequestTenant;
  model?: string; // Optional - let orchestration decide if not specified
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  stop?: string | string[];
  stream?: boolean;
  tools?: Tool[];
  tool_choice?: 'none' | 'auto' | { type: 'function'; function: { name: string } };
  response_format?: { type: 'json_object' | 'text' };
  /** F3 (2026-10-19) — server-attachment provenance for the single-voter
   *  tool authorization (`executeModelWithTools`'s
   *  `singleVoterAuthorizedTools`): names this ENGINE attached server-side
   *  via `applyRecommendedTools`' media_plan offer. Clients can send this
   *  field in a raw request body, so it is only ever trusted in
   *  combination with the server-constructed
   *  `OrchestrationContext.__mediaPlannerToolAccess` flag — a client-crafted
   *  marker alone never authorizes anything. Always OVERWRITTEN (never
   *  merged) when the engine stamps it. */
  __serverOfferedToolNames?: string[];

  // Ailin-specific extensions
  strategy?: ExecutionStrategyName | StrategyInputName;
  triageStrategy?: TriageStrategy; // Strategy for triage model selection (speed/cost/quality/balanced/adaptive)
  triageCollective?: number; // Number of models for collective triage (1-3, default: 1). Multiple models will vote/consensus
  max_cost?: number; // Maximum cost in USD
  /** Server-set ONLY (never trust a client-supplied value) by chat-routes.ts's
   *  anonymous/free-tier gates — see free-tier-quota-gate.ts and
   *  anonymous-quota-gate.ts. Caps `orchestration-engine.ts`'s triage-recommended
   *  strategy to a bounded-cost one (see `applyFreeTierStrategyCap`), since a raw
   *  `max_cost` ceiling alone bounds each model call within a collective strategy
   *  but not the sum across a multi-round one (debate/consensus). */
  ailin_free_tier_scope?: boolean;
  /** Server-set ONLY by chat-routes.ts's free-tier credits-continue path: the
   *  ACTING USER's organization id, resolved from the forwarded identity (NOT
   *  the API key's org — the dedicated chat-free-tier key belongs to a platform
   *  org whose wallet would otherwise silently absorb every user's debit).
   *  prepaid-wallet-gate.ts prefers this over the request's authenticated org
   *  for BOTH the pre-execution hold and the post-execution debit. */
  ailin_wallet_org?: string;
  /** Server-set ONLY by the orchestration engine (2026-11): the execution
   *  system prompt (identity, guardrails, language mirror) it prepended to
   *  `messages`, carried alongside so strategy sub-requests that replace
   *  `messages` can re-inherit it at BaseStrategy.executeModel (see
   *  execution-system-prompt-inheritance.ts). chat-routes strips any
   *  client-supplied value. */
  ailin_execution_system_prompt?: string;
  /** Server-set ONLY by chat-routes.ts's anonymous gate. Carries the
   *  visitor-identity signals (fingerprint, IP, UA, Accept-Language) the
   *  anonymous-chat-audit service needs to persist one investigable row per
   *  anonymous completion. Clients cannot set this — the handler overwrites
   *  it from the trusted `X-Anonymous-Visitor-*` headers. */
  ailin_anonymous_context?: {
    apiKeyId: string;
    visitorFingerprint: string;
    visitorIp?: string;
    userAgent?: string;
    acceptLanguage?: string;
  };
  /**
   * Server-set ONLY by chat-routes.ts (session affinity, 2026-09).
   * Carries the resolved API-key id (from the authenticated request, never
   * client-supplied) and, when present, the client-supplied
   * `x-ailin-conversation-id` header down through buildContext() so the
   * session-affinity cache key can be scoped to the real caller instead of
   * only organizationId/userId — a single org/user can hold multiple API
   * keys whose conversations must not cross-pollinate. Clients cannot set
   * this directly: the handler overwrites it unconditionally right after
   * normalizeChatRequest(), mirroring `ailin_anonymous_context`'s pattern.
   */
  ailin_session_scope?: {
    apiKeyId?: string;
    conversationId?: string;
  };
  /** OpenAI-compatible end-user identifier. Untrusted; never stored raw. */
  user?: string;
  /** Client opt-out: `false` disables memory reads and writes for this request. */
  ailin_memory?: boolean;
  /**
   * Server-set ONLY (core/memory/end-user-memory.ts): the end-user subject
   * (authenticated user, verified acting user, or HMAC of the `user` field
   * per organization and API key). Partitions the semantic cache.
   */
  ailin_end_user?: {
    subjectId: string;
    source: 'authenticated_user' | 'acting_user' | 'end_user_field';
  };
  /**
   * Server-set ONLY (core/memory/end-user-memory.ts): present when this
   * request may read and write memory, for exactly this organization and
   * end-user subject.
   */
  ailin_memory_scope?: {
    organizationId: string;
    subjectId: string;
    source: 'authenticated_user' | 'acting_user' | 'end_user_field';
  };
  quality_target?: number; // 0-1 target quality
  no_cache?: boolean; // Skip semantic cache lookup (for experiment validation)
  freeze_learning?: boolean; // Do not feed learning/bandit updates from this request (experiment 'frozen' phase — keeps the measured system fixed)
  disable_media_generation?: boolean; // Suppress video/image generation-intent interception. The experiment judge sets this so a rubric that mentions "clip"/"render"/"create" is evaluated as text, never rerouted to (costly, wrong) media generation.
  include_subcall_content?: boolean; // Return each subcall's full output text (+ extracted reasoning) in ailin_metadata.subcalls. Off by default — the intra-collective transcript can be hundreds of KB per response. The experiment runner sets this so every voter/coordinator output is persisted for full-flow auditability.
  prefer_speed?: boolean; // Explicitly prefer fast models (independent of quality_target)
  context_size?: number; // Estimated context size
  task_type?: TaskType;
  user_specified_model?: boolean;
  /**
   * With a pinned `model`: answer with that model or fail (409/502/404), never
   * with another one. Default false (a pinned model that cannot serve is
   * substituted and the response says `model_substituted`); `STRICT_MODEL_DEFAULT=true`
   * makes it the default for pinned requests. See core/orchestration/strict-model.ts.
   */
  strict_model?: boolean;
  metadata?: Record<string, unknown>;
  ailin_alias?: string;
  ailin_constraints?: AilinRuntimeConstraints;
  ailin_billing?: AilinBillingProfile;
  /** Set when the model was a `<strategy>:<tier>` composite — the tier billed on user tokens. */
  ailin_tier?: TierId;
  ailin_tier_rate?: TierRate;
  /**
   * SERVER-SET only (chat-billing-cell.ts `bindAutoDecisionBilling`; stripped
   * from client input by normalizeChatRequest): the request is an automatic
   * decision (`model: 'auto'` or a tier-less virtual profile) billed to the
   * prepaid wallet at the real cost of what executed. `floorRate` is the
   * published rate of the floor cell of its family: it sizes the hold when the
   * client sent no `max_cost` and prices the work when no cost was measured.
   * `implicitCeilingUsd` is set by the wallet gate when the client sent no
   * `max_cost`: the hold it reserved from the available balance
   * (auto-implicit-ceiling.ts). The engine budgets against it and the debit
   * never exceeds it.
   */
  ailin_auto_billing?: { floorCell: string; floorRate: TierRate; implicitCeilingUsd?: number };

  /** Thinking budget for models with native extended thinking (DeepSeek-R1, QwQ).
   *  When set, the model uses its native thinking protocol instead of prompt injection.
   *  A more specific, numeric override of `reasoning_effort` — when both are set,
   *  this wins verbatim (see `resolveReasoningEffort` in `@/utils/reasoning-effort`). */
  thinking_budget?: number;

  /**
   * DI-TR-01 (CFM v3, 2026-10): replay-determinism seed. Server-derived ONLY —
   * BaseStrategy.executeModel stamps it from runId|strategyId|role|attempt when
   * CFM_REPLAY_DETERMINISM=true (default false; see
   * core/orchestration/replay-determinism.ts). Forwarded as `seed` on
   * OpenAI-compatible payloads; providers without seed support ignore it.
   * Never trusted from client input.
   */
  seed?: number;

  /**
   * CANONICAL public "effort" dial (2026-09) — matches the real OpenAI
   * o-series API surface (`low` | `medium` | `high`), the most widely adopted
   * convention for this concept. This is the field callers and downstream
   * per-provider adapters (BytePlus, Groq, and the OpenAI/xAI, Anthropic,
   * Google native-mapping PRs built on top of this one) should read/write
   * going forward — NOT `thinking_budget` or `ailin_constraints.enable_reasoning`
   * directly, both of which stay supported for backward compatibility.
   *
   * Resolve this (together with `thinking_budget`/`enable_reasoning`) via the
   * single canonical translation function `resolveReasoningEffort()` exported
   * from `@/utils/reasoning-effort` — never read this field ad hoc, since the
   * reconciliation rules (explicit `thinking_budget` wins verbatim; otherwise
   * this enum maps to a documented per-tier token budget; otherwise
   * `enable_reasoning` alone defaults to `medium`) live there as the single
   * source of truth.
   */
  reasoning_effort?: ReasoningEffort;

  // Multimodal extensions
  webSearch?: boolean;
  webSearchOptions?: {
    max_results?: number;
    search_context_size?: 'low' | 'medium' | 'high';
    engine?: 'native' | 'exa';
  };

  // Compositor extensions
  /** Pipeline of strategies for compositor (e.g., ['debate', 'collaborative']) */
  strategyPipeline?: string[];
  /** DAG workflow for compositor */
  strategyWorkflow?: {
    steps: Array<{ id: string; strategy: string; depends_on?: string[]; context?: string }>;
  };

  // C3 Validation extensions
  /** Components to disable for ablation study (P0.2) */
  ablation_disable?: string[];
  /** Scoring policy override (P0.4): 'observability' | 'learning' | 'benchmark' */
  scoring_policy?: string;
  /**
   * LAT-1 (2026-06-11): force the LLM judge + learning tail to run SYNCHRONOUSLY
   * on the response path. Default (false) defers them for scoring_policy='learning'
   * so the response returns with a fast heuristic-preliminary score. Set true when a
   * caller needs the judged score/cost in the immediate response.
   */
  sync_judge?: boolean;

  /**
   * P5 — Native RAG. When present, the chat pipeline retrieves the most relevant
   * chunks from the named vector stores (via the P4 vector-search service, scoped
   * to the caller's organization) using the last user message as the query, then
   * injects them as a grounding `system` message BEFORE the conversation runs.
   * The retrieved sources are surfaced in `ailin_metadata.retrieval`.
   *
   * Omit the field for unchanged (no-retrieval) behaviour.
   */
  rag_config?: RagConfig;
}

/**
 * Native RAG configuration accepted on `POST /v1/chat/completions` (P5).
 */
export interface RagConfig {
  /** Vector store IDs to search. Only stores owned by the request's org are queried. */
  vector_store_ids: string[];
  /** Per-store kNN depth (default 5, clamped 1..50). */
  top_k?: number;
  /** Hard cap on total chunks injected across all stores (default 8, clamped 1..50). */
  max_chunks?: number;
  /** Drop chunks whose cosine similarity is below this threshold (0..1). */
  score_threshold?: number;
}

export interface ChatResponse {
  id: string;
  object: 'chat.completion' | 'chat.completion.chunk';
  created: number;
  model: string; // "Ailin¹ Model" or requested model
  choices: ChatChoice[];
  usage?: Usage;

  // Ailin-specific metadata. Final completion responses carry the rich
  // `AilinMetadata` shape; SSE intermediate chunks (progress + observer +
  // clarification) use narrower discriminated variants. Discriminate via
  // the `type` field — absent on completion metadata, present on chunk
  // variants.
  ailin_metadata?:
    | AilinMetadata
    | AilinProgressMetadata
    | AilinObserverMetadata
    | AilinClarificationMetadata
    | AilinErrorMetadata
    | AilinToolCallMetadata;
}

/** SSE progress chunk: incremental step indicator emitted during long strategies. */
export interface AilinProgressMetadata {
  type: 'progress';
  message: string;
  step: number;
  total: number;
  /** i18next key the client renders instead of `message` (which stays as the EN fallback). */
  key?: string;
  /** Interpolation params for `key`, passed through to the client's `t(key, params)`. */
  params?: Record<string, string | number>;
  /** Model/provider identifiers participating in this step (narration provenance). */
  models?: string[];
}

/** SSE observer chunk: narration emitted by the observer feed during execution.
 *  `observer` = off-channel (empty delta.content); `observer_inline` = the first
 *  narration promoted to the main channel (visible opening tokens, opt-in). */
export interface AilinObserverMetadata {
  type: 'observer' | 'observer_inline';
  event: string;
  narration: string;
  reasoning?: string;
  observer_duration_ms?: number;
  /** Token-level streaming (2026-09): true when `narration` is an incremental
   *  fragment (not the complete text) of an in-flight narration call — see
   *  `ObserverNarration.partial`'s doc for the full contract. Absent on a
   *  complete/final narration chunk. */
  partial?: boolean;
  /** Groups fragments (and the final chunk) belonging to the same underlying
   *  narration call — see `ObserverNarration.narrationId`'s doc. */
  narration_id?: string;
  /** 0007a/0008 — wire identity fields projected by `toPublicNarration`
   *  (all optional; presence depends on the event and the branding/branch
   *  flags). `model_id`/`models` respect hideModels; `parents` carries the
   *  execution's structural parent refs (`{round, agentId}`) and only
   *  appears when the strategy supplied them. */
  strategy?: string;
  round?: number;
  total_rounds?: number;
  role?: string;
  participant_index?: number;
  branch_id?: string;
  error_code?: string;
  provider?: string;
  model_id?: string;
  models?: string[];
  parents?: Array<{ round: number; agentId: string }>;
}

/**
 * Clarification response: emitted by clarification-first strategy when the
 * user's request is ambiguous. The strategy returns an early response with
 * disambiguating questions instead of executing models speculatively.
 */
export interface AilinClarificationMetadata {
  type: 'clarification';
  ambiguity_score: number;
  questions: string;
}

/**
 * SSE error chunk (context-window preflight audit, 2026-09): signals a
 * classified streaming failure without necessarily leaking raw provider
 * error text. `sendSSEError` (utils/sse.ts) already always puts a safe,
 * human-readable summary in `choices[0].message.content` for every SSE
 * error — this is an ADDITIVE, machine-readable companion so an agentic
 * client can react programmatically (e.g. `code === 'context_exceeded'` ->
 * shrink the request) instead of only pattern-matching prose. `code`
 * mirrors `error-classification.ts`'s `ProviderErrorClass` values where
 * applicable, but is a plain string so callers don't need that module's
 * type to consume it.
 */
export interface AilinErrorMetadata {
  type: 'error';
  code: string;
  /** True when resending the same request is expected to succeed (e.g. a server restart). */
  retryable?: boolean;
  /** Suggested wait before the retry. */
  retry_after_seconds?: number;
}

/**
 * SSE tool-call chunk (CI-CHAT-0021, wire-v3): structural identity of ONE
 * executed tool. Name/id/duration/success only — tool OUTPUT never rides
 * the frame (it stays behind the untrusted markers in the model context).
 * The chat middleware converts this to a `collective_tool` status card.
 */
export interface AilinToolCallMetadata {
  type: 'tool_call';
  tool_name: string;
  tool_call_id: string;
  duration_ms: number;
  success: boolean;
}

export interface ChatChoice {
  index: number;
  message?: ChatMessage;
  delta?: Partial<ChatMessage>;
  finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
  logprobs?: null;
}

/** Token usage of one call. The details are subsets of the totals, billed at their own rates (R1-06). */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** cached = read from the prompt cache; cache_creation(_1h) = written with the 5-minute (1-hour) lifetime. */
  prompt_tokens_details?: { cached_tokens?: number; cache_creation_tokens?: number; cache_creation_1h_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

// ============================================
// Embedding Types
// ============================================

export interface EmbeddingRequest {
  model: string;
  input: string | string[];
  user?: string;
  encoding_format?: 'float' | 'base64';
  dimensions?: number;
  /**
   * Provider-specific escape hatch, mirroring the `options` bag every
   * request type in `model-client.ts` already carries. Adapters MUST ignore
   * keys they do not understand — this is not a second contract, it is the
   * documented way to reach a vendor field that has no cross-provider
   * meaning (e.g. BytePlus ModelArk's `instructions`, which the vendor
   * warns "directly determines model inference performance" and which no
   * adapter may fabricate on the caller's behalf).
   */
  options?: Record<string, unknown>;
}

export interface EmbeddingData {
  object: 'embedding';
  embedding: number[];
  index: number;
}

export interface EmbeddingResponse {
  object: 'list';
  data: EmbeddingData[];
  model: string;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
    completion_tokens?: number;
  };
}

export interface AilinMetadata {
  strategy_used: string;
  models_used: string[]; // Array of model names (hidden if branding enabled)
  model_count: number;
  execution_time_ms: number;
  /**
   * `null` ONLY behind `MEDIA_COST_NULL_ON_UNKNOWN=on` (default off, see
   * `cost-normalization-service.ts`'s `isMediaCostNullOnUnknownEnabled`),
   * and only on call sites that fabricate a `0` for a media generation whose
   * real cost was never reported. Every existing reader already treats a
   * nullish value as "no cost data" (`?? 0` / `typeof === 'number'` guards);
   * with the flag off this field stays the plain `number` it always was.
   */
  cost_usd: number | null;
  resolved_strategy?: CanonicalStrategyName;
  resolved_model?: string;
  final_decider_model_id?: string;
  final_decider_model_name?: string;
  final_decider_role?: string;
  fallback_chain?: string[];
  provider?: string;
  quality_score?: number;
  cache_hit: boolean;
  triage_intent?: string;
  triage_complexity?: string;
  triage_strategy?: string;
  /** Mirrors TriageDecision.source — lets a caller detect a request that
   *  silently degraded to heuristic triage without parsing `triage_reason`. */
  triage_source?: 'llm' | 'heuristic';
  /** Human-readable detail behind the triage decision; absent when triage set no `reason`. */
  triage_reason?: string;
  // Per-subcall decomposition for benchmark auditability
  subcalls?: Array<{
    model_id: string;
    model_name: string;
    /** The `model` the provider reported in its own response (as-served identity). */
    provider_model?: string | null;
    role: string;
    cost_usd: number;
    latency_ms: number;
    success: boolean;
    error: string | null;
    tokens: Record<string, number> | null;
  }>;
  decision_source?: string | null;
  decision_id?: string; // rate this answer with POST /v1/feedback (R2-08)
  objective_verification?: Record<string, unknown>; // verdicts of the objective verifiers (R2-04)
  /** True when the orchestration engine returned the `[DEGRADED]` placeholder
   *  (every provider attempt failed) rather than a real model response. */
  degraded?: boolean;
  /** Machine-readable reason for `degraded` (e.g. 'empty_response_after_fallback'). */
  degraded_reason?: string;
  /**
   * The model the CLIENT pinned, verbatim. Absent when the client sent `auto`,
   * an `ailin-*` alias, or no model at all — i.e. when there was nothing to
   * substitute in the first place.
   */
  requested_model?: string;
  /**
   * True when the client pinned a model and a DIFFERENT one answered.
   *
   * Added 2026-09 for a measured blind spot: a circuit breaker opening for a
   * whole provider made traffic fall through to another provider, and the
   * response reported `degraded: false` with no other signal — a caller asking
   * for one vendor received another with nothing to distinguish it from a
   * normal answer. `degraded` was not lying about its own meaning (it says "the
   * `[DEGRADED]` placeholder was returned"); the substitution simply had no
   * field, in a response that carried no provider either.
   *
   * Deliberately NOT folded into `degraded`: two readers key off that flag's
   * current meaning (the preliminary-quality suppression in the engine and the
   * `outcome: 'degraded'` metric label), and a served-by-a-substitute response
   * is a real answer, not a placeholder.
   */
  model_substituted?: boolean;
  /**
   * Present only when `model_substituted` is true: the provider that served the
   * substitute, and the provider the pinned model belongs to when known.
   */
  substituted_provider?: string;
  /**
   * Streaming throw-guard recovery (2026-08-16 follow-up). Present ONLY on the
   * final chunk of a streaming request whose strategy threw before emitting any
   * answer content, and which the engine recovered rather than failing the
   * stream. Absent on every normal response.
   *
   * Deliberately part of `AilinMetadata` (the completion shape, which carries NO
   * `type` discriminator) rather than a new SSE chunk variant: this IS the final
   * completion chunk, and the two consumers that key off the presence of `type`
   * would both misbehave otherwise — `responses-routes.ts` would classify the
   * chunk as metadata-only and DROP the recovered answer text, and
   * `applyBranding()` skips redaction for `type`-carrying variants, which would
   * leak the fallback provider's real model name past AILIN_HIDE_MODELS. Carried
   * here, the recovered model travels in the already-redacted `models_used` /
   * `resolved_model` fields instead.
   */
  stream_recovery?: boolean;
  /** How the recovered answer was obtained ('models_used' | 'dynamic_fallback').
   *  Absent when recovery produced only the `[DEGRADED]` placeholder. */
  stream_recovery_source?: string;
  /** The original strategy throw that triggered the recovery. */
  strategy_execution_error?: string;
  /**
   * Best-of-N observability (#2): how the collective selected its final answer
   * ('synthesis' | 'best_individual_fallback' | 'verified_individual' |
   * 'agreement_individual'). 'recovered_participant' (2026-11) means the
   * synthesizer/adjudicator failed and the engine served ONE participant's
   * answer instead (see answer_recovered). Absent for single-model executions.
   */
  aggregation_method?: string;
  /**
   * As-served roster (A10c item 6): names of the models that actually served
   * each role, fallback substitutions included, one entry per participant;
   * distinct from `models_used` (the full attempt chain). Redacted by
   * applyBranding under hideModels exactly like models_used.
   */
  models_served?: string[];
  /**
   * Honest provenance when a collective's synthesizer/adjudicator failed and
   * the engine served a participant's answer instead (2026-11). Before this
   * field the wire showed the collective strategy_used, degraded: false and
   * no aggregation_method. Present ONLY on recovered answers.
   */
  answer_recovered?: boolean;
  /** 'models_used' (an existing participant answer) | 'dynamic_fallback' (a fresh single-model call). */
  answer_recovery_source?: string;
  /** Objective-checker telemetry (present only when the request carried an
   *  `answer_check` and a collective strategy evaluated it). */
  verification?: {
    decision: string;
    method: string;
    confidence: number;
    verified_count: number;
    total_count: number;
    verified_model_id: string | null;
  };
  /**
   * P5 — Native RAG retrieval provenance. Populated when the request carried a
   * `rag_config`. Lists the chunks injected into the prompt (with their source
   * store/file and similarity score), the queried store IDs, and the count.
   * Absent when no `rag_config` was supplied.
   */
  retrieval?: RetrievalMetadata;
  /**
   * Non-textual artifacts (image/video/audio) produced by media-generation
   * stages of a multi-stage triage plan. Absent for single-stage/purely
   * textual executions. Additive — `choices[].message.content` is unaffected.
   */
  artifacts?: AilinArtifact[];
  /**
   * Media/document artifacts surfaced by a participant model's tool calls
   * during a collective strategy's execution (e.g. `generate_media`
   * invoked by a voter/debater/panelist mid-conversation) — see
   * `ModelExecution.artifacts` and `mergeArtifacts()` (base-strategy.ts).
   *
   * Also carries a SECOND family of independent producers
   * (chat-request-processor.ts, `processChatRequestImpl`, non-streaming path
   * only): proactive extras that scan the finished text response for a
   * signal worth materializing without the caller asking for a file —
   * `buildProactiveTableChartArtifact` (proactive-structured-extras.ts, a
   * chart image for a genuine multi-row/multi-column markdown comparison
   * table), `buildProactiveCodeFileArtifact` (proactive-code-file-extra.ts, a
   * downloadable file for a large well-formed fenced code block), and
   * `buildProactiveDocumentArtifact` (proactive-document-extra.ts, a
   * markdown document or CSV for a long structured report or a flat list of
   * uniform data records). None of these entries has a `sourceToolCallId`/
   * `role` (none was produced by a tool call) — `meta.source` (one of
   * `'proactive_table_chart'` / `'proactive_code_file'` /
   * `'proactive_document_export'`) identifies which extra produced it.
   *
   * Deliberately a SEPARATE field from `artifacts` above: that field carries
   * `AilinArtifact` (stage_name/stage_index — multi-stage triage plan
   * provenance), while this one carries `ArtifactRef` (tool_call_id/role —
   * collective-strategy provenance). The two pipelines produce differently
   * shaped records and neither is a subset of the other, so they are not
   * merged into one array. Absent when no contributing execution's tool
   * calls produced an artifact and no proactive extra fired. Additive —
   * `choices[].message.content` is unaffected either way.
   */
  tool_artifacts?: ArtifactRef[];
  /** Prompt variant ID selected by the variant bandit (if active). */
  prompt_variant?: string;
  /** SHA-256 hash (truncated) of the prompt slot values used (for audit). */
  prompt_slot_hash?: string;
  /**
   * 01C.1B-R/P — dry-run fail-closed gate + plan-fingerprint parity metadata.
   * Populated ONLY on responses short-circuited by `applyDryRunFailClosedGate`
   * (eval.dryRun=true / eval.planOnly=true / eval.executionParityCheck=true).
   * Absent on every real (billable) execution response.
   */
  dryRun?: boolean;
  /** Sanitized consensus plan snapshot (no prompts/secrets) for the dry-run. */
  consensusPlan?: unknown;
  /** One-shot handoff token between a dry-run plan and its later real execution. */
  executionPlanId?: string;
  /** SHA-256 over the sanitized plan snapshot — see consensus-plan-fingerprint.ts. */
  planFingerprint?: string;
  planSource?: 'dry_run' | 'runtime_planner' | 'approved_dry_run_plan';
  plannerVersion?: string;
  registryScope?: 'full_system_registry';
  probeScope?: 'auxiliary';
  roleSpecificRetrieval?: boolean;
  /** True when this response answered an `executionParityCheck=true` request. */
  executionParityCheck?: boolean;
  /** True when the recomputed ("would execute") fingerprint matched `approvedPlanFingerprint`. */
  planFingerprintMatched?: boolean;
  approvedPlanFingerprint?: string;
  wouldExecutePlanFingerprint?: string;
  plannedJudgeModelId?: string | null;
  wouldExecuteJudgeModelId?: string | null;
  plannedSynthesizerModelId?: string | null;
  wouldExecuteSynthesizerModelId?: string | null;
  // Internal tracking (never exposed to client)
  _internal?: {
    actual_models?: string[];
    actual_providers?: string[];
    actual_strategy?: string;
    cache_layer?: string;
    cache_latency?: number;
  };
}

/**
 * P5 — Native RAG retrieval provenance surfaced in `ailin_metadata.retrieval`.
 * Real data sourced from the P4 vector-search service.
 */
export interface RetrievalMetadata {
  /** Chunks injected into the prompt, ordered by descending similarity. */
  chunks: Array<{
    vector_store_id: string;
    file_id: string;
    /** Cosine similarity in [0,1] (1 = identical). */
    score: number;
    /** Truncated preview of the chunk text (for auditability; not the full content). */
    content_preview: string;
  }>;
  /** Vector store IDs that were queried. */
  store_ids: string[];
  /** Number of chunks injected (== chunks.length). */
  chunk_count: number;
}

/**
 * A non-textual artifact produced by a media-generation stage of a
 * multi-stage triage plan (executeMultiStagePlan). Surfaced to the client
 * via `ailin_metadata.artifacts` — additive to the OpenAI-compatible
 * `choices[].message.content` contract, never a replacement for it.
 */
export interface AilinArtifact {
  modality: 'image' | 'video' | 'audio' | 'file';
  /** Name of the triage stage that generated this artifact. */
  stage_name: string;
  /** Index of the stage within the plan's `stages` array. */
  stage_index: number;
  url?: string;
  b64_json?: string;
  mime_type?: string;
  /** Suggested filename (extension included), populated for `modality: 'file'`. */
  filename?: string;
  /** Provider-echoed revised prompt (common for image generation). */
  revised_prompt?: string;
  provider?: string;
  model?: string;
  duration_ms?: number;
  /** Real per-artifact cost, via `computeModalityCost`/`normalizeCost` — set
   *  for image/video artifacts produced through `MediaConsensusStrategy`
   *  (wired 2026-09-27; see `media-consensus-strategy.ts`). Still absent for
   *  most other artifact producers, and even where wired this usually
   *  resolves to `undefined` in practice (most provider adapter responses
   *  carry no raw cost/token-usage field for image/video generation) —
   *  absent rather than a fabricated number. See `ModelExecution.costSource`. */
  cost_usd?: number;
  /** Provenance of `cost_usd` (`normalizeCost` costSource). Absent means unknown,
   *  which consumers must treat as not reported. */
  cost_source?: CostSource;
  /** Present when generation failed but the pipeline degraded gracefully
   *  (url/b64_json absent in this case). */
  error?: string;
  metadata?: Record<string, unknown>;
}

// ============================================
// Orchestration Types
// ============================================

export type CanonicalStrategyName =
  | 'single'
  | 'cost'
  | 'speed'
  | 'quality'
  | 'balanced'
  | 'parallel'
  | 'sequential'
  | 'collaborative'
  | 'hybrid'
  | 'competitive'
  | 'expert-panel'
  | 'massive-parallel'
  | 'cost-cascade'
  | 'quality_multipass'
  | 'adaptive'
  | 'contextual'
  | 'hierarchical'
  | 'consensus'
  | 'reinforcement'
  | 'debate'
  | 'war-room'
  | 'blind-debate'
  | 'devil-advocate-consensus'
  | 'safety-quorum'
  | 'diversity-ensemble'
  | 'stigmergic-refinement'
  | 'swarm-explore'
  | 'clarification-first'
  | 'research-synthesize'
  | 'critique-repair'
  | 'double-diamond'
  | 'multi-hop-qa'
  | 'persona-exploration'
  | 'agentic'
  | 'compositor'
  | 'sensitivity-consensus'
  | 'tri-role-collective'
  | 'verified-code'
  | 'dynamic';

export type StrategyInputName =
  | CanonicalStrategyName
  | 'quality-multi-pass'
  | 'quality-multipass'
  | 'clarify'
  | 'research'
  | 'multi-hop'
  | 'personas'
  | 'fast'
  | 'auto';

export type ExecutionStrategyName =
  | 'single'
  | 'parallel'
  | 'sequential'
  | 'collaborative'
  | 'hybrid'
  | 'competitive'
  | 'expert-panel'
  | 'massive-parallel'
  | 'cost-cascade'
  | 'quality-multipass'
  | 'adaptive'
  | 'contextual'
  | 'hierarchical'
  | 'consensus'
  | 'reinforcement'
  | 'debate' // Multi-turn debate between models
  | 'war-room' // Commander decomposes → parallel specialists → critique → synthesis
  | 'blind-debate' // Parallel independent responses → adjudicator synthesis (anti-cascade)
  | 'devil-advocate-consensus' // N-1 propose + 1 critique → synthesis (anti-groupthink)
  | 'safety-quorum' // N models assess safety via majority vote (quorum sensing)
  | 'diversity-ensemble' // Max cross-provider diversity parallel + synthesis (diversity-yields-better-aggregation)
  | 'stigmergic-refinement' // Sequential: draft → refine → critique → synthesize (stigmergy)
  | 'swarm-explore' // Multi-angle parallel exploration + aggregation (swarm intelligence)
  | 'clarification-first' // Assess ambiguity → generate clarification questions → delegate
  | 'research-synthesize' // Parallel research → evidence ranking → confidence-based synthesis
  | 'critique-repair' // Adaptive loop: generate → critique → repair until quality target met
  | 'double-diamond' // Macro: discover → define → develop → deliver (4 phases with gates)
  | 'multi-hop-qa' // Decompose → topological execution with context accumulation → synthesize
  | 'persona-exploration' // 10-20 diverse personas respond → aggregator synthesizes best insights
  | 'agentic' // Autonomous: plan workflow → execute steps (tools + LLM) → deliver result
  | 'compositor' // Pipeline/DAG composition of multiple sub-strategies
  | 'sensitivity-consensus' // Iterative coordination: decision + sensitivity + state + convergence
  | 'tri-role-collective' // Cyclical Planner → Solver → Auditor with revise loop until acceptance
  | 'verified-code' // Generate → execute in sandbox → repair → select by tests (or abstain)
  | 'cached' // Response served from semantic cache
  | 'auto' // Let system decide
  // Bounded agentic loop over the capability surface for
  // multi-modal media composition. Gated behind MEDIA_PLANNER_ENABLED
  // (default false) and NOT in STRATEGY_INPUT_VALUES / the triage-selectable
  // set — reached only via the dedicated gate in
  // `core/orchestration/strategies/media-planner-gate.ts`, never by a
  // caller-specified `strategy` field.
  | 'media-planner';

/**
 * Canonical runtime list of task types. The `TaskType` union below is DERIVED
 * from this array so type-level and runtime-level task types cannot drift —
 * the selection-criteria validator (and any other runtime gate) must consume
 * this array, never a private copy (a private copy of 9 entries rejected
 * 'reasoning' in prod for months while the union carried 17 members).
 */
export const TASK_TYPES = [
  'code-generation',
  'code-review',
  'debugging',
  'refactoring',
  'documentation',
  'testing',
  'analysis',
  'qa',
  'general',
  'caching',
  'reasoning',
  'decision-making',
  'architecture',
  'creative',
  'factual-qa',
  'adversarial',
  'document-understanding',
  // R2-12: classes the collective is evaluated on separately. Each keeps its own bandit niche,
  // route and metrics label; before them, all of these collapsed into 'general'.
  'cybersecurity',
  'agentic-tool-use',
  'translation',
  'math',
  'realtime-voice',
  'media-image',
  'media-audio',
  'media-video',
] as const;

export type TaskType = (typeof TASK_TYPES)[number];

/**
 * R2-12: the task types added after the first 17, and the type their traffic was recorded under
 * before they existed. `normalizeSelectionTaskType` sent every one of them to 'general', so their
 * bandit and selection history lives in the 'general' niches; a niche of a new type with no
 * observation of its own starts from that history (shrunk), never from zero and never by moving
 * the old counts.
 */
export const TASK_TYPE_LINEAGE: Readonly<Partial<Record<TaskType, TaskType>>> = {
  cybersecurity: 'general',
  'agentic-tool-use': 'general',
  translation: 'general',
  math: 'general',
  'realtime-voice': 'general',
  'media-image': 'general',
  'media-audio': 'general',
  'media-video': 'general',
};

export interface ExecutionStrategy {
  id: string;
  name: ExecutionStrategyName;
  displayName: string;
  description: string;
  minModels: number;
  maxModels: number;
  estimatedCost: number; // Base cost multiplier
  estimatedQuality: number; // Expected quality improvement
  estimatedDuration: number; // Duration multiplier
  suitableFor: TaskType[];
  implementation: StrategyImplementation;
}

export interface StrategyImplementation {
  execute: (request: ChatRequest, context: OrchestrationContext) => Promise<OrchestrationResult>;
}

/**
 * Simple user context for route handlers and services
 * that don't need full orchestration context
 */
export interface RequestUserContext {
  organizationId: string;
  userId?: string;
  requestId: string;
}

/**
 * Full orchestration context for strategy execution
 */
export interface OrchestrationContext extends RequestUserContext {
  models: Model[];
  budget?: number;
  qualityTarget?: number;
  maxCost?: number;
  /**
   * SOTA wave-4: per-request COGS margin guard for `<strategy>:<tier>`
   * targets, computed by the engine from the tier rate card (revenue ×
   * (1 − marginTarget)). `budget` is min(maxCost, this) — strategies treat
   * `budget` as the spend ceiling; this field is the COGS-specific cap kept
   * for breach traces (resolveCogsBudgetDegradation) and explicit consumers.
   */
  cogsBudgetUsd?: number;
  taskType: TaskType;
  contextSize: number;
  triage?: TriageDecision;
  /** F2: media-routing classification (LLM or heuristic fallback). Set only
   *  when the heuristic gate was ambiguous AND llmRouting is enabled. The
   *  MediaPlannerStrategy reads `enrichedPrompt` from here for its
   *  `originalRequest`. */
  mediaRouting?: MediaRoutingDecision;
  /** F3: engine-resolved effective toolAccess (`MEDIA_PLAN_INDIVIDUAL_TOOL`
   *  OR the org canary). Server-side field — contexts are constructed
   *  internally (buildContext / route handlers), never from client input,
   *  which is what makes it usable as half of the single-voter
   *  authorization predicate. */
  __mediaPlannerToolAccess?: boolean;
  /**
   * D-01 (2026-10-23): subset of GATED_COLLECTIVE_FAMILIES whose per-family
   * runtime gate is ENABLED for this request's org (env flag OR org canary),
   * resolved once per request in buildContext. Server-side field — contexts
   * are constructed internally, never from client input. selectStrategyCore
   * excludes gated families NOT in this set from every AUTOMATIC selection
   * source (triage / archive / Pareto / bandit / heuristic) and rejects
   * explicit internal dispatch (strategy_invoke, nested contexts) with the
   * route gate's 403 semantics. Undefined = not yet resolved; the sync check
   * falls back to the pure env read (still enforcing the default-OFF posture,
   * without the canary half).
   */
  __gatedCollectiveFamiliesAllowed?: ReadonlySet<string>;
  preferredModelIds?: string[];
  preferSpeed?: boolean;
  preferQuality?: boolean;
  requiredCapabilities?: ModelCapability[];
  requiredTools?: string[];
  requiredEndpoint?: string;
  preferredProviders?: string[];
  excludedProviders?: string[];
  maxInputCostPer1k?: number;
  maxOutputCostPer1k?: number;
  maxAverageCostPer1k?: number;

  /**
   * Free-text semantic query forwarded to the DynamicModelSelector for
   * RRF-fused (lexical + vector) candidate reranking via the
   * CapabilitySearchService singleton (ADR-022). Populated by the
   * orchestration engine from the user's prompt when `model` is `auto`
   * or unspecified. When omitted, the selector skips the rerank and
   * falls back to legacy 6-component scoring only.
   */
  semanticQuery?: string;

  /** Heuristic capability inference result (Layer 3 — local, <1ms) */
  capabilityInference?: import('../core/orchestration/capability-inference.js').CapabilityInferenceResult;
  /** Semantic execution plan from triage (Layer 2) or inference (Layer 3) */
  executionPlan?: TriageExecutionPlan;

  /**
   * Capability invoker for cross-modal strategy execution.
   * Allows strategies to invoke STT, TTS, translation, etc.
   * alongside chat — enabling multimodal pipelines.
   */
  invoker?: import('../core/orchestration/capability-invoker.js').CapabilityInvoker;

  /** C3 P0.2: Ablation flags for controlled experiments */
  ablationFlags?: import('../core/validation/c3/ablation-config.js').AblationFlags;
  /** C3 P0.4: Scoring policy override */
  scoringPolicy?: import('../core/validation/c3/scoring-policy.js').ScoringPolicy;
  /**
   * LAT-3: set by the orchestration engine after it enriches the request with
   * semantic-memory context, so strategy-level enrichWithMemories() skips the
   * duplicate embedding + pgvector retrieval (and duplicate prompt block).
   */
  memoryEnriched?: boolean;
  /**
   * LAT-3: true whenever the engine's own concurrent memory search has
   * RESOLVED for this request (hit or miss) — a pgvector round trip already
   * happened across every memory type, scoped to this end-user subject.
   * Independent of whether anything was found; see memoryEnriched for that.
   * Strategy-level enrichWithMemories() does not search again once this is
   * true.
   */
  memorySearched?: boolean;
  /**
   * S0-09: set by the orchestration engine (memory-scope-policy.ts) when this
   * request may read automatic memory. Anything other than `true`
   * (including a context built outside the engine) disables strategy-level
   * memory reads.
   */
  memoryAllowed?: boolean;
  /** End-user memory subject the engine cleared for this request (with memoryAllowed). */
  memorySubjectId?: string;
  /** LAT-1: when true, run the judge + learning tail synchronously (no deferral). */
  syncJudge?: boolean;

  /**
   * Speculative selection (2026-07-14): when the engine ran model selection
   * CONCURRENTLY with the triage LLM call (see
   * `resolveSpeculativeSingleSelection` in orchestration-engine.ts) and the
   * result is still valid once triage resolves, this carries the already-
   * resolved model+adapter so `SingleModelStrategy.selectBestModel()` can
   * reuse it instead of re-running `DynamicModelSelector.selectModels()`.
   * Absent when speculation wasn't attempted, was discarded (triage picked
   * a different model/strategy), or failed.
   */
  precomputedModelSelection?: {
    model: Model;
    adapter: import('../providers/base/provider-adapter.js').ProviderAdapter;
  };

  /**
   * Milliseconds spent inside `DynamicModelSelector.selectModels()` for this
   * request, accumulated across calls (sequential/collaborative strategies
   * select more than once). Stamped by the selector, which is the only place
   * that knows the duration; read once by the engine when it records
   * `ci_model_selection_duration_ms`.
   */
  selectionDurationMs?: number;

  /**
   * Session/conversation affinity (2026-09): the resolved cache
   * identity for this request, computed once in `buildContext()` from the
   * ORIGINAL (pre-compaction) messages so the write hooks
   * (`chat-routes.ts`'s streaming fast path,
   * `strategy.recordExecution()`'s sibling calls in
   * `orchestration-engine.ts`) can record the model that actually served
   * this turn without re-deriving (and risking drift from) the read-side
   * key. See `services/session-affinity-service.ts`.
   */
  sessionAffinityKey?: {
    identifier: string;
    sessionKey: string;
  };

  /**
   * ADR-026: the REAL result of running a detected code snippet in the
   * isolated Docker sandbox for THIS request, when
   * `CODE_EXECUTION_SANDBOX_ENABLED=true` and
   * `code-execution-orchestration.ts`'s pre-step actually executed it.
   * Absent whenever the flag is off (the default), no genuine execution
   * intent/extractable snippet was found, or the pre-step was never invoked
   * at this call site — `execution-system-prompt.ts` treats absence as
   * "fall back to the honesty directive", never as an error.
   */
  codeExecutionResult?: import('../core/sandbox/code-execution.js').CodeExecutionResult;

  /**
   * Best-of-N verification (#2, the thesis lever): objective checker for verifiable
   * tasks. Returns true iff a candidate's extracted final answer satisfies the task's
   * checkable property (plug it back into the constraints — no intended-answer peeking).
   * When set, collective strategies let the checker override judge-scored selection:
   * a verified voter beats an unverified synthesis (see
   * core/orchestration/verification/verified-selection.ts). Leave unset for open-ended
   * tasks — without a checker the collective has no objective edge and triage prefers
   * a strong single.
   */
  answerVerifier?: (answer: string) => boolean;
  /** Tie-break among checker-passing candidates ('majority' default; 'min'/'max' for
   *  extremal tasks like "smallest N such that…"). Ignored without `answerVerifier`. */
  answerVerifierAmong?: 'majority' | 'min' | 'max';
  /** What the checker inspects: 'final' (default) or 'full' (entire reply — for CODE /
   *  structured artefacts). Ignored without `answerVerifier`. */
  answerVerifierScope?: 'final' | 'full';
  /** Completion signals for a 'full'-scope check: at least ONE must appear in a
   *  candidate before the checker gets a say (resolved from
   *  `ailin_constraints.answer_check_completion_any_of`). Guards best-of-N
   *  selection against a token-cap-clipped artifact that still contains the
   *  structural needles. Ignored without `answerVerifier` / for 'final' scope. */
  answerVerifierCompletionAnyOf?: readonly string[];
  /**
   * Execution tests for a code task (`ailin_constraints.answer_check` of kind
   * `execution_tests`, validated by `resolveExecutionCheck`). Consumed by the
   * `verified-code` strategy, which runs candidates against them in an
   * isolated sandbox. Absent: that strategy generates and cross-validates
   * tests itself.
   */
  executionCheck?: import('../core/orchestration/verification/execution-check').ExecutionTestsSpec;

  /**
   * Whether the resolved top-level strategy is a collective (multi-model) strategy.
   * Single source of truth derived from `BaseStrategy.getMetadata().minModels > 1`
   * at orchestration-engine resolution time. Consumed by the execution-system-prompt
   * builder to decide whether to emit collective-intelligence framing, replacing a
   * previously hardcoded Set that missed several real collective strategies.
   */
  isCollectiveStrategy?: boolean;

  /**
   * Hardening Bloco F: degradation trace set by orchestration engine when
   * a strategy was degraded via pre-dispatch or runtime fallback. Read by
   * the engine's post-execution metadata assembly to emit degradation_path
   * and related fields into the response metadata.
   */
  degradation?: {
    originalStrategy: string;
    executedStrategy: string;
    degradationPath: string[];
    degradationReason: string;
    degradationDepth: number;
    isDegraded: boolean;
  };

  /**
   * Whole-request cancellation signal (2026-08). Set once by
   * OrchestrationEngine.executeStream() at the request's overall deadline;
   * undefined on the non-streaming execute() path. Read by
   * boundModelExecution()/executeModelWithRetry()'s fallback loop to abandon
   * in-flight or not-yet-started model calls once the whole request has
   * blown its budget, independent of any single call's own timeout.
   */
  signal?: AbortSignal;
}

/**
 * Engine-internal bookkeeping carried on `OrchestrationResult.metadata`.
 *
 * Double-underscore prefix = internal contract: these keys are written/read
 * only by the orchestration engine (scoring policy plumbing, LAT-1 deferral,
 * cost-fold guards) and persisted for offline analysis. They are NEVER copied
 * into the client-facing `ailin_metadata`, which chat-request-processor
 * builds from an explicit field allowlist. Typing them here lets the engine
 * access them without `as Record<string, unknown>` casts.
 */
export interface OrchestrationInternalMetadata {
  /** C3 P0.4: scoring policy that produced the quality score. */
  __scoringPolicy?: string;
  /** C3 P0.4: the mandatory LLM-Judge call failed (score is heuristic fallback). */
  __judgeFailed?: boolean;
  /** C3 P0.4: score passed the judge-validity gate and may feed learning. */
  __validForLearning?: boolean;
  /** LAT-1: response shipped with a heuristic-preliminary score; the judge ran post-response. */
  __judgeDeferred?: boolean;
  /** LAT-1: triage cost was already folded into totalCost synchronously (do not double-count). */
  __triageCostFolded?: boolean;
  /** F3 (2026-10-19) media_plan single-voter tool: tool names the ENGINE offered
   *  server-side. Stamped on the PREPARED REQUEST (`ChatRequest.__serverOfferedToolNames`,
   *  where the real type lives) — never written to `result.metadata`. Declared here
   *  so the internal-metadata contract scan (types/__tests__/internal-metadata-contract.test.ts)
   *  sees the engine's literal; the boundary strip for it is a no-op guard. */
  __serverOfferedToolNames?: string[];
  /** D-01 (2026-10-23): gated collective families allowed for this request,
   *  precomputed in buildContext (env flag OR per-org canary per family) and
   *  consumed sync by selectStrategyCore. Lives on OrchestrationContext, not
   *  result.metadata — declared here so the internal-metadata contract scan
   *  (types/__tests__/internal-metadata-contract.test.ts) sees the engine's
   *  literal; the boundary strip for it is a no-op guard. */
  __gatedCollectiveFamiliesAllowed?: ReadonlySet<string>;
}

export interface OrchestrationResult {
  strategyUsed: ExecutionStrategyName;
  modelsUsed: ModelExecution[];
  finalResponse: ChatResponse;
  totalCost: number;
  totalDuration: number;
  qualityScore?: number;
  metadata: Record<string, unknown> & OrchestrationInternalMetadata;
  triage?: TriageDecision;
  /** Media artifacts (image/video/audio) produced by multi-stage generation
   *  stages. Undefined for single-stage/purely textual executions. */
  artifacts?: AilinArtifact[];
  /**
   * Flattened `ModelExecution.artifacts` (tool-call-produced media/document
   * artifacts) across every execution the strategy accumulated — see
   * `mergeArtifacts()` (base-strategy.ts). Populated by collective and
   * multi-phase strategies alongside their existing `safeResponseContent()`
   * synthesis call. Always present (possibly `[]`) on strategies that set
   * it — the wire-facing projection (`AilinMetadata.tool_artifacts`) is what
   * omits an empty array. Deliberately separate from `artifacts` above
   * (different shape, different pipeline — see that field's doc comment and
   * `AilinMetadata.tool_artifacts`, which this is projected onto for the
   * client).
   */
  toolArtifacts?: ArtifactRef[];
}

export interface ModelExecution {
  modelId: string;
  modelName: string;
  /**
   * The `model` field the provider returned in its own response, verbatim: what
   * the provider says answered, as opposed to `modelId`, which is the catalog id
   * the gateway asked for. Absent when the response carried none (synthetic and
   * skipped executions).
   */
  servedModelId?: string;
  /**
   * Provider that ACTUALLY served this execution (`model.provider`, falling back
   * to the resolved adapter's name).
   *
   * Added 2026-09: this record is what reaches response-metadata assembly, and
   * it carried no provider at all. When a circuit breaker opened for a whole
   * provider, traffic was silently served by a different one and the response
   * reported `degraded: false` with nothing anywhere saying the substitution had
   * happened — the facts existed in `ModelOperability.resolvedProvider`, in
   * `CandidateAttempt[]`, and in a `model.retry_provider` span attribute, but
   * none of them reached the caller.
   */
  provider?: string;
  role: ModelRole;
  /**
   * The score the strategy itself gave this execution as a voter (e.g. the consensus evaluator's
   * score), before any selection. Exposed as `subcalls[].voter_score` so the collective's own
   * judgement of each voter can be compared with an objective grade (R1-21). Absent when the
   * strategy scores no voter.
   */
  voterScore?: number;
  request: ChatRequest;
  response: ChatResponse;
  cost: number;
  /** Raw provider-reported cost BEFORE normalization (TIER 1, 2026-06-11).
   *  `cost` may be a token×pricing estimate when the executing hub reports $0
   *  despite consuming tokens; `rawCost` preserves what the adapter returned so
   *  the estimate is auditable. Absent when no normalization happened. */
  rawCost?: number;
  /** Provenance of the `cost` value when it was normalized
   *  (e.g. 'provider_reported', 'estimated_from_pricing_table',
   *  'imputed_from_model_family', 'genuinely_free', 'missing'). */
  costSource?: string;
  /**
   * True when this execution's model had catalog pricing provenance
   * 'unknown' (CFM_EFFECTIVE_COST): its cost basis is the conservative
   * effective-cost estimate stamped on the selection pool
   * (effective-cost-enrichment), not a provider price. Set by
   * BaseStrategy.createModelExecution (the executeModel* funnel) and carried
   * by the two non-funnel builders with non-zero catalog costs
   * (cascadeAttemptToModelExecution in cost-cascade, the consensus
   * synthesizer literal via synthesizerPricingUncertain); OR-ed over
   * `modelsUsed` (via outcomePricingUncertain) into the persisted
   * execution_outcomes row's observed_metrics.pricingUncertain so cost
   * reconciliation can separate estimated-cost runs from provider-priced
   * ones. Absent for 'priced'/'genuinely_free' models.
   */
  pricingUncertain?: true;
  durationMs: number;
  success: boolean;
  error?: string;
  /** Explicit reasoning/chain-of-thought extracted from the model's response.
   *  Populated when enable_reasoning=true. Contains content from <reasoning> or <think> tags. */
  reasoning?: string;
  /** Token count of the reasoning portion (for cost/performance tracking). */
  reasoningTokens?: number;
  /** ID of the prompt variant selected by the prompt variant bandit (if active). */
  promptVariantId?: string;
  /** Prompt catalog key (e.g. 'consensusVoter') for the variant bandit feedback loop.
   *  Required alongside promptVariantId for the bandit to know which arm to reward. */
  promptKey?: string;
  /** SHA-256 hash (truncated 16 hex chars) of the prompt slot values used. */
  promptSlotHash?: string;
  /**
   * Media/document artifacts surfaced by this execution's tool calls (e.g. an
   * image or video generation tool invoked mid-conversation). Structurally
   * identical to `ToolResult.artifact` (advanced-tool-execution-service.ts) so
   * a tool result's artifact can be pushed in directly, plus bookkeeping to
   * recover provenance once `mergeArtifacts()` (base-strategy.ts) flattens
   * artifacts from many executions into one array.
   *
   * Optional and unpopulated today — plumbing only. Nothing constructs this
   * yet (a future change wires real generation tools into it); nothing reads
   * it yet beyond `mergeArtifacts()`, which no strategy calls yet either.
   */
  artifacts?: ArtifactRef[];
}

/**
 * Reference to a single media/document artifact carried on a `ModelExecution`.
 * Same shape as `ToolResult.artifact` (advanced-tool-execution-service.ts) —
 * a `ToolResult.artifact` value is assignable here without a cast — plus
 * provenance fields that only matter once artifacts from several executions
 * are merged into one flat list (see `mergeArtifacts()` in base-strategy.ts).
 */
export interface ArtifactRef {
  type: 'image' | 'video' | 'audio' | 'document' | 'file';
  url: string;
  mimeType?: string;
  meta?: Record<string, unknown>;
  /** `tool_call_id` of the `ToolResult` this artifact was extracted from — a
   *  single execution's response can contain multiple tool calls. */
  sourceToolCallId?: string;
  /** Role of the `ModelExecution` that produced this artifact. Redundant while
   *  still nested under that execution's own `.artifacts`, but load-bearing
   *  once `mergeArtifacts()` flattens across executions and that context is
   *  otherwise lost. */
  role?: ModelRole;
}

/** Observer event emitted during collective strategy execution. */
export interface ObserverEvent {
  type:
    | 'phase_start'
    | 'model_response'
    | 'round_complete'
    | 'reasoning_extracted'
    | 'synthesis_start'
    | 'synthesis_complete'
    | 'quality_assessment'
    /** ci#752 — one participant of a fan-out failed (HTTP 4xx/5xx, timeout,
     *  empty response). Emitted per failed execution so the observer/narration
     *  can tell the whole story instead of only counting survivors. */
    | 'model_failed'
    /** 0007a — one participant of a fan-out completed successfully on its
     *  primary attempt (branch-gated,
     *  CI_COLLECTIVE_BRANCH_EVENTS_ENABLED). Emitted exactly once per
     *  terminal success — never per retry — so the observer stream shows
     *  each fan-out arm resolving, not just failing. */
    | 'model_succeeded'
    /** SOTA wave 1 — the shadow ensemble coordinator returned a NON-success
     *  snapshot (timeout/error). Successes stay silent (metadata-only) to
     *  avoid narrating routine shadow activity; failures are exactly the
     *  moment divergence analysis loses a data point, so they surface. */
    | 'shadow_result'
    /** 0007a wave 2 — the fan-out roster at dispatch: every participant of
     *  this round's wave, before any of them responds. `models` carries the
     *  participant model ids (wire projection gates identity behind
     *  AILIN_HIDE_MODELS like every other observer field). */
    | 'branch_roster';
  timestamp: number;
  strategy: string;
  round?: number;
  totalRounds?: number;
  models?: string[];
  modelId?: string;
  modelName?: string;
  summary?: string;
  reasoning?: string;
  metadata?: Record<string, unknown>;
  /** 0007a — 0-based position of this execution within its round's fan-out
   *  (centralized branch emission, CI_COLLECTIVE_BRANCH_EVENTS_ENABLED). */
  participantIndex?: number;
  /** ci#752 — `model_failed` only: provider that served the failed model. */
  provider?: string;
  /** ci#752 — `model_failed` only: role the failed execution played (e.g. 'voter').
   *  0007a — also set on per-participant `model_response` branch events. */
  role?: string;
  /** ci#752 — `model_failed` only: short machine-readable error code
   *  ('http_401', 'timeout', 'empty_response', 'execution_error'). */
  errorCode?: string;
  /** ci#752 — `model_failed` only: 1-based attempt number, when known. */
  attempt?: number;
  /** 0007a — structural parent refs for this execution's signal, only set
   *  on branch events when the strategy supplied them
   *  (CI_COLLECTIVE_BRANCH_EVENTS_ENABLED). Structural twin of
   *  coordination-types' SignalParentRef to keep this leaf file
   *  import-free. */
  parents?: Array<{ round: number; agentId: string }>;
}

/** Observer narration generated by the local reasoning model. */
export interface ObserverNarration {
  event: ObserverEvent;
  narration: string;
  reasoning?: string;
  durationMs: number;
  /**
   * Token-level streaming (2026-09 follow-up to PR #473). Present and `true`
   * only on an IN-FLIGHT fragment emitted while the underlying Ollama/cloud
   * call is still generating — `narration` on a partial entry carries ONLY
   * the incremental text just produced, not the accumulated text, so a
   * consumer reconstructs the running text by concatenating every partial
   * sharing the same `narrationId` in arrival order. Absent (or falsy) on
   * the single FINAL narration for an event, which — unchanged from before
   * this feature existed — always carries the complete assembled text.
   * `ObserverService.getNarrations()` (and therefore
   * `result.metadata.observer_narrations`) never contains a partial entry;
   * only the live `drainReadyNarrations()` queue does, transiently.
   */
  partial?: boolean;
  /**
   * Correlates a run of partial fragments — and the final narration that
   * closes them — to the same underlying narration call, so a
   * streaming-aware consumer can group fragments across a narration whose
   * generation may interleave with OTHER concurrent narrations in the same
   * queue. Present whenever `partial` is present; also stamped on the final
   * narration for the same event.
   */
  narrationId?: string;
}

/**
 * Media-routing constraints, GROUPED BY MODALITY (see
 * `MediaRoutingConstraintsSchema` in media-triage-schema.ts for why this is
 * not a flat union). Structural mirror of the zod shape — declared here so
 * `OrchestrationContext` can carry the decision without importing from the
 * strategies layer.
 */
export interface MediaRoutingConstraints {
  media?: {
    durationSec?: { minSec?: number; maxSec?: number };
    resolution?: { width?: number; height?: number; tolerancePct?: number };
    requireAudioTrack?: boolean;
  };
  audio?: {
    durationSec?: { minSec?: number; maxSec?: number };
    format?: 'mp3' | 'wav' | 'opus' | 'aac';
    voice?: string;
  };
  file?: {
    format: string;
    codeLanguage?: string;
    maxPages?: number;
    filenameBase?: string;
  };
}

/**
 * F2 (2026-10-19): the disambiguating media-routing classification. When
 * the heuristic media-planner gate lands on `ambiguous`, an LLM classifier
 * names ALL media capabilities it sees, recommends a flow, and (optionally)
 * produces a self-contained `enrichedPrompt` that
 * `MediaPlannerStrategy` uses as its `originalRequest` instead of the raw
 * last user message. `source: 'heuristic'` marks a fallback result (LLM
 * unavailable/failed) so downstream consumers can tell provenance.
 */
export interface MediaRoutingDecision {
  capabilities: string[];
  recommendedFlow: 'direct' | 'planner' | 'media-consensus' | 'collective';
  enrichedPrompt?: string;
  constraints?: MediaRoutingConstraints;
  confidence: number;
  source: 'llm' | 'heuristic';
}

export interface TriageDecision {
  intent: TaskType | 'support' | 'data-request' | 'other';
  complexity: 'low' | 'medium' | 'high';
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  recommendedStrategy?: ExecutionStrategyName;
  recommendedModels?: string[];
  requiresTools?: boolean;
  /**
   * Fast-path signal: `direct_response` for trivial social messages (greetings,
   * thanks) with no real task — the engine skips multi-stage plan construction
   * and answers directly with a single model. `planned_execution` (default)
   * otherwise. A client-explicit `request.tools` or `quality_target>=0.9`
   * always overrides this to `planned_execution`, regardless of what the
   * triage LLM set here.
   */
  route?: 'direct_response' | 'planned_execution';
  confidence?: number;
  /**
   * LY-TR-01 (decision honesty): typed provenance for the value in
   * `confidence` — self-reported LLM confidence, heuristic rule, vote share,
   * or calibrated score have measurably different calibration error (Laya
   * audit: ECE 0.0678 vs 0.0274) and must not be mixed. Additive field;
   * absence means the decision predates it — fall back to treating
   * `confidence` as untyped/uncalibrated.
   */
  confidenceScore?: import('../core/orchestration/confidence-schema.js').ConfidenceScore;
  reason?: string;
  estimatedTokens?: number;

  /**
   * Billable cost (USD) of the triage LLM call(s) that produced this decision.
   * Cost-accounting integrity (TIER 0): triage runs a real paid LLM call before
   * the strategy; its cost must be folded into the request totalCost. 0 for
   * heuristic (non-LLM) triage. Undefined when not computed.
   */
  costUsd?: number;

  /** Semantic execution plan generated by triage LLM — all parameters dynamic */
  executionPlan?: TriageExecutionPlan;

  /**
   * 'heuristic' when this decision came from the non-LLM heuristic fallback
   * (triage-service.ts's runHeuristics) rather than a real triage LLM call —
   * e.g. LLM timeout/429, unparseable output, or no triage-capable model
   * resolved. 'llm' for a normal LLM-produced decision. Additive field;
   * absence means the decision predates this field, not that it's LLM.
   */
  source?: 'llm' | 'heuristic';
}

/**
 * Full execution plan produced by triage. Every field is semantically inferred
 * from the conversation content and available model capabilities — no hardcoded defaults.
 */
export interface TriageExecutionPlan {
  /** Estimated output tokens needed — derived from task complexity, not a fixed cap */
  maxTokens: number;
  /** 0-1 quality target — derived from risk profile and task criticality */
  qualityTarget: number;
  /** Whether speed is prioritized — derived from urgency signals in the conversation */
  preferSpeed: boolean;
  /** Required capabilities from the full 60-capability catalog */
  requiredCapabilities: string[];
  /** Estimated input context tokens the models need to process */
  estimatedInputTokens: number;

  /** Top-level orchestration strategy */
  strategy: ExecutionStrategyName;
  /** Number of models to involve (3-9) */
  modelCount: number;
  /** Whether the response may exceed a single model's output window, requiring continuation loops */
  requiresContinuation: boolean;
  /** Maximum deliberation rounds (review/refinement cycles). 0=single-pass, 1-5=iterative. Determined by triage based on complexity and quality requirements */
  maxDeliberationRounds?: number;
  /** Whether to enable explicit chain-of-thought reasoning in collective strategies.
   *  Triage recommends this for high-complexity reasoning/analysis tasks. */
  enableReasoning?: boolean;

  /**
   * Tool names (verbatim from the server's tool catalog, see
   * `ToolRegistryImpl.describeStrategyToolsForPrompt()`) the triage LLM
   * recommends enabling for this task. Only applied by the engine when the
   * client did not already supply its own `request.tools` — client-supplied
   * tools always win.
   */
  recommendedTools?: string[];

  /** Multi-stage execution plan with per-stage sub-strategies, roles, and SOTA system prompts */
  stages: TriageStage[];

  /**
   * Set when this plan is a COMPOSITE multi-artifact media request (2026-09-07)
   * — a single user request that independently needs 2+
   * DISTINCT media modalities (e.g. both an image AND a video), one
   * dedicated stage per modality in `stages` (see
   * `detectMediaGenerationModalities` in orchestration-engine.ts for the
   * detection logic and its documented granularity decision). When present
   * with length >= 2, `OrchestrationEngine.execute()` routes the whole plan
   * through `executeCompositeMediaPlan()` (parallel fan-out + a real
   * whole-pipeline deadline + per-artifact partial-failure accounting)
   * instead of the sequential `executeMultiStagePlan()` loop.
   *
   * PR4 scope: only the HEURISTIC-fallback path (`TriagingService.
   * runHeuristics()`) sets this today — it's the one path where
   * `capability-inference.ts`'s independently-matched regex tags
   * (image_generation/video_generation/audio_generation/file formats) are
   * directly available as a Set that can genuinely hold 2+ of them. The
   * LLM-driven triage path does not emit this field in PR4 (teaching the
   * triage LLM prompt/schema to plan genuine multi-artifact composites is a
   * separate, larger concern deliberately left out of this PR's scope).
   * Undefined for every ordinary (non-composite) plan.
   */
  compositeMediaModalities?: Array<'image' | 'video' | 'audio' | 'file'>;
}

/**
 * A single execution stage within a multi-stage plan.
 * Each stage can use a different strategy, different models, and different roles.
 */
export interface TriageStage {
  /** Semantic name for this stage (e.g., "security_audit", "code_generation", "validation") */
  name: string;
  /** Sub-strategy for this stage — can differ from the top-level strategy */
  strategy: ExecutionStrategyName;
  /** Model assignments with roles for this stage */
  modelRoles: TriageModelRole[];
  /** Capabilities required for models in this stage */
  requiredCapabilities: string[];
  /** Estimated output tokens for this stage */
  maxTokens: number;
  /**
   * Short, task-specific context that augments the canonical strategy prompt from the
   * SOTA catalog. NOT a full system prompt — must not restate identity, role or framing
   * that the strategy's catalog prompt already covers. Max ~400 chars. Prepended as an
   * auxiliary system message so the strategy's own role prompts still fire unchanged.
   *
   * Supersedes the legacy `systemPrompt` field which encouraged the triage LLM to
   * fabricate complete prompts that competed with the catalog and were partially or
   * fully discarded at runtime.
   */
  taskContext?: string;
  /**
   * Typed prompt slots for task-specific augmentation (preferred over blob taskContext).
   * Filled by the triage LLM with structured, bounded, Zod-validated values.
   * See `prompt-slots.ts` for the slot definitions and rendering.
   */
  promptSlots?: import('@/core/orchestration/prompts/prompt-slots').PromptSlotValues;
  /**
   * Free-form augmentation for novel tasks where structured slots can't capture
   * the needed guidance (<=1200 chars, deny-pattern validated). Only emitted when
   * triage confidence is low (<0.6). See `triage-schema.ts` for validation rules.
   */
  augmentation?: string;
  /**
   * Literal, self-contained prompt for media-generation stages (present only
   * when `requiredCapabilities` includes image_generation/video_generation/
   * audio_generation/text_to_speech). Must not depend on conversational
   * context ("the image above") — describes the content to generate in full.
   */
  generationPrompt?: string;
  /**
   * Structured video-generation attributes (2026-09-06).
   * Present only when the triage LLM extracted them for a stage whose
   * `requiredCapabilities` includes `video_generation` — absence means
   * either a non-video stage or that the LLM found nothing explicit to
   * extract, NOT that the user asked for a default.
   */
  /** Requested clip length in seconds. */
  duration?: number;
  /** Requested resolution as free text (e.g. "4K", "1080p", "1920x1080"). */
  resolution?: string;
  /** Requested aspect ratio as free text (e.g. "16:9", "9:16", "1:1"). */
  aspectRatio?: string;
  /** Whether the user asked for audio/soundtrack alongside the video. */
  audioRequested?: boolean;
}

/**
 * A model role assignment within a stage.
 * Roles are differentiated by the catalog prompts (debate moderator, war-room specialist,
 * etc.), not by per-role system prompts fabricated by triage. Per-role prompt fabrication
 * was removed as part of R1 because the runtime only ever consumed the first role's prompt.
 */
export interface TriageModelRole {
  /** Role for this model — can be a known role or an ad-hoc contextual role */
  role: ModelRole | string;
  /** How many models fill this role */
  count: number;
  /** Preferred capabilities for models in this role */
  preferredCapabilities: string[];
  /** Minimum quality target for models in this role */
  qualityTarget: number;
}

export type ModelRole =
  | 'primary'
  | 'secondary'
  | 'validator'
  | 'reviewer'
  | 'arbitrator'
  | 'pre-analyzer'
  | 'decomposer'
  | 'coordinator'
  | 'voter'
  | 'quality-checker'
  // Ad-hoc roles generated by triage LLM (e.g., "security_auditor", "ux_expert")
  // eslint-disable-next-line @typescript-eslint/ban-types
  | (string & {});

// ============================================
// API Response Types
// ============================================

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: ApiError;
  metadata?: Record<string, unknown>;
}

export interface ApiError {
  code: string;
  message: string;
  details?: unknown;
  statusCode: number;
}

// ============================================
// Usage & Analytics Types
// ============================================

export interface UsageStats {
  period: 'day' | 'month' | 'year';
  periodStart: Date;
  periodEnd: Date;
  requestCount: number;
  tokenCount: number;
  costUsd: number;
  avgDurationMs: number;
  errorRate: number;
  cacheHitRate: number;
  topModels: ModelUsage[];
  topStrategies: StrategyUsage[];
}

export interface ModelUsage {
  modelName: string;
  requestCount: number;
  tokenCount: number;
  costUsd: number;
}

export interface StrategyUsage {
  strategyName: string;
  executionCount: number;
  avgCost: number;
  avgQuality: number;
  successRate: number;
}

// ============================================
// Configuration Types
// ============================================

export interface AppConfig {
  env: 'development' | 'production' | 'test';
  app: ApplicationMetadata;
  server: ServerConfig;
  api: ApiConfig;
  database: DatabaseConfig;
  redis: RedisConfig;
  /**
   * Money-path Redis (BullMQ queues + the idempotency store) — see
   * `getQueueRedisClient()`/`createRedisClient()` in cache/redis-client.ts.
   * Every field falls back to the matching `redis.*` value when unset, so an
   * unconfigured deployment keeps today's single-instance behavior; setting
   * `REDIS_QUEUE_*` env vars points this at a physically separate Redis so
   * cache/rate-limit churn on the general instance can't OOM or evict
   * in-flight jobs and idempotency records (docs/audit/16, Phase 5).
   */
  redisQueue: RedisConfig;
  queue: QueueConfig;
  providers: ProviderConfig[];
  orchestration: OrchestrationConfig;
  cache: CacheConfig;
  autoLearning: AutoLearningConfig;
  security: SecurityConfig;
  auth: AuthConfig;
  observability: ObservabilityConfig;
  secrets: SecretsConfig;
  payments: PaymentsConfig;
  billing: CostAttributionConfig;
  moderation: ModerationConfig;
  toolExecutionReceipts: ToolExecutionReceiptsConfig;
  resilience: ResilienceConfig;
  featureFlags: FeatureFlagsConfig;
  notifications: NotificationsConfig;
  mediaPlanner: MediaPlannerConfig;
}

/**
 * `MediaPlannerStrategy` configuration. The whole
 * pathway is gated behind `enabled` (default false, `MEDIA_PLANNER_ENABLED`)
 * — see `core/orchestration/strategies/media-planner-gate.ts`'s
 * `resolveMediaPlanRouting`, the single choke point that reads this flag.
 * `maxTurns` and `costCeilingMultiplier` are PROVISIONAL defaults per the
 * architecture's §8 — each is a real product/cost decision still pending,
 * exposed here purely so it can be tuned without a code change.
 *
 * `judgeEnabled` (Section A of the completion spec, 2026-09-23) is the
 * field that will gate real MediaJudgeEvaluator critics getting wired into
 * MediaConsensusStrategy at its production call sites — defaults false,
 * since the config surface exists ahead of that wiring.
 */
export interface MediaPlannerConfig {
  enabled: boolean;
  maxTurns: number;
  costCeilingMultiplier: number;
  judgeEnabled: boolean;
  judgeMaxCostUsd: number;
  judgeTimeoutMs: number;
  judgeRubricVersion: string;
  documentJudgeRubricVersion: string;
  /** F1 (2026-10-19): universal planner — audio/music/file generate actions. */
  universalGeneration: boolean;
  /** F2 (2026-10-19): LLM media-routing classifier for ambiguous gate results. */
  llmRouting: boolean;
  /** F3 (2026-10-19): server-side `media_plan` tool offer to individual models. */
  individualTool: boolean;
  /**
   * F4 (2026-10-20): analytics-only usage metering for the REST
   * `POST /v1/capabilities/media-plan/execute` route (zero metering today).
   * Analytics-only, never `full` — see `MEDIA_PLAN_METERING` in
   * `config/index.ts` and the F4 section of the routing plan.
   */
  metering: boolean;
}

/**
 * F4 (2026-10-20) — cost attribution. Design + rationale live in the header
 * of `routes/chat/catalog-cost-estimate.ts` (RETAINED BUT UNWIRED spec):
 * streaming chat routes record `totalCostOverride: 0` / `costUsd: 0` today;
 * when `streamCostAttribution` is on, both zeros are replaced by
 * `estimateStreamCostUsd` IN THE SAME PR so quota (`usage_quotas.costUsd`)
 * and governance budget (`org-governance-service`) stay synchronized.
 */
export interface CostAttributionConfig {
  streamCostAttribution: boolean;
}

/**
 * DF-T2/OS-T4 (2026-10-23) — ToolExecutionReceipt v1 gating. `enabled`
 * defaults to false (`TOOL_EXECUTION_RECEIPTS`); the HMAC secret comes
 * exclusively from `TOOL_RECEIPT_SECRET` (read lazily per emission, never
 * stored in config, never logged). Emission is fail-closed: enabled without
 * the secret suppresses receipts entirely (suppression counter/metric) — an
 * unsigned receipt is never published as if it were proof. See
 * `core/execution/tool-execution-receipt.ts` and ADR-DF-OS-tool-receipts.
 */
export interface ToolExecutionReceiptsConfig {
  enabled: boolean;
}

/**
 * ADR-029 (2026-10-27) — inline moderation config. `streamOutputVeto` gates
 * the windowed output moderation of streamed responses, single-model and
 * collective (`CHAT_STREAM_OUTPUT_MODERATION`, default true; `false` is the
 * rollback). See `services/stream-output-veto.ts` and
 * `api/docs/adr/ADR-029-streaming-output-moderation.md`.
 */
export interface ModerationConfig {
  streamOutputVeto: boolean;
}

export interface ApiConfig {
  baseUrl: string;
}

export interface NotificationsConfig {
  apiKeys: ApiKeyNotificationsConfig;
}

export interface ApiKeyNotificationsConfig {
  emailEnabled: boolean;
  includePlainKeyInEmail: boolean;
  webhookEnabled: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  includePlainKeyInWebhook: boolean;
  webhookTimeoutMs: number;
}

export interface ApplicationMetadata {
  version: string;
  cliMinVersion: string;
  cliLatestVersion: string;
  commitSha?: string;
  buildTimestamp?: string;
}

export interface ServerConfig {
  port: number;
  host: string;
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
}

export interface DatabaseConfig {
  url: string;
  poolMin: number;
  poolMax: number;
  connectionTimeout: number;
  idleTimeout: number;
}

export interface RedisSentinelNode {
  host: string;
  port: number;
}

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
  db: number;
  /**
   * True horizontal Cluster/sharding mode. NOT currently safe to enable: the
   * `redis-global` cache layer (see cache-service.ts) relies on `db: 1` for
   * namespacing, and Redis Cluster only supports db 0; BullMQ's own key
   * scheme (queue-keys.js) has no hash-tag prefixing, so its multi-key Lua
   * scripts would hit CROSSSLOT errors once a queue's keys land on different
   * shards. Kept as recognized config (redis-client.ts fails fast rather than
   * silently ignoring it) pending that redesign — see docs/audit/16, Phase 5.
   */
  clusterEnabled: boolean;
  clusterNodes?: string[];
  /** Sentinel-monitored HA (automatic primary failover, no sharding) — safe for every current consumer. */
  sentinelEnabled: boolean;
  sentinels?: RedisSentinelNode[];
  sentinelName?: string;
}

export interface QueueConfig {
  enabled: boolean;
  queueName: string;
  workerCount: number;
  workerConcurrency: number;
  maxAttempts: number;
  backoffInitialDelayMs: number;
  backoffStrategy: 'exponential' | 'fixed';
  resultTtlSeconds: number;
  statusTtlSeconds: number;
  maxQueueTimeSeconds: number;
  pollIntervalMs: number;
  runWorkersInApiProcess: boolean;
  workerMetricsPort: number;
  forceQueue: boolean;
  priority: {
    enterprise: number;
    pro: number;
    starter: number;
    free: number;
    jitter: number;
  };
  scale: QueueAutoScaleConfig;
}

export interface QueueAutoScaleConfig {
  enabled: boolean;
  minWorkers: number;
  maxWorkers: number;
  scaleStep: number;
  scaleUpUtilizationPercent: number;
  scaleDownUtilizationPercent: number;
  scaleUpQueueSize: number;
  scaleDownQueueSize: number;
  monitorIntervalMs: number;
  cooldownMs: number;
}

export interface ProviderConfig {
  name: string;
  apiKey: string;
  baseUrl?: string;
  organization?: string;
  enabled: boolean;
  /**
   * Scale-to-100k Phase 2: optional pool of additional API keys for this
   * provider, rotated round-robin alongside `apiKey` so a single upstream
   * account's rate limit isn't a hard ceiling on the provider's throughput.
   * Populated from `<PROVIDER>_API_KEY_POOL` (JSON string array) in
   * config/index.ts. Adapter support is opt-in per adapter (see
   * ProviderAdapter.getRequestApiKey / getRequestClient) — most adapters
   * still use only `apiKey` until they adopt it.
   */
  apiKeyPool?: string[];
}

/**
 * Triage strategy for model selection
 * Determines how triage models are selected based on different optimization goals
 */
export type TriageStrategy =
  | 'speed' // Prioritize fastest models (lowest latency)
  | 'cost' // Prioritize lowest cost models
  | 'quality' // Prioritize highest quality models
  | 'balanced' // Balance speed, cost, and quality
  | 'adaptive'; // Adapt based on request complexity and context

export interface OrchestrationConfig {
  maxModels: number;
  defaultStrategy: ExecutionStrategyName;
  enableParallel: boolean;
  enableCompetitive: boolean;
  enableArbitration: boolean;
  enableTriaging?: boolean;
  triageModel?: string;
  triageStrategy?: TriageStrategy; // Strategy for selecting triage models dynamically
  triageCollective?: number; // Number of models for collective triage (1-3, default: 1)
  triageTemperature?: number;
  triageMaxTokens?: number;
  /** DI-TR-01 (CFM v3): CFM_REPLAY_DETERMINISM — see config/index.ts. Default false. */
  replayDeterminism?: boolean;
}

export interface CacheConfig {
  enabled: boolean;
  ttlDefault: number;
  ttlModels: number;
  ttlResponses: number;
  ttlEmbeddings: number;
  maxSizeMb: number;
  maxInMemoryEntries: number;
  invalidateChannel: string;
  circuitBreaker: CacheCircuitBreakerConfig;
}

export interface CacheCircuitBreakerConfig {
  failureThreshold: number;
  resetTimeoutMs: number;
  disableCacheOnOpen?: boolean;
}

export interface AutoLearningConfig {
  enabled: boolean;
  bucketSizeHours: number;
  retentionDays: number;
}

export interface SecurityConfig {
  jwtSecret: string;
  jwtExpiresIn: string;
  jwtRefreshExpiresIn: string;
  jwtIssuer: string;
  jwtAudience: string;
  jwtAlgorithms: string[];
  jwtClockToleranceSeconds: number;
  federation: {
    enabled: boolean;
    sharedSecret?: string;
    jwksUri?: string;
    jwksCacheTtlSeconds: number;
    allowSharedSecretFallback: boolean;
    symmetricDisabled: boolean;
    sharedSecretLegacyProvisioning: boolean;
    issuer: string;
    audience: string;
    issuers: string[];
    audiences: string[];
    algorithms: string[];
    clockToleranceSeconds: number;
    roleClientId: string;
    legacyRoleClaims: boolean;
    requireExplicitTokenType: boolean;
    autoProvisionUsers: boolean;
    autoProvisionOrganizations: boolean;
  };
  // M2M service-token auth for internal endpoints (/v1/internal/*). Verifies
  // RS256 tokens minted by the ailin id OIDC provider against id's JWKS.
  serviceAuth: {
    enabled: boolean;
    jwksUri: string;
    issuer: string;
    audience: string;
    allowedClients: string[];
    jwksCacheTtlSeconds: number;
    clockToleranceSeconds: number;
  };
  corsEnabled: boolean;
  corsOrigin: string;
  helmetEnabled: boolean;
  compressionEnabled: boolean;
  rbac: {
    defaultRole: string;
    superRoles: string[];
    cacheTtlMs: number;
  };
  audit: {
    enabled: boolean;
    retentionDays: number;
  };
  /** Reserved Organization id whose admin/owner grants count as platform-admin.
   *  See requirePlatformAdmin() in auth-middleware.ts. null until provisioned —
   *  every platform-admin-gated route fails closed while unset. */
  platformOrganizationId: string | null;
}

export type AuthMode = 'email_code' | 'password' | 'sso';

export interface AuthConfig {
  defaultMode: AuthMode;
  allowPasswordFallback: boolean;
  code: AuthCodeConfig;
  email: AuthEmailConfig;
  sso?: AuthSSOConfig;
}

export interface AuthCodeConfig {
  length: number;
  ttlSeconds: number;
  cooldownSeconds: number;
  maxAttempts: number;
}

export interface AuthEmailConfig {
  provider: 'sendgrid' | 'ses' | 'smtp';
  fromEmail?: string;
  fromName?: string;
  sendgrid?: {
    apiKey?: string;
  };
  ses?: {
    region: string;
    accessKeyId?: string;
    secretAccessKey?: string;
  };
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    auth: {
      user: string;
      pass: string;
    };
  };
}

export interface AuthSSOConfig {
  enabled: boolean;
  provider?: string;
  metadata?: Record<string, unknown>;
}

export interface ObservabilityConfig {
  otelEnabled: boolean;
  serviceName: string;
  jaegerEndpoint?: string;
  prometheusPort?: number;
  prometheusToken?: string;
}

export interface ResilienceConfig {
  forceDistributedCircuits: boolean;
  forceDistributedTokenBuckets: boolean;
  forceDistributedBulkheads: boolean;
}

export interface FeatureFlagsConfig {
  configRefreshSeconds: number;
  authStrictClaims: boolean;
  strictSecretsProd: boolean;
}

export interface PaymentsConfig {
  stripe: StripeConfig;
}

export interface StripeConfig {
  enabled: boolean;
  apiVersion: string;
  secretKey?: string;
  publishableKey?: string;
  webhookSecret?: string;
  clientRetryMs: number;
  defaultCurrency: string;
  statementDescriptor?: string;
  successUrl?: string;
  cancelUrl?: string;
  customerPortalReturnUrl?: string;
  automaticTax: boolean;
  invoiceCollectionMethod: 'send_invoice' | 'charge_automatically';
  invoiceDaysUntilDue: number;
  apiBaseUrl?: string;
  usageReconciliationCron?: string;
}

export interface ServiceStatusResponse {
  service: string;
  environment: string;
  version: string;
  build?: {
    commitSha?: string;
    buildTimestamp?: string;
  };
  apiVersion: string;
  supportedVersions: Array<{
    key: string;
    version: string;
    status: 'active' | 'deprecated' | 'sunset';
    breaking: boolean;
    supportedUntil?: string;
  }>;
  cli: {
    minVersion: string;
    latestVersion: string;
  };
  features: Record<string, unknown>;
  timestamp: string;
}

// ============================================
// Secrets Manager Types
// ============================================

export type SecretsProviderType = 'vault' | 'aws' | 'azure' | 'gcp' | 'env';

export interface BaseSecretsProviderConfig {
  id: string;
  type: SecretsProviderType;
  priority: number;
  failOpen?: boolean;
}

export interface VaultSecretsProviderConfig extends BaseSecretsProviderConfig {
  type: 'vault';
  options: {
    address: string;
    token: string;
    namespace?: string;
    secretPath: string;
  };
}

export interface AwsSecretsProviderConfig extends BaseSecretsProviderConfig {
  type: 'aws';
  options: {
    region: string;
    secretPrefix: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    roleArn?: string;
  };
}

export interface AzureSecretsProviderConfig extends BaseSecretsProviderConfig {
  type: 'azure';
  options: {
    keyVaultUrl: string;
    tenantId?: string;
    clientId?: string;
    clientSecret?: string;
  };
}

export interface GcpSecretsProviderConfig extends BaseSecretsProviderConfig {
  type: 'gcp';
  options: {
    projectId: string;
    secretPrefix?: string;
    credentialsFile?: string;
    credentialsJson?: string;
  };
}

export interface EnvSecretsProviderConfig extends BaseSecretsProviderConfig {
  type: 'env';
  options: {
    prefix?: string;
  };
}

export type SecretsProviderConfig =
  | VaultSecretsProviderConfig
  | AwsSecretsProviderConfig
  | AzureSecretsProviderConfig
  | GcpSecretsProviderConfig
  | EnvSecretsProviderConfig;

export interface SecretsAuditConfig {
  enabled: boolean;
  persist: boolean;
}

export interface SecretsRotationConfig {
  cron?: string;
  managedKeys: Array<{
    key: string;
    providerId?: string;
    length: number;
    intervalDays: number;
    description?: string;
  }>;
}

export interface SecretsConfig {
  cacheTTL: number;
  autoRefresh: boolean;
  encryptCache: boolean;
  serviceAccount: string;
  providers: SecretsProviderConfig[];
  audit: SecretsAuditConfig;
  rotation: SecretsRotationConfig;
}

// ============================================
// Embeddings Types
// ============================================

export interface Embedding {
  object: 'embedding';
  embedding: number[];
  index: number;
}

// ============================================
// Codebase Indexing & Search Types
// ============================================

export interface CodebaseFilePayload {
  path: string;
  size: number;
  checksum: string;
  lastModified: number;
  language?: string;
  content?: string;
  encoding?: 'utf-8' | 'base64';
  executable?: boolean;
}

export interface CodebaseSyncRequest {
  projectId: string;
  rootPath: string;
  branch?: string;
  commitSha?: string;
  files: CodebaseFilePayload[];
  sequence: number;
  totalSequences: number;
  isFinalChunk: boolean;
}

export interface CodebaseSyncResponse {
  accepted: boolean;
  sequence: number;
  totalSequences: number;
  indexed?: boolean;
  message?: string;
  warnings?: string[];
}

export interface CodebaseSearchMatch {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
  language?: string;
  highlights?: Array<{
    startLine: number;
    endLine: number;
  }>;
  context?: {
    before?: string;
    after?: string;
  };
  metadata?: Record<string, unknown>;
}

export interface CodebaseSearchResponse {
  query: string;
  totalResults: number;
  returnedResults: number;
  latencyMs?: number;
  matches: CodebaseSearchMatch[];
  truncated?: boolean;
}

// ============================================
// Enterprise Types (Quotas, Billing, Analytics)
// ============================================

export interface QuotaLimit {
  maxRequests?: number;
  maxTokens?: number;
  maxCost?: number;
  maxFiles?: number;
  maxFileSize?: number;
  period: 'minute' | 'hour' | 'day' | 'month';
}

export interface QuotaEntityRef {
  userId?: string;
  teamId?: string;
  organizationId?: string;
}

export interface QuotaConfig extends QuotaEntityRef {
  limits: QuotaLimit;
}

export interface QuotaUsage {
  requests: number;
  tokens: number;
  cost: number;
  files: number;
  periodStart: number;
  periodEnd: number;
}

export interface QuotaCheckRequest extends QuotaEntityRef {
  period?: QuotaLimit['period'];
  operation?: {
    requests?: number;
    tokens?: number;
    cost?: number;
    files?: number;
  };
}

export interface QuotaCheckResult {
  allowed: boolean;
  reason?: string;
  remaining?: {
    requests?: number;
    tokens?: number;
    cost?: number;
    files?: number;
  };
  resetAt?: string;
}

export interface InvoiceItem {
  id?: string;
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
  metadata?: Record<string, unknown>;
}

export interface Invoice {
  id: string;
  organizationId: string;
  userId?: string;
  periodStart: number;
  periodEnd: number;
  items: InvoiceItem[];
  subtotal: number;
  tax: number;
  total: number;
  currency: string;
  status: 'draft' | 'pending' | 'paid' | 'overdue' | 'cancelled';
  dueDate: number;
  createdAt: number;
  paidAt?: number;
  hostedInvoiceUrl?: string;
  stripeInvoiceId?: string;
  stripePaymentIntentId?: string;
  stripeCustomerId?: string;
  lastSyncedAt?: number;
  metadata?: Record<string, unknown>;
}

export interface BillingConfig {
  organizationId: string;
  billingEmail: string;
  paymentMethod?: string;
  defaultPaymentMethodId?: string;
  autoPay?: boolean;
  taxRate?: number;
  currency?: string;
  stripeCustomerId?: string;
  stripePortalUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface BillingSubscription {
  id: string;
  organizationId: string;
  plan: string;
  status: 'active' | 'cancelled' | 'expired';
  billingCycle: 'monthly' | 'yearly';
  amount: number;
  currency: string;
  startDate: number;
  endDate?: number;
  priceId?: string;
  price?: BillingPrice;
  stripeSubscriptionId?: string;
  stripeCustomerId?: string;
  stripeStatus?: string;
  currentPeriodStart?: number;
  currentPeriodEnd?: number;
  cancelAtPeriodEnd?: boolean;
  defaultPaymentMethodId?: string;
  metadata?: Record<string, unknown>;
}

export interface BillingPlan {
  id: string;
  organizationId?: string;
  name: string;
  description?: string;
  tier?: string;
  status: 'active' | 'inactive' | 'archived';
  features?: Record<string, unknown>;
  trialDays?: number;
  stripeProductId?: string;
  prices: BillingPrice[];
  metadata?: Record<string, unknown>;
}

export interface BillingPrice {
  id: string;
  billingPlanId: string;
  stripePriceId?: string;
  currency: string;
  amount: number;
  billingCycle: 'monthly' | 'yearly';
  intervalCount: number;
  usageType: 'licensed' | 'metered';
  taxBehavior?: string;
  active: boolean;
  metadata?: Record<string, unknown>;
}

export interface BillingPaymentMethod {
  id: string;
  brand?: string;
  last4?: string;
  expMonth?: number;
  expYear?: number;
  funding?: string;
  country?: string;
  customerId?: string;
  default?: boolean;
}

export interface BillingSetupIntent {
  clientSecret: string;
  customerId: string;
}

export interface CostEvent {
  model?: string;
  cost: number;
  tokensUsed: number;
  category?: string;
}

export interface CostMetrics {
  totalCost: number;
  costByModel: Record<string, number>;
  costByProvider?: Record<string, number>;
  costByUser?: Record<string, number>;
  costByTeam?: Record<string, number>;
  tokenUsage: number;
  timeRange: {
    start: number;
    end: number;
  };
}

export interface CreateInvoiceRequest {
  organizationId: string;
  periodStart: number;
  periodEnd: number;
  costMetrics?: CostMetrics;
  costEvents?: CostEvent[];
  items?: InvoiceItem[];
  currency?: string;
  metadata?: Record<string, unknown>;
}

export interface SubscriptionRequest {
  organizationId: string;
  /**
   * A plan/product identifier — deliberately kept as `string`, not narrowed to a
   * closed union like `billingCycle` below.
   *
   * Investigated (hardening program, subscription-plan validation gap): unlike
   * `billingCycle` (a genuine 2-value set from Stripe's own interval model),
   * `plan` has no single fixed universe of valid values in this system —
   * `prisma.billingPlan` (billing-plan-service.ts's `syncStripeCatalog`/
   * `listBillingPlans`) is a per-organization catalog synced FROM this
   * deployment's own Stripe account, so legitimate values change as products
   * are added/renamed in Stripe without a `ci` code change. It is also
   * independent from both `OrganizationTier`'s `TierLevel` (free/starter/pro/
   * enterprise — the API gateway's resource-tier vocabulary) and the separate
   * `billing` service's own `Plan.plan_id` catalog (sandbox/professional/team,
   * read via billing-entitlements-client.ts) — three distinct, independently
   * evolving vocabularies, none of which is "the" answer for this field.
   * `createSubscription` (billing-service.ts) also never looks `plan` up
   * against any catalog — it is stored as a descriptive label alongside the
   * real product selection, which flows through `priceId`/`billingPrice`
   * instead — consistent with this route supporting manual/ops-created
   * subscriptions (custom `amount`/`currency`, no `priceId`) that intentionally
   * fall outside the synced catalog.
   *
   * The real, narrow gap this route's JSON schema had was FORMAT, not a
   * missing enum: `plan` accepted any string at all (empty, unbounded length,
   * arbitrary bytes) before being written to the database and to Stripe
   * subscription metadata. The route's schema now bounds it to a slug-shaped
   * string (`minLength`/`maxLength`/`pattern`); see billing-routes.ts.
   */
  plan: string;
  billingCycle: 'monthly' | 'yearly';
  amount?: number;
  currency?: string;
  paymentMethodId?: string;
  priceId?: string;
  trialDays?: number;
  cancelAtPeriodEnd?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UsageEvent {
  userId?: string;
  teamId?: string;
  organizationId?: string;
  eventType: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

export interface UsageMetrics {
  totalEvents: number;
  eventsByType: Record<string, number>;
  eventsByUser: Record<string, number>;
  eventsByTeam: Record<string, number>;
  timeRange: {
    start: number;
    end: number;
  };
}

export interface UsageMetricsRequest {
  teamId?: string;
  userId?: string;
  start?: number;
  end?: number;
}

// ============================================
// Authentication Types
// ============================================

export interface AuthLoginChallenge {
  id: string;
  email: string;
  status: 'pending' | 'verified' | 'expired';
  expiresAt: number;
  lastSentAt?: number;
  attemptCount: number;
  organizationId?: string;
  metadata?: Record<string, unknown>;
}

export interface AuthChallengeRequest {
  email: string;
  organizationId?: string;
}

export interface AuthChallengeResponse {
  success: boolean;
  challengeId?: string;
  expiresAt?: number;
  cooldownExpiresAt?: number;
  loginMode: AuthMode;
  message?: string;
}

export interface AuthLoginWithCodeRequest {
  challengeId: string;
  code: string;
  rememberDevice?: boolean;
}

// ============================================
// Unified Orchestration Types (Fase 4)
// ============================================

/**
 * Modality identifies the type of processing a request requires.
 * The OrchestrationEngine.process() uses this to route to the
 * correct handler: chat → execute(), stt → AudioOrchestration,
 * tts → AudioOrchestration, translation → TranslationService.
 */
export type RequestModality = 'chat' | 'stt' | 'tts' | 'translation';

/** Base fields shared by all unified request variants. */
interface UnifiedRequestBase {
  /** Ailin alias or model name (e.g., 'ailin-stt-fast', 'deepgram/nova-3') */
  model?: string;
  /** Explicit modality override. If omitted, detected from request shape. */
  modality?: RequestModality;
  /** Organization scope for billing and model access. */
  organizationId: string;
  userId?: string;
  requestId?: string;
  /** Strategy override (e.g., 'parallel-race', 'single'). Usually resolved from alias. */
  strategy?: ExecutionStrategyName | StrategyInputName;
  /** Cost ceiling in USD. */
  maxCost?: number;
  /** Quality target 0-1. */
  qualityTarget?: number;
  /** Prefer latency over quality. */
  preferSpeed?: boolean;
  metadata?: Record<string, unknown>;
}

/** Chat request — standard LLM completion. */
export interface UnifiedChatRequest extends UnifiedRequestBase {
  modality: 'chat';
  /** The ChatRequest payload. */
  chatRequest: ChatRequest;
}

/** Speech-to-Text request. */
export interface UnifiedSTTRequest extends UnifiedRequestBase {
  modality: 'stt';
  audioBuffer: Buffer;
  filename?: string;
  language?: string;
  responseFormat?: 'json' | 'text' | 'verbose_json' | 'srt' | 'vtt';
  prompt?: string;
  temperature?: number;
}

/** Text-to-Speech request. */
export interface UnifiedTTSRequest extends UnifiedRequestBase {
  modality: 'tts';
  input: string;
  voice?: string;
  format?: string;
  speed?: number;
}

/** Translation request. */
export interface UnifiedTranslationRequest extends UnifiedRequestBase {
  modality: 'translation';
  text: string;
  sourceLang?: string;
  targetLang: string;
}

/** Discriminated union of all unified request types. */
export type UnifiedRequest =
  UnifiedChatRequest | UnifiedSTTRequest | UnifiedTTSRequest | UnifiedTranslationRequest;

/** Base result fields shared across modalities. */
interface UnifiedResultBase {
  modality: RequestModality;
  strategyUsed: ExecutionStrategyName | string;
  modelUsed: string;
  provider: string;
  durationMs: number;
  cost: number;
  metadata: Record<string, unknown>;
}

/** Result for chat modality. */
export interface UnifiedChatResult extends UnifiedResultBase {
  modality: 'chat';
  /** Full OrchestrationResult from the engine. */
  orchestrationResult: OrchestrationResult;
}

/** Result for STT modality. */
export interface UnifiedSTTResult extends UnifiedResultBase {
  modality: 'stt';
  text: string;
  language?: string;
  duration?: number;
  words?: unknown[];
  segments?: unknown[];
}

/** Result for TTS modality. */
export interface UnifiedTTSResult extends UnifiedResultBase {
  modality: 'tts';
  audioBuffer: Buffer;
  format: string;
}

/** Result for translation modality. */
export interface UnifiedTranslationResult extends UnifiedResultBase {
  modality: 'translation';
  translatedText: string;
  sourceLang: string;
  targetLang: string;
}

/** Discriminated union of all unified result types. */
export type UnifiedResult =
  UnifiedChatResult | UnifiedSTTResult | UnifiedTTSResult | UnifiedTranslationResult;

export interface AuthLoginWithPasswordRequest {
  email: string;
  password: string;
  organizationId?: string;
}

export interface AuthLoginResponse {
  success: boolean;
  loginMode: AuthMode;
  user?: {
    id: string;
    email: string;
    name: string;
    organizationId: string;
    roles: string[];
  };
  tokens?: {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
  };
  message?: string;
  requiresPasswordReset?: boolean;
}
