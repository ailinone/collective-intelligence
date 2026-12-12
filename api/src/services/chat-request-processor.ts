// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import path from 'path';
import type { Logger } from 'pino';
import type {
  ChatRequest,
  ChatResponse,
  ChatMessage,
  ToolCall,
  TaskType,
  AilinMetadata,
  ArtifactRef,
  CanonicalStrategyName,
  ModelCapability,
  OrchestrationContext,
  TextContent,
  RagConfig,
  RetrievalMetadata,
} from '@/types';
import type { ToolResult } from '@/types/tool';
import {
  VectorStoreIngestService,
  type SearchChunkHit,
} from '@/services/vector-store-ingest-service';
import type { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import {
  modelsServedNames,
  projectAnswerRecovery,
  resolveAggregationMethod,
} from '@/core/orchestration/wire-provenance';
import type { ChatRequestWithMetadata } from '@/types/chat-request-extended';
import { isChatRequestWithMetadata, getTaskType } from '@/types/chat-request-extended';
import { narrowAs } from '@/utils/type-guards';
import { CHAT_AUTO_EXECUTE_BLOCKED_TOOLS } from '@/core/tools/tool-registry';
import { getToolsBaseDir, clampWorkingDirectory } from '@/utils/tools-workspace-guard';
import { getRequestLogger, type RequestIdentity } from '@/services/request-logger';
import { getCacheService } from '@/cache/cache-service';
import { trackChatUsage } from '@/services/billing-usage-tracker';
import { applyBranding, type BrandingOptions } from '@/utils/branding';
import { config } from '@/config';
import { VideoOrchestrationService } from '@/services/video-orchestration-service';
import { extractVideoGenerationSpec } from '@/core/orchestration/media-generation-spec';
import { createCapabilityInvoker } from '@/core/orchestration/capability-invoker';
import { emitBroadcastTrace } from '@/services/broadcast-emit-hook';
import {
  canonicalizeStrategyInput,
  mapExecutionToCanonical,
} from '@/core/orchestration/strategy-contract';
import {
  executeSearchReplaceTool,
  executeGrepSearchTool,
  executeListDirectoryTool,
  executeCodebaseSearchTool,
  executeApplyMultiFileChangesTool,
  executeBatchSearchReplaceTool,
  executeGitStatusTool,
  executeGitCommitTool,
  executeGitDiffTool,
  executeGitPushTool,
  executeGitPullTool,
  executeGitCreateBranchTool,
  executeGitMergeTool,
  executeGitRebaseTool,
  executeCreateTodoTool,
  executeUpdateTodoTool,
  executeCheckTodoTool,
  executeListTodosTool,
  executeWebSearchTool,
  executeFindSymbolReferencesTool,
  executeAnalyzeCodebaseTool,
  executeGetDependencyGraphTool,
  executeSemanticSearchTool,
  type ToolExecutionContext,
} from '@/services/tool-execution-service';
import {
  executeExtractFunctionTool,
  executeRenameSymbolTool,
  executeExtractVariableTool,
  executeHealFileTool,
  executeGenerateTestsTool,
  executeTodoWriteTool,
  executeRefactorCodeTool,
  executeAnalyzeImageTool,
  executeCompareImagesTool,
  executeExtractCodeFromScreenshotTool,
  executeInlineFunctionTool,
  executeFileSearchTool,
  executeDetectErrorsTool,
  executeValidateCodeTool,
  executeGitResolveConflictTool,
  executeDeleteFileTool,
  executeExecuteWorkflowTool,
  executeListWorkflowsTool,
  executeRegisterWorkflowTool,
  executeExploreCodebaseTool,
} from '@/services/advanced-tool-execution-service';
import { getAllCatalogModels } from '@/services/model-catalog-service';
import { getPinnedModelId } from '@/services/explicit-model-guard';
import { assertStrictModelHonoured } from '@/core/orchestration/strict-model';
import { modelSubstitutionTotal, recordMediaUnbilled } from '@/observability/ci-metrics';
import { isMediaCostNullOnUnknownEnabled } from '@/services/cost-normalization-service';
import { buildConsensusRoleSpecificCandidatePools } from '@/core/orchestration/model-selection/role-specific-candidate-pool-builder';
import { ConsensusPlanDryRunService } from '@/core/orchestration/strategies/consensus-plan-dry-run-service';
import type { ConsensusExecutionPlan } from '@/core/orchestration/strategies/consensus-execution-planner';
import {
  computePlanFingerprint,
  type PlanFingerprintResult,
} from '@/core/orchestration/strategies/consensus-plan-fingerprint';
import { DryRunGateError } from '@/utils/custom-errors';
import { normalizeOutboundResponse } from '@/utils/outbound-content-normalizer';
import { safeResponseContent } from '@/core/orchestration/base-strategy';
import { MEDIA_PLAN_TOOL_PARAM_SCHEMA } from '@/core/orchestration/strategies/media-planner-gate';
import {
  appendCapsNotice,
  applyGenerateMediaToolCaps,
  resolveGenerateMediaToolRegistrySchema,
} from '@/services/media/generate-media-tool-caps';
import {
  checkStrategyToolGuards,
  isStrategyToolEnabled,
  STRATEGY_INVOKE_TOOL_PARAM_SCHEMA,
} from '@/core/orchestration/nested-execution-context';
import { buildProactiveTableChartArtifact } from '@/core/orchestration/proactive-structured-extras';
import { responseLearningFields } from './response-verification-metadata';
import { buildRagContextBlock } from './rag-context-block';
import { buildProactiveCodeFileArtifact } from '@/core/orchestration/proactive-code-file-extra';
import { buildProactiveDocumentArtifact } from '@/core/orchestration/proactive-document-extra';

export interface ProcessChatRequestParams {
  chatRequest: ChatRequest | ChatRequestWithMetadata;
  orchestrationEngine: OrchestrationEngine;
  organizationId: string;
  userId?: string;
  requestId: string;
  log: Logger;
  /**
   * The organization the BILLING side (prepaid-wallet debit inside
   * trackChatUsage, and the plan-usage report to billing) charges when the
   * per-user ailin-auto path resolved the ACTING user's own organization.
   * Optional: absent on every other path — analytics, quota counters and
   * per-org feature flags stay keyed on `organizationId` (the API-key
   * principal) exactly as before.
   */
  billingOrganizationId?: string;
  /**
   * The wallet gate's reservation for this request (gateChatRequest's
   * holdId). Threaded into trackChatUsage so the post-execution debit
   * SETTLES the hold instead of leaving it to eat available balance until
   * the TTL. Optional: absent on every path without a wallet gate.
   */
  walletHoldId?: string;
  /**
   * Authenticated request identity (API key + client IP) for attribution in
   * request_logs and the systems operational push. Optional: callers without
   * an auth context (internal jobs) leave it undefined.
   */
  identity?: RequestIdentity;
  /**
   * Set when the caller forced `chatRequest.stream = false` on a request the
   * CLIENT actually sent with `stream: true` (the streaming media-generation
   * artifact redirect in chat-routes.ts — originally file-modality only,
   * widened 2026-09-07 to also cover image/video/audio, see
   * detectStreamingMediaGateModality's doc comment there).
   * `detectVideoGenerationIntent`'s early path below is gated on
   * `!enhancedRequest.stream`, under the assumption that reaching this
   * function with `stream: false` means the client genuinely wants a
   * buffered response — a redirect breaks that assumption. Confirmed by
   * execution (2026-07-17 adversarial review): without this flag, a message
   * like "Render a clip of the intro, and also generate a downloadable pdf
   * report" is classified as file-only by the streaming gate's OWN
   * (narrower) detector, forces stream:false, and then this function's
   * SEPARATE, more permissive detectVideoGenerationIntent fires on the same
   * text — triggering a real VideoOrchestrationService call instead of
   * producing the requested PDF. Always disabling this early path
   * unconditionally on the redirect (regardless of which modality the gate
   * itself detected, file or otherwise) routes every redirected request
   * through the SAME cache+orchestration mainline
   * (executeMultiStagePlan/executeMediaGenerationStage) instead of this
   * separate legacy shortcut, keeping behavior consistent across all four
   * modalities.
   */
  disableVideoEarlyPath?: boolean;
  /**
   * True only when the authenticated caller is a platform operator
   * (`isPlatformAdminRequest`: admin/owner of the reserved platform org). It
   * keeps the real model/provider identity in the internal provenance fields
   * (`subcalls[]`, `verification`, ...) that the experiment runner and the
   * smart canary read, while every other caller gets them masked under
   * AILIN_HIDE_MODELS. Must be derived from the authenticated principal only,
   * never from a request body field or header.
   */
  preserveInternalIdentity?: boolean;
}

export interface ProcessChatResult {
  response: ChatResponse;
  fromCache: boolean;
  cacheLayer?: string;
  cacheLatency?: number;
}

function resolveCanonicalStrategyValue(
  strategy: string | null | undefined,
  fallback: CanonicalStrategyName = 'dynamic'
): CanonicalStrategyName {
  const canonical = canonicalizeStrategyInput(strategy);
  if (canonical) {
    return canonical;
  }
  if (typeof strategy === 'string' && strategy.trim().length > 0) {
    return mapExecutionToCanonical(strategy);
  }
  return fallback;
}

function ensureResponseUsage(response: ChatResponse): ChatResponse {
  const promptTokens = response.usage?.prompt_tokens ?? 0;
  const completionTokens = response.usage?.completion_tokens ?? 0;
  const totalTokens = response.usage?.total_tokens ?? promptTokens + completionTokens;

  return {
    ...response,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
  };
}

/**
 * Analyze user request to determine if tools should be used automatically.
 *
 * Conservative triage for forcing `tool_choice: 'auto'` on coding-ish
 * requests. The original pattern set was English-only (2026-10-24 i18n audit
 * P2 #8): a pt/es request like "crie um arquivo index.html" relied solely on
 * the language-neutral file-extension patterns and lost every verb-gated
 * signal. The pt/es tokens below are ADD-ONLY — the English patterns are the
 * load-bearing contract and stay verbatim. A false positive here only sets
 * tool_choice=auto a turn earlier than strictly needed; the tool
 * implementations keep their own gating, so it errs safe.
 *
 * Exported for unit testing (pure selection logic, no I/O) — same convention
 * as OrchestrationEngine's exported pure helpers.
 */
export function shouldUseToolsAutomatically(chatRequest: ChatRequest): boolean {
  if (!chatRequest.messages?.length) return false;

  const lastMessage = chatRequest.messages[chatRequest.messages.length - 1];
  if (lastMessage.role !== 'user' || typeof lastMessage.content !== 'string') return false;

  const content = lastMessage.content.toLowerCase();

  // High-confidence patterns that clearly indicate file creation/modification
  const highConfidencePatterns = [
    // Direct file creation
    /\bcreate\b.*\b(html|js|ts|css|json|md|py|java|cpp|csharp|php|rb|go|rs)\b/i,
    /\bmake\b.*\bfile\b/i,
    /\bwrite\b.*\bfile\b/i,
    /\bbuild\b.*\bcomponent\b/i,
    /\bgenerate\b.*\bcode\b/i,

    // Specific file names
    /\bindex\.html\b/i,
    /\bpackage\.json\b/i,
    /\bserver\.js\b/i,
    /\bapp\.js\b/i,
    /\bmain\.js\b/i,

    // File extension patterns
    /\.(js|ts|html|css|json|md|py|java|cpp|csharp|php|rb|go|rs)\b/i,

    // pt/es file-creation verbs (add-only; see docstring)
    /\b(crie|criar|gere|gerar|escreva|escrever)\b.*\b(arquivo|ficheiro)\b/i,
    /\b(crie|criar|gere|gerar)\b.*\bcódigo\b/i,
    /\b(construa|construir)\b.*\bcomponente\b/i,
    /\b(crea|crear|genera|generar|escribe|escribir)\b.*\b(archivo|fichero)\b/i,
    /\b(crea|genera)\b.*\bcódigo\b/i,
  ];

  // Check high-confidence patterns
  const hasHighConfidence = highConfidencePatterns.some((pattern) => pattern.test(content));

  // Medium-confidence patterns
  const mediumConfidencePatterns = [
    /\bcreate\b/i,
    /\bmake\b/i,
    /\bbuild\b/i,
    /\bgenerate\b/i,
    /\bwrite\b/i,
    /\bfile\b/i,
    /\bcomponent\b/i,
    /\bapi\b/i,

    // pt/es creation verbs + artifacts (add-only; see docstring)
    /\b(crie|criar|gere|gerar|escreva|construa|crea|crear|genera|generar|escribe)\b/i,
    /\b(arquivo|ficheiro|archivo|componente)\b/i,
  ];

  // Check medium-confidence patterns (need additional context)
  const hasMediumConfidence = mediumConfidencePatterns.some((pattern) => pattern.test(content));

  // Additional context checks for medium confidence
  const hasContext =
    /\b(html|js|ts|css|json|code|function|class)\b/i.test(content) ||
    /\b(código|função|classe|script)\b/i.test(content) ||
    /\b(arquivo|archivo)\b.*\b(html|js|ts|css|json)\b/i.test(content) ||
    /\bfile\b.*\b(html|js|ts|css|json)\b/i.test(content);

  return hasHighConfidence || (hasMediumConfidence && hasContext);
}

/**
 * Enhance request with automatic tool usage when appropriate
 */
function enhanceRequestWithTools(chatRequest: ChatRequest): ChatRequest {
  if (shouldUseToolsAutomatically(chatRequest)) {
    // Force tool usage by modifying tool_choice
    return {
      ...chatRequest,
      tool_choice: 'auto', // Force the model to use tools
      tools: chatRequest.tools || [], // Ensure tools are available
    };
  }

  return chatRequest;
}

interface VideoIntentDetection {
  prompt: string;
  image?: string;
  startImage?: string;
  endImage?: string;
  audio?: string;
  video?: string;
  duration?: number;
  aspectRatio?: string;
  size?: string;
  /** Field names below match `VideoGenerationOptions` (video-orchestration-service.ts)
   *  exactly, since the call site spreads this object directly into it. */
  resolution?: string;
  generateAudio?: boolean;
  n?: number;
  responseFormat?: 'url' | 'b64_json';
}

function getRequestString(request: ChatRequest, key: string): string | undefined {
  const value = narrowAs<Record<string, unknown>>(request)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function getRequestNumber(request: ChatRequest, key: string): number | undefined {
  const value = narrowAs<Record<string, unknown>>(request)[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractLastUserContent(chatRequest: ChatRequest): { text: string; image?: string } | null {
  const lastUser = [...chatRequest.messages].reverse().find((message) => message.role === 'user');
  if (!lastUser) return null;

  if (typeof lastUser.content === 'string') {
    return { text: lastUser.content };
  }

  if (Array.isArray(lastUser.content)) {
    const textParts: string[] = [];
    let image: string | undefined;
    for (const item of lastUser.content) {
      if (
        item &&
        typeof item === 'object' &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string'
      ) {
        textParts.push(item.text);
      }
      if (
        !image &&
        item &&
        typeof item === 'object' &&
        'type' in item &&
        item.type === 'image_url' &&
        'image_url' in item &&
        item.image_url &&
        typeof item.image_url === 'object' &&
        'url' in item.image_url &&
        typeof item.image_url.url === 'string'
      ) {
        image = item.image_url.url;
      }
    }
    return { text: textParts.join(' ').trim(), image };
  }

  return null;
}

// ─── Native RAG (P5) ─────────────────────────────────────────────────────────

/** Default per-store kNN depth when `rag_config.top_k` is omitted. */
const RAG_DEFAULT_TOP_K = 5;
/** Default cap on total injected chunks when `rag_config.max_chunks` is omitted. */
const RAG_DEFAULT_MAX_CHUNKS = 8;
const RAG_MAX_LIMIT = 50; // hard ceiling on top_k and max_chunks (retrieval cost/latency)
/** Characters of each chunk surfaced in `ailin_metadata.retrieval[].content_preview`. */
const RAG_PREVIEW_CHARS = 280;

function clampRagLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), 1), RAG_MAX_LIMIT);
}

/**
 * Read a well-formed `rag_config` off the chat request. Returns null when the
 * field is absent/malformed (→ unchanged, no-retrieval behaviour). Sanitises
 * `vector_store_ids` to a deduped list of non-empty strings.
 */
function extractRagConfig(chatRequest: ChatRequest): RagConfig | null {
  const raw = narrowAs<Record<string, unknown>>(chatRequest).rag_config;
  if (!raw || typeof raw !== 'object') return null;

  const cfg = raw as Record<string, unknown>;
  const idsRaw = cfg.vector_store_ids;
  if (!Array.isArray(idsRaw)) return null;

  const storeIds = Array.from(
    new Set(
      idsRaw
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    )
  );
  if (storeIds.length === 0) return null;

  const config: RagConfig = { vector_store_ids: storeIds };
  if (typeof cfg.top_k === 'number' && Number.isFinite(cfg.top_k)) config.top_k = cfg.top_k;
  if (typeof cfg.max_chunks === 'number' && Number.isFinite(cfg.max_chunks))
    config.max_chunks = cfg.max_chunks;
  if (typeof cfg.score_threshold === 'number' && Number.isFinite(cfg.score_threshold)) {
    config.score_threshold = cfg.score_threshold;
  }
  return config;
}

export interface RagRetrievalOutcome {
  /** Request with the grounding context message injected (original messages preserved). */
  request: ChatRequest;
  /** Provenance for `ailin_metadata.retrieval`, or null when nothing was injected. */
  retrieval: RetrievalMetadata | null;
}

/**
 * Native RAG pipeline (P5). When the request carries a valid `rag_config`:
 *   1. take the last user message text as the query,
 *   2. vector-search each named store (P4 service), scoped to `organizationId`,
 *   3. aggregate hits, apply `score_threshold`, rank by score, cap at `max_chunks`,
 *   4. inject the aggregated context as a `system` message BEFORE the conversation,
 *   5. return the modified request + retrieval provenance.
 *
 * Fail-soft: any retrieval error leaves the request unchanged and returns
 * `retrieval: null` — a vector-store outage must never break a chat completion.
 * Tenant isolation: only `organizationId` is ever passed to the search service,
 * which additionally filters by org in SQL (defence in depth).
 */
export async function retrieveRagContext(params: {
  chatRequest: ChatRequest;
  organizationId: string;
  log: Logger;
  ingestService?: VectorStoreIngestService;
}): Promise<RagRetrievalOutcome> {
  const { chatRequest, organizationId, log } = params;
  const config = extractRagConfig(chatRequest);
  if (!config) {
    return { request: chatRequest, retrieval: null };
  }

  const queryContent = extractLastUserContent(chatRequest);
  const query = queryContent?.text?.trim() ?? '';
  if (query.length === 0) {
    log.debug('rag_config present but no user query text to retrieve against — skipping');
    return { request: chatRequest, retrieval: null };
  }

  const topK = clampRagLimit(config.top_k, RAG_DEFAULT_TOP_K);
  const maxChunks = clampRagLimit(config.max_chunks, RAG_DEFAULT_MAX_CHUNKS);
  const threshold = typeof config.score_threshold === 'number' ? config.score_threshold : undefined;

  const service = params.ingestService ?? new VectorStoreIngestService();

  // Search every store in parallel, scoped to the request's org. A single failing
  // store does not poison the others (Promise.allSettled).
  const perStore = await Promise.allSettled(
    config.vector_store_ids.map(async (vectorStoreId) => {
      const hits = await service.search({ vectorStoreId, organizationId, query, topK });
      return hits.map((hit) => ({ ...hit, vectorStoreId }));
    })
  );

  let aggregated: Array<SearchChunkHit & { vectorStoreId: string }> = [];
  for (let i = 0; i < perStore.length; i += 1) {
    const outcome = perStore[i];
    if (outcome.status === 'fulfilled') {
      aggregated = aggregated.concat(outcome.value);
    } else {
      log.warn(
        { vectorStoreId: config.vector_store_ids[i], error: String(outcome.reason) },
        'RAG vector-store search failed (skipping this store)'
      );
    }
  }

  if (aggregated.length === 0) {
    log.info({ stores: config.vector_store_ids.length }, 'RAG retrieval returned no chunks');
    return {
      request: chatRequest,
      retrieval: { chunks: [], store_ids: config.vector_store_ids, chunk_count: 0 },
    };
  }

  // Apply threshold → rank by descending similarity → cap.
  const ranked = aggregated
    .filter((hit) => (threshold === undefined ? true : hit.score >= threshold))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxChunks);

  if (ranked.length === 0) {
    log.info(
      { stores: config.vector_store_ids.length, threshold },
      'RAG retrieval: all chunks below score_threshold'
    );
    return {
      request: chatRequest,
      retrieval: { chunks: [], store_ids: config.vector_store_ids, chunk_count: 0 },
    };
  }

  const contextBlock = buildRagContextBlock(ranked, !!chatRequest.ailin_anonymous_context);
  const contextMessage: ChatMessage = { role: 'system', content: contextBlock };

  // Inject BEFORE the first user message so the grounding precedes the question
  // but stays after any caller-provided leading system prompt. Original messages
  // are never mutated or dropped.
  const messages = [...chatRequest.messages];
  const firstUserIdx = messages.findIndex((m) => m.role === 'user');
  const insertAt = firstUserIdx === -1 ? messages.length : firstUserIdx;
  messages.splice(insertAt, 0, contextMessage);

  const retrieval: RetrievalMetadata = {
    chunks: ranked.map((hit) => ({
      vector_store_id: hit.vectorStoreId,
      file_id: hit.fileId,
      score: hit.score,
      content_preview: hit.content.trim().slice(0, RAG_PREVIEW_CHARS),
    })),
    store_ids: config.vector_store_ids,
    chunk_count: ranked.length,
  };

  log.info(
    {
      stores: config.vector_store_ids.length,
      chunksRetrieved: aggregated.length,
      chunksInjected: ranked.length,
      topK,
      maxChunks,
      threshold,
    },
    'Native RAG context injected'
  );

  return { request: { ...chatRequest, messages }, retrieval };
}

export interface ModelSubstitutionSignal {
  /** The model the client pinned, or null when it pinned nothing. */
  requestedModel: string | null;
  /** True when a pin exists and a DIFFERENT model answered. */
  substituted: boolean;
  /** Provider that served the answer, when the executions recorded one. */
  servedProvider: string | null;
}

/**
 * Detects that a client-pinned model was NOT the model that answered.
 *
 * The blind spot this closes was measured live: a circuit breaker opening for a
 * whole provider made traffic fall through to a different provider, and the
 * response reported `degraded: false` with nothing else to go on. `degraded`
 * was not wrong about its own meaning — it says "the [DEGRADED] placeholder was
 * returned" — the substitution simply had no field anywhere in the response,
 * and `ModelExecution` carried no provider either.
 *
 * Comparison is on the pin as written vs. the model that actually answered:
 * both `id` and `name` forms are accepted for the pin (that is what the
 * downstream resolvers match on), and a pin that never resolved to anything is
 * still a substitution — arguably the loudest kind.
 */
export function detectModelSubstitution(params: {
  request: ChatRequest;
  resolvedModel?: string;
  modelsUsed: Array<{ modelId: string; modelName: string; provider?: string; success?: boolean }>;
}): ModelSubstitutionSignal {
  const requestedModel = getPinnedModelId(params.request);
  const served = params.modelsUsed.filter((m) => m.success !== false);
  const servedProvider =
    [...served].reverse().find((m) => typeof m.provider === 'string' && m.provider.length > 0)
      ?.provider ?? null;

  if (!requestedModel) {
    return { requestedModel: null, substituted: false, servedProvider };
  }

  const honoured =
    params.resolvedModel === requestedModel ||
    served.some((m) => m.modelId === requestedModel || m.modelName === requestedModel);

  return { requestedModel, substituted: !honoured, servedProvider };
}

/** One subcall entry in ailin_metadata — a single model execution inside the
 *  strategy pipeline. `content`/`reasoning` are only present when the caller
 *  opted in via `include_subcall_content` (experiment full-flow capture). */
export interface SubcallEntry {
  model_id: string;
  model_name: string;
  /** The `model` the provider reported in its own response (as-served identity,
   *  R1-15). Null when the response carried none. Masked with the other identity
   *  fields under hideModels. */
  provider_model: string | null;
  /** Provider that actually served this subcall. Null when unknown (older
   *  executions recorded no provider at all — see ModelExecution.provider). */
  provider: string | null;
  role: string;
  cost_usd: number;
  latency_ms: number;
  success: boolean;
  error: string | null;
  tokens: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
  /** Provenance of `cost_usd` when it was normalized (e.g. `genuinely_free`), so a $0 subcall
   *  can be told apart from one whose cost is missing. Absent when not recorded. */
  cost_source?: string;
  /** The strategy's own score of this subcall as a voter (R1-21); absent when it scored none. */
  voter_score?: number;
  /** The subcall's full output text. Present only under include_subcall_content. */
  content?: string | null;
  /** Extracted chain-of-thought (when enable_reasoning captured it). Present
   *  only under include_subcall_content. */
  reasoning?: string | null;
  /** Prompt-catalog provenance (which prompt slot/variant drove this call) —
   *  present only under include_subcall_content, so the full flow is
   *  reconstructable: task prompt → per-role prompt variant → output. */
  prompt_key?: string | null;
  prompt_variant_id?: string | null;
  /** Set when SUBCALL_CONTENT_MAX_CHARS clipped the persisted content. The
   *  default (0 = unlimited) never clips — an experiment must persist the
   *  WHOLE transcript; the cap exists only as an operator escape hatch. */
  content_truncated?: boolean;
}

/**
 * Map the strategy pipeline's per-model executions to serializable subcall
 * entries. Content capture is OPT-IN (`includeContent`): the intra-collective
 * transcript can run to hundreds of KB per response, so normal traffic keeps
 * the lean metrics-only shape while the experiment (which must persist every
 * voter/coordinator output for full-flow auditability) sets the flag.
 * Exported for unit testing.
 */
/** Normalize a ChatMessage content (string OR multimodal parts array) to plain
 *  text. Multimodal parts keep their text segments; non-text parts (images,
 *  audio refs) are represented by their type tag so the transcript stays
 *  faithful about what the model actually emitted. */
function contentToText(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (part && typeof part === 'object') {
          const p = part as { type?: string; text?: string };
          if (typeof p.text === 'string') return p.text;
          return `[${p.type ?? 'non-text'}]`;
        }
        return String(part);
      })
      .join('');
  }
  return String(raw);
}

/** `cost_source` only when it was recorded (the subcall shape stays lean otherwise). */
function costSourceField(costSource: string | undefined): Pick<SubcallEntry, 'cost_source'> {
  return costSource ? { cost_source: costSource } : {};
}

/** `{ voter_score }` when the strategy scored the voter (R1-21), otherwise nothing. */
function voterScoreField(score: number | undefined): { voter_score?: number } {
  return typeof score === 'number' && Number.isFinite(score) ? { voter_score: score } : {};
}

export function mapSubcallEntries(
  modelsUsed: Array<{
    modelId: string;
    modelName: string;
    servedModelId?: string;
    provider?: string;
    role: unknown;
    cost: number;
    costSource?: string;
    durationMs: number;
    success: boolean;
    error?: string;
    voterScore?: number;
    reasoning?: string;
    promptKey?: string;
    promptVariantId?: string;
    response?: {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
  }>,
  includeContent: boolean
): SubcallEntry[] {
  const maxChars = Number(process.env.SUBCALL_CONTENT_MAX_CHARS ?? 0);
  return modelsUsed.map((m) => {
    const entry: SubcallEntry = {
      model_id: m.modelId,
      model_name: m.modelName,
      provider_model: m.servedModelId ?? null,
      provider: m.provider ?? null,
      role: String(m.role),
      cost_usd: m.cost,
      latency_ms: m.durationMs,
      success: m.success,
      error: m.error ?? null,
      tokens: m.response?.usage
        ? {
            prompt_tokens: m.response.usage.prompt_tokens,
            completion_tokens: m.response.usage.completion_tokens,
            total_tokens: m.response.usage.total_tokens,
          }
        : null,
      ...costSourceField(m.costSource),
    };
    Object.assign(entry, voterScoreField(m.voterScore));
    if (includeContent) {
      const raw = contentToText(m.response?.choices?.[0]?.message?.content);
      if (raw != null && maxChars > 0 && raw.length > maxChars) {
        entry.content = raw.slice(0, maxChars);
        entry.content_truncated = true;
      } else {
        entry.content = raw;
      }
      entry.reasoning = m.reasoning ?? null;
      entry.prompt_key = m.promptKey ?? null;
      entry.prompt_variant_id = m.promptVariantId ?? null;
    }
    return entry;
  });
}

export function detectVideoGenerationIntent(chatRequest: ChatRequest): VideoIntentDetection | null {
  const lastUserContent = extractLastUserContent(chatRequest);
  if (!lastUserContent) return null;

  const prompt = lastUserContent.text.trim();
  if (!prompt) return null;

  // Scoring/judge requests opt out of media-generation interception: a judge
  // rubric that happens to contain "clip"/"render"/"create" (e.g. the canvas
  // regime's rubric) must be evaluated as TEXT, never rerouted to costly, wrong
  // video generation — and never charged real generation cost per judge
  // attempt. (experiment judge-integrity fix — review TS-01)
  if (chatRequest.disable_media_generation === true) return null;

  const lower = prompt.toLowerCase();
  const hasVideoKeyword = /\b(video|clipe|clip|anima(?:cao|ção)|sora|veo)\b/i.test(lower);
  const hasGenerationVerb =
    /\b(generate|create|make|render|produce|gerar|criar|produza|fa[çc]a)\b/i.test(lower);
  const hasDevContext =
    /\b(endpoint|api|route|rota|swagger|openapi|c[oó]digo|code|implementa(?:r|ção))\b/i.test(lower);
  // FIX (2026-08-04): false positive found in audit — "Create a comparison of
  // Sora vs Veo, which is better?" matches hasVideoKeyword ("sora"/"veo") +
  // hasGenerationVerb ("create") with none of hasDevContext's terms present,
  // so it silently triggered a real (and, per the same audit, mostly-broken)
  // video generation call instead of answering the user's actual question in
  // text. The prompt is DISCUSSING video-generation tools/concepts, not
  // asking to generate one — this guard catches that class of phrasing
  // (comparison/question/explanation language) the same way hasDevContext
  // catches "this is really a coding question" phrasing.
  const hasDiscussionContext =
    /\b(vs\.?|versus|compar[ae]|compara(?:r|[çc][aã]o)|diferen[çc]a|which (?:is|one is) better|qual (?:[eé]|o) melhor|o que [eé]|what is|explain|explique|review|resenha|an[aá]lise|analysis|opini[aã]o|opinion)\b/i.test(
      lower
    );

  // FIX (2026-08-19): vision-chat regression — an image_url part inside the
  // last user message is NORMAL multimodal chat input, not a request to
  // generate a video from that image. The old logic treated ANY attached
  // image as `hasConditioningMedia` and unconditionally rerouted the request
  // through VideoOrchestrationService (image-to-video), which then failed 422
  // for every model and made ALL image chat impossible. Conditioning media now
  // splits into two classes:
  //   - EXPLICIT top-level request fields (image/start_image/end_image/audio/
  //     video) — the documented image-to-video / video-to-video API surface.
  //     These still force the video early-path unconditionally.
  //   - An image extracted from message content — only a conditioning input
  //     when the prompt ITSELF expresses video-generation intent
  //     (video keyword + generation verb, no dev/discussion context).
  // Plain "describe this image" chat flows through the regular vision path.
  const explicitImage = getRequestString(chatRequest, 'image');
  const startImage = getRequestString(chatRequest, 'start_image');
  const endImage = getRequestString(chatRequest, 'end_image');
  const audio = getRequestString(chatRequest, 'audio');
  const video = getRequestString(chatRequest, 'video');
  const hasExplicitConditioningMedia = !!(
    explicitImage ||
    startImage ||
    endImage ||
    audio ||
    video
  );
  const hasVideoIntent =
    hasVideoKeyword && hasGenerationVerb && !hasDevContext && !hasDiscussionContext;
  const hasConditioningMedia =
    hasExplicitConditioningMedia || (!!lastUserContent.image && hasVideoIntent);

  const shouldGenerate = hasConditioningMedia || hasVideoIntent;
  if (!shouldGenerate) return null;

  const responseFormatRaw = getRequestString(chatRequest, 'response_format');
  const responseFormat = responseFormatRaw === 'b64_json' ? 'b64_json' : 'url';

  // Package A (2026-09-09): this early chat-completion path bypasses triage
  // entirely, so it never benefited from the structured video-attribute
  // extraction — it only ever read EXPLICIT top-level request fields
  // (duration/aspect_ratio/size), never the prompt text itself, and had no
  // audio-requested detection whatsoever. A user typing "generate a 30 second
  // 4K video with a soundtrack" directly in chat got
  // duration/aspectRatio/size all undefined and no audio signal at all. The
  // deterministic extractor below is a FALLBACK, only used per-field when the
  // caller did not already set that field explicitly.
  const explicitDuration = getRequestNumber(chatRequest, 'duration');
  const explicitAspectRatio = getRequestString(chatRequest, 'aspect_ratio');
  const explicitSize = getRequestString(chatRequest, 'size');
  const explicitResolution = getRequestString(chatRequest, 'resolution');
  const explicitGenerateAudioRaw = narrowAs<Record<string, unknown>>(chatRequest).generate_audio;
  const explicitGenerateAudio =
    typeof explicitGenerateAudioRaw === 'boolean' ? explicitGenerateAudioRaw : undefined;
  const extractedSpec =
    explicitDuration === undefined ||
    explicitAspectRatio === undefined ||
    (explicitSize === undefined && explicitResolution === undefined) ||
    explicitGenerateAudio === undefined
      ? extractVideoGenerationSpec(prompt)
      : {};

  return {
    prompt,
    image: explicitImage ?? (hasVideoIntent ? lastUserContent.image : undefined),
    startImage,
    endImage,
    audio,
    video,
    duration: explicitDuration ?? extractedSpec.durationSeconds,
    aspectRatio: explicitAspectRatio ?? extractedSpec.aspectRatio,
    size: explicitSize,
    resolution: explicitResolution ?? (explicitSize ? undefined : extractedSpec.resolution),
    generateAudio: explicitGenerateAudio ?? extractedSpec.requiresAudio,
    n: getRequestNumber(chatRequest, 'n'),
    responseFormat,
  };
}

/**
 * Execute tool calls automatically if present in the response
 */
async function executeToolCallsAutomatically(
  response: ChatResponse,
  chatRequest: ChatRequest | ChatRequestWithMetadata,
  log: Logger,
  organizationId?: string,
  userId?: string
): Promise<ChatResponse> {
  if (!response.choices?.[0]?.message?.tool_calls?.length) {
    return response;
  }

  const toolCalls = response.choices[0].message.tool_calls;

  // A caller that supplies its own `tools` owns the resulting tool_calls: the
  // OpenAI contract says we return them and the caller executes them. Only
  // tools THIS server registered may be auto-executed.
  //
  // This ran ungated on every non-streaming completion, and on failure it
  // overwrote `message.content` with
  //   "Executed 1 tool call(s): 0 succeeded, 1 failed."
  // so a client's own tool call came back as a report that its tool had failed
  // — for a tool this server was never meant to run.
  //
  // Failing closed here is also strictly safer than before: a blocked tool is
  // now never dispatched, rather than dispatched and then refused.
  //
  // SECURITY (S0-07): server ownership is an ALLOWLIST
  // (`isTenantAutoExecutable`, tool-registry.ts), resolved through the
  // registry so an alias cannot bypass it. No provenance is passed: this
  // layer sees the client's request, so every declared tool counts as
  // client-declared.
  const { toolRegistry, isTenantAutoExecutable } = await import('@/core/tools/tool-registry');
  const serverOwnsEveryToolCall =
    toolRegistry.isInitialized() &&
    toolCalls.every((toolCall) => {
      const calledName = toolCall.function?.name ?? '';
      const reg = toolRegistry.get(calledName);
      return reg?.safeForStrategies === true && isTenantAutoExecutable(calledName, reg);
    });
  if (!serverOwnsEveryToolCall) {
    // quorumOnly tools exist so the STRATEGY layer executes them server-side
    // (quorum-approved auto-execution in executeModelWithTools, or the
    // consensus post-aggregation executor). When a strategy fallback (e.g.
    // best_individual without quorum) still carries the call, it must not
    // reach the client as an executable tool_call — the caller would re-run
    // a billable generation outside all server accounting (E2E farol
    // 2026-10-20: this exact leak served a raw media_plan call to the
    // client). Strip those here — the last mile — while leaving genuinely
    // client-owned calls untouched.
    const quorumOnlyNames: string[] = [];
    const remaining = toolCalls.filter((toolCall) => {
      const reg = toolRegistry.isInitialized()
        ? toolRegistry.get(toolCall.function?.name ?? '')
        : undefined;
      const isQuorumOnly =
        reg !== undefined &&
        reg.safeForStrategies !== true &&
        reg.strategyExecutionMode === 'quorumOnly';
      if (isQuorumOnly) quorumOnlyNames.push(toolCall.function?.name ?? '');
      return !isQuorumOnly;
    });
    if (quorumOnlyNames.length > 0) {
      const choice = response.choices[0];
      const note =
        `[ailin] ${quorumOnlyNames.join(', ')} runs server-side only under collective quorum approval; ` +
        'this response did not reach quorum, so the call was NOT executed.';
      const message = choice.message;
      if (!message) return response;
      message.tool_calls = remaining.length > 0 ? remaining : undefined;
      message.content = [
        typeof message.content === 'string' && message.content.trim() ? message.content : null,
        note,
      ]
        .filter((part): part is string => part !== null)
        .join('\n');
      if (remaining.length === 0) choice.finish_reason = 'stop';
      log.info(
        { stripped: quorumOnlyNames, remainingToolCalls: remaining.length },
        'Stripped unexecuted quorumOnly tool call(s) before returning the response to the client'
      );
      return response;
    }
    log.info(
      { toolCallCount: toolCalls.length },
      'Tool calls are client-owned; returning them to the caller unexecuted'
    );
    return response;
  }

  log.info({ toolCallCount: toolCalls.length }, 'Executing tool calls automatically');

  // Multiple tool_calls on one response are independent by the OpenAI
  // tool-calling contract (the model would need a separate turn to see one
  // call's result before issuing a dependent one), so they execute
  // concurrently; each call is caught individually to keep one failure from
  // rejecting its siblings.
  const toolResults: ToolResult[] = await Promise.all(
    toolCalls.map(async (toolCall): Promise<ToolResult> => {
      try {
        return await executeRealTool(toolCall, chatRequest, log, organizationId, userId);
      } catch (error) {
        log.error({ toolCall: toolCall.function.name, error }, 'Tool execution failed');
        return {
          tool_call_id: toolCall.id,
          success: false,
          error: `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    })
  );

  const succeeded = toolResults.filter((result) => result.success);
  const failed = toolResults.filter((result) => !result.success);
  const summaryLines = toolResults.map((result) => {
    const status = result.success ? 'success' : 'error';
    const detail = result.success
      ? typeof result.output === 'string'
        ? result.output
        : JSON.stringify(result.output ?? null)
      : result.error || 'unknown tool execution error';
    return `${result.tool_call_id}: ${status} - ${String(detail).slice(0, 400)}`;
  });

  // Create a response with real tool execution results and output snippets.
  const enhancedResponse: ChatResponse = {
    ...response,
    choices: [
      {
        ...response.choices[0],
        message: {
          ...response.choices[0].message,
          content:
            `Executed ${toolResults.length} tool call(s): ${succeeded.length} succeeded, ${failed.length} failed.\n` +
            summaryLines.join('\n'),
          tool_results: toolResults,
        },
      },
    ],
  };

  return enhancedResponse;
}

function normalizeWorkingDirectory(dir?: string): string {
  if (!dir || typeof dir !== 'string' || dir.trim().length === 0) {
    return path.resolve(process.cwd());
  }
  return path.resolve(dir);
}

/**
 * Safely get a string property from an object
 */
function getStringProperty(obj: unknown, key: string): string | undefined {
  if (typeof obj !== 'object' || obj === null) {
    return undefined;
  }
  const record = obj as Record<string, unknown>;
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function resolveWorkingDirectory(
  chatRequest: ChatRequest | ChatRequestWithMetadata
): string {
  const clientCandidates: Array<string | undefined> = [];

  // Check if it's ChatRequestWithMetadata with direct properties
  if (isChatRequestWithMetadata(chatRequest)) {
    clientCandidates.push(
      chatRequest.working_directory,
      chatRequest.workingDirectory,
      chatRequest.workspace_path,
      chatRequest.metadata?.working_directory,
      chatRequest.metadata?.workingDirectory,
      chatRequest.metadata?.workspace_path
    );
  } else {
    // For ChatRequest, try to access properties safely
    clientCandidates.push(
      getStringProperty(chatRequest, 'working_directory'),
      getStringProperty(chatRequest, 'workingDirectory'),
      getStringProperty(chatRequest, 'workspace_path'),
      getStringProperty(chatRequest, 'project_path')
    );
  }

  const requested = clientCandidates.find(
    (value) => typeof value === 'string' && value.trim().length > 0
  );

  // SECURITY (2026-07-29): `requested` came verbatim from the client request
  // body — the same class of input /v1/tools/* already clamps via
  // clampWorkingDirectory() before touching the filesystem/shell. This
  // function used to resolve it with a bare path.resolve() (normalizeWorkingDirectory
  // below), letting a chat client point any auto-executed tool at an
  // arbitrary absolute path on the host. process.env.AILIN_WORKSPACE_ROOT is
  // operator/environment config — same trust level as TOOLS_BASE_DIR — so it
  // intentionally stays outside the client candidate list and the clamp.
  if (requested) {
    return clampWorkingDirectory(getToolsBaseDir(), requested);
  }

  return normalizeWorkingDirectory(process.env.AILIN_WORKSPACE_ROOT);
}

function resolveProjectId(chatRequest: ChatRequest | ChatRequestWithMetadata): string | undefined {
  const candidates: Array<string | undefined> = [];

  // Check if it's ChatRequestWithMetadata with direct properties
  if (isChatRequestWithMetadata(chatRequest)) {
    candidates.push(
      chatRequest.project_id,
      chatRequest.projectId,
      chatRequest.metadata?.project_id,
      chatRequest.metadata?.projectId
    );
  } else {
    // For ChatRequest, try to access properties safely
    candidates.push(
      getStringProperty(chatRequest, 'project_id'),
      getStringProperty(chatRequest, 'projectId')
    );
  }

  candidates.push(process.env.AILIN_PROJECT_ID);

  const picked = candidates.find((value) => typeof value === 'string' && value.trim().length > 0);
  return picked;
}

function createToolContext(
  chatRequest: ChatRequest | ChatRequestWithMetadata,
  log: Logger,
  organizationId?: string,
  userId?: string
): ToolExecutionContext & { projectId?: string } {
  const workingDirectory = resolveWorkingDirectory(chatRequest);
  const projectId = resolveProjectId(chatRequest);

  // Option B (2026-06-11): give tool handlers a cross-modal CapabilityInvoker so
  // a `generate_video` tool_call can drive video generation. The post-orchestration
  // tool loop has no live OrchestrationContext, so we build a minimal one — the
  // video service only reads qualityTarget/maxCost from it and runs its own model
  // selection. Best-effort: a build failure leaves invoker undefined (tool errors
  // cleanly with "capability not available").
  let invoker: ToolExecutionContext['invoker'];
  try {
    const orchestrationContext = {
      organizationId: organizationId ?? '',
      userId,
      requestId: `tool-${organizationId ?? 'anon'}`,
      models: [],
      taskType: (getTaskType(chatRequest) ?? 'general') as TaskType,
      contextSize: 0,
      qualityTarget: narrowAs<{ quality_target?: number }>(chatRequest).quality_target,
      maxCost: narrowAs<{ max_cost?: number }>(chatRequest).max_cost,
    } as OrchestrationContext;
    invoker = createCapabilityInvoker({
      videoService: new VideoOrchestrationService(),
      context: orchestrationContext,
    });
  } catch (err) {
    log.debug({ err: String(err) }, 'tool-context invoker build failed (non-fatal)');
  }

  return {
    workingDirectory,
    log,
    organizationId,
    userId,
    projectId,
    invoker,
  };
}

function resolvePathWithinWorkspace(workingDirectory: string, targetPath: string): string {
  const normalizedWorkspace = normalizeWorkingDirectory(workingDirectory);
  const normalizedTarget = path.resolve(normalizedWorkspace, targetPath);
  const relative = path.relative(normalizedWorkspace, normalizedTarget);
  const isOutside =
    relative.startsWith('..') ||
    relative.startsWith(`..${path.sep}`) ||
    (relative !== '' && path.isAbsolute(relative));

  if (isOutside) {
    throw new Error('Access denied: file is outside working directory');
  }

  return normalizedTarget;
}

// The unsafe-tool blocklist lives in tool-registry.ts so this post-orchestration
// auto-dispatch (layer 2) and the strategies' own tool loop (layer 1,
// base-strategy.ts `executeModelWithTools`) read the SAME list. Re-exported
// here for existing importers.
export { CHAT_AUTO_EXECUTE_BLOCKED_TOOLS };

/**
 * Execute tool calls with actual tool implementations
 */
export async function executeRealTool(
  toolCall: ToolCall,
  chatRequest: ChatRequest | ChatRequestWithMetadata,
  log: Logger,
  organizationId?: string,
  userId?: string
): Promise<ToolResult> {
  const { name, arguments: args } = toolCall.function;

  log.info({ toolName: name, args }, 'Executing real tool');

  // SECURITY (S0-07): the same allowlist as the server-ownership gate in
  // `executeToolCallsAutomatically` (`isTenantAutoExecutable`,
  // tool-registry.ts), resolved through the registry so an alias of a
  // refused tool cannot slip through. There is no unregistered fallback: a
  // tool the registry does not know (including before it initializes) is
  // refused, never dispatched by name.
  const { toolRegistry, isTenantAutoExecutable } = await import('@/core/tools/tool-registry');
  const registrationForName = toolRegistry.isInitialized() ? toolRegistry.get(name) : undefined;
  if (!isTenantAutoExecutable(name, registrationForName)) {
    log.warn({ toolName: name }, 'Blocked unsafe tool from automatic chat execution');
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: `Tool "${name}" is not permitted for automatic execution via chat completions. Use the /v1/tools/* API (admin/owner) instead.`,
    };
  }

  try {
    const parsedArgs: unknown = JSON.parse(args);
    const context = createToolContext(chatRequest, log, organizationId, userId);

    // executeForStrategy() (not execute()) so a tool registered with
    // safeForStrategies:false is refused here too, using the registry's own
    // live flag as the authoritative source.
    return await toolRegistry.executeForStrategy(
      name,
      narrowAs<Record<string, unknown>>(parsedArgs),
      toolCall.id,
      context
    );
  } catch (error) {
    log.error({ toolName: name, error }, 'Tool execution error');
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Execute write_file tool
 */
async function executeWriteFileTool(
  args: { file_path: string; content: string },
  toolCallId: string,
  context: ToolExecutionContext
): Promise<ToolResult> {
  const { file_path, content } = args;
  const { workingDirectory, log } = context;

  try {
    const fs = await import('fs/promises');
    const normalizedWorkspace = normalizeWorkingDirectory(workingDirectory);
    const fullPath = resolvePathWithinWorkspace(normalizedWorkspace, file_path);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf-8');
    const relativePath = path.relative(normalizedWorkspace, fullPath) || fullPath;

    log.info(
      { file_path: relativePath, contentLength: content.length },
      'File written successfully'
    );

    return {
      tool_call_id: toolCallId,
      success: true,
      output: `File ${relativePath} created successfully with ${content.length} characters`,
      metadata: {
        file_path: relativePath,
        bytes: Buffer.byteLength(content, 'utf-8'),
      },
    };
  } catch (error) {
    log.error({ file_path, error }, 'File write failed');
    return {
      tool_call_id: toolCallId,
      success: false,
      error: `Failed to write file ${file_path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Execute read_file tool
 */
async function executeReadFileTool(
  args: { file_path: string },
  toolCallId: string,
  context: ToolExecutionContext
): Promise<ToolResult> {
  const { file_path } = args;
  const { workingDirectory, log } = context;

  try {
    const fs = await import('fs/promises');
    const normalizedWorkspace = normalizeWorkingDirectory(workingDirectory);
    const fullPath = resolvePathWithinWorkspace(normalizedWorkspace, file_path);
    const content = await fs.readFile(fullPath, 'utf-8');
    const relativePath = path.relative(normalizedWorkspace, fullPath) || fullPath;

    log.info({ file_path: relativePath, contentLength: content.length }, 'File read successfully');

    return {
      tool_call_id: toolCallId,
      success: true,
      output: content,
      metadata: {
        file_path: relativePath,
        bytes: Buffer.byteLength(content, 'utf-8'),
      },
    };
  } catch (error) {
    log.error({ file_path, error }, 'File read failed');
    return {
      tool_call_id: toolCallId,
      success: false,
      error: `Failed to read file ${file_path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// Legacy tool implementations removed in favor of dedicated services

// ─── 01C.1B-R/P — Dry-run fail-closed gate ─────────────────────────────────
//
// Any request carrying `eval.dryRun=true` / `eval.planOnly=true` must either
// (a) short-circuit into a real consensus plan (no provider call), or
// (b) throw an explicit refusal with a stable error code — it must NEVER
// silently fall through to billable orchestration. The class of bug this
// closes: a request with `eval.strategy=consensus` and `eval.dryRun=true`
// but no top-level `strategy` used to reach `single`→anthropic execution.
//
// `applyDryRunFailClosedGate` is the single entry point; a second gate
// (`applyRealBranchApprovedPlanGate`) guards the REAL (dryRun=false) branch
// of a consensus dynamic-plan request when the caller opts in via
// `eval.dynamicPlan=true` — it refuses to reach `orchestrationEngine.execute`
// unless the request carries a plan fingerprint that matches what would
// execute right now.

interface DryRunEvalBag {
  dryRun?: boolean;
  planOnly?: boolean;
  strategy?: string;
  dynamicPlan?: boolean;
  maxJudgeCostUsd?: number;
  requireStrictPlanExecution?: boolean;
  executionParityCheck?: boolean;
  approvedPlanFingerprint?: string;
  approvedExecutionPlanId?: string;
  requirePlanFingerprintMatch?: boolean;
}

function getDryRunEvalBag(chatRequest: ChatRequest): DryRunEvalBag | undefined {
  return (chatRequest as ChatRequest & { eval?: DryRunEvalBag }).eval;
}

function resolveEffectiveStrategy(
  chatRequest: ChatRequest,
  evalBag: DryRunEvalBag | undefined
): string | undefined {
  if (typeof chatRequest.strategy === 'string' && chatRequest.strategy.trim().length > 0) {
    return chatRequest.strategy;
  }
  return typeof evalBag?.strategy === 'string' && evalBag.strategy.trim().length > 0
    ? evalBag.strategy
    : undefined;
}

export type DryRunGateResult =
  | { kind: 'continue'; normalizedRequest: ChatRequest; strategySource?: 'eval_normalized' }
  | { kind: 'short_circuit'; response: ChatResponse; strategySource?: 'eval_normalized' };

/**
 * Build the real consensus plan + its deterministic fingerprint using the
 * SAME recipe everywhere (dry-run capture, executionParityCheck recompute,
 * and the real-branch approved-plan recompute) so an approved fingerprint
 * always compares against a bit-identical recomputation. NEVER touches a
 * provider — `ConsensusPlanDryRunService` is pure planning.
 */
async function computeConsensusPlanAndFingerprint(params: {
  chatRequest: ChatRequest;
  evalBag: DryRunEvalBag | undefined;
  planSource: 'dry_run' | 'runtime_planner';
}): Promise<{ plan: ConsensusExecutionPlan; fingerprint: PlanFingerprintResult }> {
  const { chatRequest, evalBag, planSource } = params;
  // Full in-memory catalog, not a repository query: searchModels carries a
  // recency window (limit on top of ORDER BY created_at DESC) that hid most
  // of the catalog from every consensus pool.
  const pools = await buildConsensusRoleSpecificCandidatePools({
    catalog: { listCatalogModels: getAllCatalogModels },
    maxCostPer1kJudge: evalBag?.maxJudgeCostUsd,
  });

  const plan = await new ConsensusPlanDryRunService().plan({
    chatRequest,
    candidatePool: pools.sharedPool,
    context: { taskType: 'general' },
    roleSpecificCandidatePools: {
      participant: pools.participantPool,
      synthesizer: pools.synthesizerPool,
      judge: pools.judgePool,
      fallback: pools.fallbackPool,
    },
  });

  const fingerprint = computePlanFingerprint(
    {
      plan,
      budget: {},
      strict: evalBag?.requireStrictPlanExecution === true,
      roleSpecificRetrieval: true,
    },
    { planSource }
  );

  return { plan, fingerprint };
}

function buildDryRunShortCircuitResponse(
  requestId: string,
  plan: ConsensusExecutionPlan,
  fingerprint: PlanFingerprintResult
): ChatResponse {
  return {
    id: `chatcmpl-dryrun-${fingerprint.executionPlanId}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'consensus-dry-run',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: `[DRY RUN] consensus plan computed for request ${requestId} — no provider call was made.`,
        },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    ailin_metadata: {
      strategy_used: 'consensus',
      models_used: [],
      model_count: 0,
      execution_time_ms: 0,
      cost_usd: 0,
      cache_hit: false,
      dryRun: true,
      consensusPlan: fingerprint.snapshot,
      executionPlanId: fingerprint.executionPlanId,
      planFingerprint: fingerprint.planFingerprint,
      planSource: fingerprint.planSource,
      plannerVersion: fingerprint.plannerVersion,
      registryScope: fingerprint.registryScope,
      probeScope: fingerprint.probeScope,
      roleSpecificRetrieval: fingerprint.roleSpecificRetrieval,
    },
  };
}

function buildParityShortCircuitResponse(
  requestId: string,
  plan: ConsensusExecutionPlan,
  fingerprint: PlanFingerprintResult,
  approvedPlanFingerprint: string
): ChatResponse {
  const judgeModelId = plan.judge?.model.id ?? null;
  const synthesizerModelId = plan.synthesizer?.model.id ?? null;
  return {
    id: `chatcmpl-parity-${fingerprint.executionPlanId}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'consensus-dry-run',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: `[EXECUTION PARITY CHECK] request ${requestId} — approved plan fingerprint matched, no provider call was made.`,
        },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    ailin_metadata: {
      strategy_used: 'consensus',
      models_used: [],
      model_count: 0,
      execution_time_ms: 0,
      cost_usd: 0,
      cache_hit: false,
      dryRun: true,
      executionParityCheck: true,
      planFingerprintMatched: true,
      approvedPlanFingerprint,
      wouldExecutePlanFingerprint: fingerprint.planFingerprint,
      plannedJudgeModelId: judgeModelId,
      wouldExecuteJudgeModelId: judgeModelId,
      plannedSynthesizerModelId: synthesizerModelId,
      wouldExecuteSynthesizerModelId: synthesizerModelId,
      executionPlanId: fingerprint.executionPlanId,
      planFingerprint: fingerprint.planFingerprint,
    },
  };
}

/**
 * Fail-closed gate for `eval.dryRun=true` / `eval.planOnly=true` consensus
 * requests. On the dry-run branch only, normalizes `eval.strategy` onto the
 * top-level `strategy` field when the caller omitted it; executing requests
 * keep the top-level strategy the route gates evaluated.
 */
export async function applyDryRunFailClosedGate(params: {
  chatRequest: ChatRequest;
  requestId: string;
  log: Logger;
}): Promise<DryRunGateResult> {
  const { chatRequest, requestId } = params;
  const evalBag = getDryRunEvalBag(chatRequest);

  const topLevelStrategy =
    typeof chatRequest.strategy === 'string' && chatRequest.strategy.trim().length > 0
      ? chatRequest.strategy
      : undefined;
  const evalStrategy =
    typeof evalBag?.strategy === 'string' && evalBag.strategy.trim().length > 0
      ? evalBag.strategy
      : undefined;
  const dryRunRequested = evalBag?.dryRun === true || evalBag?.planOnly === true;
  if (!dryRunRequested) {
    // SECURITY: an executing request runs ONLY the top-level `strategy` —
    // the one every admission gate (governance, target policy, family gate,
    // billing cell, wallet hold) evaluated in the route. Promoting
    // `eval.strategy` here, after those gates, let a client run a strategy
    // none of them saw.
    // Same reason for `consensusPlan`: it has no server-side writer, so on an
    // executing request it can only be a client-chosen voter roster.
    if ('consensusPlan' in chatRequest) {
      const { consensusPlan: _clientPlan, ...withoutPlan } = chatRequest as ChatRequest & {
        consensusPlan?: unknown;
      };
      return { kind: 'continue', normalizedRequest: withoutPlan, strategySource: undefined };
    }
    return { kind: 'continue', normalizedRequest: chatRequest, strategySource: undefined };
  }

  // Dry-run only (no provider call ever happens on this branch): the plan
  // may be addressed through `eval.strategy`.
  const strategySource: 'eval_normalized' | undefined =
    !topLevelStrategy && evalStrategy ? 'eval_normalized' : undefined;
  const normalizedRequest: ChatRequest =
    strategySource === 'eval_normalized'
      ? ({ ...chatRequest, strategy: evalStrategy } as ChatRequest)
      : chatRequest;

  const effectiveStrategy = resolveEffectiveStrategy(normalizedRequest, evalBag);
  if (!effectiveStrategy) {
    throw new DryRunGateError(
      'dry-run request requires a strategy (top-level `strategy` or `eval.strategy`)',
      422,
      'DRY_RUN_STRATEGY_REQUIRED'
    );
  }
  if (effectiveStrategy !== 'consensus') {
    throw new DryRunGateError(
      `dry-run is only supported for strategy=consensus (got "${effectiveStrategy}")`,
      422,
      'DRY_RUN_UNSUPPORTED_FOR_REQUEST_SHAPE'
    );
  }
  if (process.env.ENABLE_CONSENSUS_PLAN_DRY_RUN !== 'true') {
    throw new DryRunGateError(
      'consensus dry-run is not enabled in this runtime (ENABLE_CONSENSUS_PLAN_DRY_RUN must be the literal string "true")',
      409,
      'DRY_RUN_NOT_ENABLED_IN_RUNTIME'
    );
  }

  const { plan, fingerprint } = await computeConsensusPlanAndFingerprint({
    chatRequest: normalizedRequest,
    evalBag,
    planSource: 'dry_run',
  });

  if (evalBag?.executionParityCheck === true) {
    const requirePlanFingerprintMatch = evalBag.requirePlanFingerprintMatch === true;
    const approvedPlanFingerprint = evalBag.approvedPlanFingerprint;

    if (requirePlanFingerprintMatch) {
      if (!approvedPlanFingerprint) {
        throw new DryRunGateError(
          'executionParityCheck with requirePlanFingerprintMatch=true requires eval.approvedPlanFingerprint',
          422,
          'APPROVED_PLAN_REQUIRED'
        );
      }
      if (approvedPlanFingerprint !== fingerprint.planFingerprint) {
        throw new DryRunGateError(
          'approved plan fingerprint does not match the recomputed plan',
          409,
          'PLAN_EXECUTION_PARITY_FAILED'
        );
      }
    }

    const response = buildParityShortCircuitResponse(
      requestId,
      plan,
      fingerprint,
      approvedPlanFingerprint ?? fingerprint.planFingerprint
    );
    return { kind: 'short_circuit', response, strategySource };
  }

  const response = buildDryRunShortCircuitResponse(requestId, plan, fingerprint);
  return { kind: 'short_circuit', response, strategySource };
}

/**
 * Real-branch (dryRun=false) approved-plan gate. Scoped to requests that
 * explicitly opt in via `eval.dynamicPlan=true` on strategy=consensus —
 * a no-op (single boolean/env check) for every other request, so normal
 * traffic pays nothing. When active, refuses to let the request reach
 * `orchestrationEngine.execute` unless it carries an `approvedPlanFingerprint`
 * that matches the plan that would execute right now.
 */
async function applyRealBranchApprovedPlanGate(params: {
  chatRequest: ChatRequest;
  requestId: string;
  log: Logger;
}): Promise<void> {
  const { chatRequest } = params;
  const evalBag = getDryRunEvalBag(chatRequest);
  if (evalBag?.dynamicPlan !== true) return;
  if (process.env.ENABLE_CONSENSUS_DYNAMIC_PLAN !== 'true') return;

  const effectiveStrategy = resolveEffectiveStrategy(chatRequest, evalBag);
  if (effectiveStrategy !== 'consensus') return;

  const mustHaveApprovedPlan =
    process.env.EVAL_REQUIRE_APPROVED_PLAN === 'true' ||
    evalBag.requirePlanFingerprintMatch === true;
  if (!mustHaveApprovedPlan) return;

  const approvedPlanFingerprint = evalBag.approvedPlanFingerprint;
  if (!approvedPlanFingerprint) {
    throw new DryRunGateError(
      'consensus dynamic-plan execution requires eval.approvedPlanFingerprint from a prior dry-run',
      422,
      'APPROVED_PLAN_REQUIRED'
    );
  }

  const { fingerprint } = await computeConsensusPlanAndFingerprint({
    chatRequest,
    evalBag,
    planSource: 'runtime_planner',
  });

  if (approvedPlanFingerprint !== fingerprint.planFingerprint) {
    throw new DryRunGateError(
      'approved plan fingerprint does not match the plan that would execute now',
      409,
      'PLAN_EXECUTION_PARITY_FAILED'
    );
  }
}

/**
 * Public entry point. Thin wrapper around {@link processChatRequestImpl} that
 * stages a broadcast trace envelope (F1 / ADR-017) into the outbox once the
 * completion is assembled — covering ALL terminal paths (video, cache hit,
 * orchestration) with a single hook instead of one emit per `return`.
 *
 * The emit is strictly fire-and-forget: `emitBroadcastTrace` never throws and
 * is not awaited on the user's critical path, so it cannot affect latency,
 * success, or the response body. It is also a no-op unless
 * `BROADCAST_FEATURE_ENABLED` is set, so the default build pays nothing.
 */
export async function processChatRequest(
  params: ProcessChatRequestParams
): Promise<ProcessChatResult> {
  const startedAt = new Date();
  const result = await processChatRequestImpl(params);
  // Single choke point for every terminal path of a chat request — orchestration,
  // video, and semantic-cache replay alike. The cache-hit return replays stored
  // content verbatim, so this is also what cleans entries poisoned before the fix.
  result.response = normalizeOutboundResponse(result.response);
  // Fire-and-forget. Synchronous in the sense that `emitBroadcastTrace`
  // returns immediately (it does its own async staging internally and
  // swallows every error). Do NOT await — the response must not wait on it.
  emitBroadcastTrace({
    chatRequest: params.chatRequest,
    chatResponse: result.response,
    requestId: params.requestId,
    organizationId: params.organizationId,
    userId: params.userId,
    startedAt,
    endedAt: new Date(),
  });
  return result;
}

async function processChatRequestImpl({
  chatRequest,
  orchestrationEngine,
  organizationId,
  userId,
  requestId,
  log,
  billingOrganizationId,
  walletHoldId,
  disableVideoEarlyPath,
  identity,
  preserveInternalIdentity,
}: ProcessChatRequestParams): Promise<ProcessChatResult> {
  const requestLogger = getRequestLogger();
  const cacheService = getCacheService();

  // 01C.1B-R — fail-closed dry-run gate. Runs BEFORE any cache/orchestration
  // setup: a dryRun/planOnly request either short-circuits here (no provider
  // call, ever) or throws an explicit refusal. Cheap no-op for the
  // overwhelming majority of requests (no eval.dryRun/planOnly signal).
  const dryRunGateResult = await applyDryRunFailClosedGate({
    chatRequest: narrowAs<ChatRequest>(chatRequest),
    requestId,
    log,
  });
  if (dryRunGateResult.kind === 'short_circuit') {
    return { response: dryRunGateResult.response, fromCache: false };
  }

  // Enhance request with automatic tool usage if appropriate
  let enhancedRequest = enhanceRequestWithTools(dryRunGateResult.normalizedRequest);

  // Native RAG (P5): if the request carries `rag_config`, retrieve relevant
  // chunks from the named vector stores (scoped to this org) and inject a
  // grounding context message BEFORE the conversation. The injected request
  // then flows through cache + orchestration unchanged. Fail-soft: a retrieval
  // failure leaves the request untouched and `ragRetrieval` null.
  const { request: ragRequest, retrieval: ragRetrieval } = await retrieveRagContext({
    chatRequest: enhancedRequest,
    organizationId,
    log,
  });
  enhancedRequest = ragRequest;

  // Captured BEFORE orchestration runs: the engine deletes request.model from
  // the request it executes, and branding decisions below need the pin after
  // the fact (explicit user selection keeps its real model name — see
  // applyBranding's BrandingOptions).
  const brandingOptions: BrandingOptions = {
    explicitModel: getPinnedModelId(enhancedRequest) ?? undefined,
    preserveInternalIdentity: preserveInternalIdentity === true,
  };

  // Route direct video generation intents through the video capability path.
  const videoIntent = disableVideoEarlyPath ? null : detectVideoGenerationIntent(enhancedRequest);
  if (videoIntent && !enhancedRequest.stream) {
    log.info({ requestId }, 'Video generation intent detected in chat request');

    const strategyRequested = resolveCanonicalStrategyValue(
      enhancedRequest.strategy ?? null,
      'dynamic'
    );
    const allowFallbackRaw = narrowAs<Record<string, unknown>>(enhancedRequest).allow_fallback;
    const allowFallback =
      typeof allowFallbackRaw === 'boolean'
        ? allowFallbackRaw
        : typeof allowFallbackRaw === 'string'
          ? allowFallbackRaw.toLowerCase() !== 'false'
          : true;
    const videoService = new VideoOrchestrationService();
    const videoResult = await videoService.generateVideo({
      ...videoIntent,
      strategy: strategyRequested,
      allowFallback,
      userContext: {
        organizationId,
        userId,
        requestId,
        models: [],
        taskType: getTaskType(enhancedRequest) || 'general',
        contextSize: 0,
        maxCost: enhancedRequest.max_cost,
        qualityTarget: enhancedRequest.quality_target,
      },
      requestId,
    });
    const attemptedModels =
      videoResult.attempts && videoResult.attempts.length > 0
        ? Array.from(new Set(videoResult.attempts.map((attempt) => attempt.model)))
        : [videoResult.modelUsed];
    // Attribution fix (2026-07-04, c3-v4 defect A): report the REQUESTED
    // strategy, not videoResult.strategyUsed — the modality layer's
    // normalizeStrategy() collapses every non-modality strategy name
    // ('hybrid', 'war-room', 'consensus', …) to 'dynamic', which relabeled 28
    // distinct benchmark arms as a single fake 'dynamic' strategy in the
    // persisted data. The modality-internal strategy remains visible in the
    // video path's own logs; the caller-facing metadata must keep the arm.
    const resolvedStrategy = strategyRequested;

    const payload = {
      object: 'video.list',
      created: Math.floor(Date.now() / 1000),
      data: videoResult.videos,
      provider: videoResult.provider,
      model: videoResult.modelUsed,
    };

    let response: ChatResponse = {
      id: `chatcmpl-${requestId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: videoResult.modelUsed,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: JSON.stringify(payload),
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      },
      ailin_metadata: {
        strategy_used: resolvedStrategy,
        models_used: attemptedModels,
        model_count: attemptedModels.length,
        execution_time_ms: videoResult.durationMs,
        // Reported cost ONLY: `totalCostOverride: 0` below (what the wallet
        // actually debits) is a SEPARATE literal and is never touched by this
        // flag — see isMediaCostNullOnUnknownEnabled's doc comment. Default
        // (flag off) keeps this exact `0`, byte-for-byte.
        cost_usd: isMediaCostNullOnUnknownEnabled() ? null : 0,
        resolved_strategy: resolvedStrategy,
        resolved_model: videoResult.modelUsed,
        final_decider_model_id: videoResult.modelUsed,
        final_decider_model_name: videoResult.modelUsed,
        final_decider_role: 'video_generation',
        fallback_chain: attemptedModels,
        provider: videoResult.provider,
        cache_hit: false,
      },
    };

    response = applyBranding(response, brandingOptions);
    response = ensureResponseUsage(response);

    // A video was generated, but this path charges zero (`cost_usd: 0` and
    // `totalCostOverride: 0` below). Count it so the gap is visible.
    recordMediaUnbilled({ path: 'chat_video_early', modality: 'video' });

    // Fire-and-forget: telemetry, not billing — nothing reads the result.
    trackChatUsage({
      organizationId,
      userId,
      requestId,
      request: enhancedRequest,
      billingOrganizationId,
      // Zero-cost path: threading the hold makes debitChatRequest RELEASE the
      // gate's reservation immediately (charge 0) instead of leaving it eating
      // available balance until the family TTL.
      holdId: walletHoldId,
      cacheHit: false,
      totalCostOverride: 0,
      totalTokensOverride: 0,
    }).catch((error: unknown) => {
      log.error({ error }, 'Failed to track chat usage');
    });

    return {
      response,
      fromCache: false,
    };
  }

  // Check cache first (non-streaming only)
  const cacheResult = await cacheService.get(enhancedRequest, { organizationId });

  if (cacheResult.hit && cacheResult.data) {
    log.info(
      {
        cacheHit: true,
        cacheLayer: cacheResult.layer,
        latency: cacheResult.latency,
      },
      'Cache HIT - returning cached response'
    );

    // Add cache metadata
    const rawMetadata = cacheResult.data.ailin_metadata;
    // Cached responses only carry the rich `AilinMetadata` shape (chunk-type
    // variants are SSE-only and never cached). Narrow via type discriminator:
    // chunk variants have `.type`, AilinMetadata does not.
    const existingMetadata = rawMetadata && !('type' in rawMetadata) ? rawMetadata : undefined;
    const requestedCanonicalStrategy = resolveCanonicalStrategyValue(
      typeof enhancedRequest.strategy === 'string' ? enhancedRequest.strategy : undefined
    );
    const fallbackResolvedModel =
      typeof cacheResult.data.model === 'string' && cacheResult.data.model.length > 0
        ? cacheResult.data.model
        : undefined;

    let cachedResponse: ChatResponse = {
      ...cacheResult.data,
      ailin_metadata: existingMetadata
        ? ({
            ...existingMetadata,
            resolved_strategy: resolveCanonicalStrategyValue(
              typeof existingMetadata.resolved_strategy === 'string'
                ? existingMetadata.resolved_strategy
                : requestedCanonicalStrategy,
              requestedCanonicalStrategy
            ),
            resolved_model:
              typeof existingMetadata.resolved_model === 'string' &&
              existingMetadata.resolved_model.length > 0
                ? existingMetadata.resolved_model
                : fallbackResolvedModel,
            final_decider_model_id:
              typeof existingMetadata.final_decider_model_id === 'string' &&
              existingMetadata.final_decider_model_id.length > 0
                ? existingMetadata.final_decider_model_id
                : fallbackResolvedModel,
            final_decider_model_name:
              typeof existingMetadata.final_decider_model_name === 'string' &&
              existingMetadata.final_decider_model_name.length > 0
                ? existingMetadata.final_decider_model_name
                : fallbackResolvedModel,
            final_decider_role:
              typeof existingMetadata.final_decider_role === 'string' &&
              existingMetadata.final_decider_role.length > 0
                ? existingMetadata.final_decider_role
                : 'cache',
            fallback_chain:
              Array.isArray(existingMetadata.fallback_chain) &&
              existingMetadata.fallback_chain.length > 0
                ? existingMetadata.fallback_chain
                : fallbackResolvedModel
                  ? [fallbackResolvedModel]
                  : [],
            cache_hit: true,
            // Native RAG (P5): re-attach the freshly-retrieved provenance. The
            // injected context is part of the cache key, so a hit used the same
            // retrieved chunks — surface them for consistency with the miss path.
            ...(ragRetrieval ? { retrieval: ragRetrieval } : {}),
            // Store cache-specific fields in _internal to maintain type safety
            _internal: {
              ...(existingMetadata._internal || {}),
              cache_layer: cacheResult.layer,
              cache_latency: cacheResult.latency,
            },
          } satisfies AilinMetadata)
        : {
            // If no existing metadata, create minimal required fields
            strategy_used: 'cache',
            models_used: [],
            model_count: 0,
            execution_time_ms: 0,
            cost_usd: 0,
            resolved_strategy: requestedCanonicalStrategy,
            resolved_model: fallbackResolvedModel,
            final_decider_model_id: fallbackResolvedModel,
            final_decider_model_name: fallbackResolvedModel,
            final_decider_role: 'cache',
            fallback_chain: fallbackResolvedModel ? [fallbackResolvedModel] : [],
            cache_hit: true,
            ...(ragRetrieval ? { retrieval: ragRetrieval } : {}),
            _internal: {
              cache_layer: cacheResult.layer,
              cache_latency: cacheResult.latency,
            },
          },
    };

    // Apply branding (if configured)
    cachedResponse = applyBranding(cachedResponse, brandingOptions);
    cachedResponse = ensureResponseUsage(cachedResponse);

    // Fire-and-forget: telemetry, not billing — nothing reads the result.
    trackChatUsage({
      organizationId,
      userId,
      requestId,
      request: enhancedRequest,
      billingOrganizationId,
      // Zero-cost path (served from cache): release the gate's reservation now
      // rather than at the TTL — see the video branch above for the rationale.
      holdId: walletHoldId,
      cacheHit: true,
      totalCostOverride: 0,
      totalTokensOverride: 0,
    }).catch((error: unknown) => {
      log.error({ error }, 'Failed to track chat usage');
    });

    return {
      response: cachedResponse,
      fromCache: true,
      cacheLayer: cacheResult.layer,
      cacheLatency: cacheResult.latency,
    };
  }

  // Cache MISS - execute orchestration
  log.debug('Cache MISS - executing orchestration');

  // 01C.1B-P2 — real-branch approved-plan gate. No-op unless the request
  // opted into `eval.dynamicPlan=true` on strategy=consensus; see docblock.
  await applyRealBranchApprovedPlanGate({
    chatRequest: narrowAs<ChatRequest>(enhancedRequest),
    requestId,
    log,
  });

  const result = await orchestrationEngine.execute(enhancedRequest, organizationId, userId);
  const requestedCanonicalStrategy = resolveCanonicalStrategyValue(
    typeof enhancedRequest.strategy === 'string' ? enhancedRequest.strategy : undefined
  );
  const resolvedModelFromResult =
    typeof result.metadata?.resolved_model === 'string'
      ? result.metadata.resolved_model
      : typeof result.finalResponse.model === 'string'
        ? result.finalResponse.model
        : undefined;
  const finalDeciderModelId =
    typeof result.metadata?.final_decider_model_id === 'string'
      ? result.metadata.final_decider_model_id
      : resolvedModelFromResult;
  const finalDeciderModelName =
    typeof result.metadata?.final_decider_model_name === 'string'
      ? result.metadata.final_decider_model_name
      : resolvedModelFromResult;
  const finalDeciderRole =
    typeof result.metadata?.final_decider_role === 'string'
      ? result.metadata.final_decider_role
      : undefined;

  // ── Provider/model substitution visibility ────────────────────────────────
  // Measured blind spot: a circuit breaker opening for a whole provider made
  // traffic fall through to a different provider, and the response reported
  // `degraded: false` with nothing anywhere saying so — a caller who pinned one
  // vendor received another with no way to tell. The facts existed at three
  // separate layers (ModelOperability.resolvedProvider, CandidateAttempt[], a
  // `model.retry_provider` span attribute); none of them reached here, and
  // `ModelExecution` carried no provider at all until this change.
  //
  // `degraded` is deliberately NOT overloaded: it means "the [DEGRADED]
  // placeholder was returned", two readers key off exactly that, and a response
  // served by a substitute is a real answer. The substitution gets its own
  // fields instead.
  const substitution = detectModelSubstitution({
    request: enhancedRequest,
    resolvedModel: resolvedModelFromResult,
    modelsUsed: result.modelsUsed,
  });
  assertStrictModelHonoured(enhancedRequest, substitution, resolvedModelFromResult);
  if (substitution.substituted) {
    log.warn(
      {
        requestId,
        requestedModel: substitution.requestedModel,
        servedModel: resolvedModelFromResult ?? null,
        servedProvider: substitution.servedProvider ?? null,
      },
      'Pinned model was substituted: a different model served the request'
    );
    try {
      modelSubstitutionTotal.inc({
        strategy: result.strategyUsed ?? 'unknown',
        served_provider: substitution.servedProvider ?? 'unknown',
      });
    } catch {
      /* metrics must never break a response */
    }
  }

  // Add Ailin metadata to response
  let response: ChatResponse = {
    ...result.finalResponse,
    ailin_metadata: {
      strategy_used: result.strategyUsed,
      models_used: result.modelsUsed.map((m) => m.modelName),
      // As-served roster (A10c item 6), stamped by the engine on
      // result.metadata.models_served and projected here so the buffered
      // wire carries the same field the streaming final chunk already does.
      // Redacted by applyBranding under hideModels like models_used.
      models_served: modelsServedNames(result.metadata?.models_served),
      model_count: result.modelsUsed.length,
      execution_time_ms: result.totalDuration,
      cost_usd: result.totalCost,
      resolved_strategy: resolveCanonicalStrategyValue(
        typeof result.metadata?.resolved_strategy === 'string'
          ? result.metadata.resolved_strategy
          : undefined,
        requestedCanonicalStrategy
      ),
      resolved_model: resolvedModelFromResult,
      final_decider_model_id: finalDeciderModelId,
      final_decider_model_name: finalDeciderModelName,
      final_decider_role: finalDeciderRole,
      fallback_chain: Array.isArray(result.metadata?.fallback_chain)
        ? (result.metadata.fallback_chain.filter(
            (entry): entry is string => typeof entry === 'string'
          ) as string[])
        : resolvedModelFromResult
          ? [resolvedModelFromResult]
          : undefined,
      quality_score: result.qualityScore,
      cache_hit: result.metadata?.cacheHit === true,
      degraded: result.metadata?.degraded === true,
      degraded_reason:
        typeof result.metadata?.degraded_reason === 'string'
          ? result.metadata.degraded_reason
          : undefined,
      requested_model: substitution.requestedModel ?? undefined,
      model_substituted: substitution.substituted || undefined,
      substituted_provider: substitution.substituted
        ? (substitution.servedProvider ?? undefined)
        : undefined,
      // ── Per-subcall decomposition for benchmark auditability ──────
      // Each entry = one model execution within the strategy pipeline.
      // Enables: cost decomposition, latency decomposition, role tracking,
      // routing auditability, and composition analysis. With
      // include_subcall_content, also the full intra-collective transcript
      // (each voter/coordinator's actual output + extracted reasoning).
      subcalls: mapSubcallEntries(
        result.modelsUsed,
        enhancedRequest.include_subcall_content === true
      ),
      decision_source:
        typeof result.metadata?.decision_source === 'string'
          ? result.metadata.decision_source
          : null,
      // ── Best-of-N observability (#2, H-A adjudication) ──────
      // Surface HOW the collective picked its final answer (synthesis /
      // best_individual_fallback / verified_individual / agreement_individual)
      // and the checker telemetry, so benchmark rows are analyzable post-hoc
      // without the intra-collective transcript. Absent for single-model runs.
      aggregation_method: resolveAggregationMethod(result.metadata),
      // Synthesizer-failed recovery (2026-11): the engine served ONE
      // participant's answer; say so instead of a bare collective
      // strategy_used with degraded: false.
      ...projectAnswerRecovery(result.metadata),
      verification: (() => {
        const artifacts = result.metadata?.consensusArtifacts as
          | {
              verification?: {
                decision: string;
                method: string;
                confidence: number;
                verifiedCount: number;
                totalCount: number;
                verifiedModelId?: string;
                source?: string;
              };
            }
          | undefined;
        const v = artifacts?.verification;
        return v
          ? {
              decision: v.decision,
              method: v.method,
              confidence: v.confidence,
              verified_count: v.verifiedCount,
              total_count: v.totalCount,
              verified_model_id: v.verifiedModelId ?? null,
              // D-15: distinguishes WEAK self-consistency verification from an
              // objective external spec in benchmark rows; absent on legacy rows.
              source: v.source ?? null,
            }
          : undefined;
      })(),
      // ── Cost decomposition for auditability (cost-integrity fix) ──────
      // `cost_usd` above is the request total (strategy model executions —
      // including the consensus synthesizer — plus triage + judge). Surface
      // the engine's `cost_breakdown` line items (triage_cost_usd /
      // judge_cost_usd) so external consumers can verify the total is fully
      // accounted and reproduce the C3 quality-vs-cost comparison. Internal
      // accounting (result.totalCost) is what the experiment-runner reads;
      // this just makes the same numbers falsifiable from the HTTP response.
      ...(typeof result.metadata?.cost_breakdown === 'object' &&
      result.metadata?.cost_breakdown !== null
        ? { cost_breakdown: result.metadata.cost_breakdown }
        : {}),
      ...(Array.isArray(result.metadata?.reasoning_traces) &&
      result.metadata.reasoning_traces.length > 0
        ? { reasoning_traces: result.metadata.reasoning_traces }
        : {}),
      // ── Native RAG (P5) retrieval provenance: injected chunks, store/file, score,
      // queried store IDs. Then the decision id and the objective verifiers (R2-04).
      ...(ragRetrieval ? { retrieval: ragRetrieval } : {}),
      ...responseLearningFields(result, enhancedRequest),
      // ── Multi-stage media artifacts (multimodal triage composition) ──
      // Non-textual outputs (image/video/audio) from media-generation
      // stages of a multi-stage plan. Additive — choices[].message.content
      // is unaffected either way.
      ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
      // ── Collective-strategy tool-call artifacts (PR3a) ─────────────────
      // Media/document artifacts a participant model's tool calls produced
      // during a collective strategy's execution (mergeArtifacts() over the
      // ModelExecutions that contributed to finalResponse). Separate field
      // from `artifacts` above — different shape, different pipeline; see
      // OrchestrationResult.toolArtifacts / AilinMetadata.tool_artifacts.
      ...(result.toolArtifacts?.length ? { tool_artifacts: result.toolArtifacts } : {}),
    },
  };

  // ── Proactive structured extras (text-response table→chart, code→file,
  // prose/data→document) ──────────────────────────────────────────────────
  // See proactive-structured-extras.ts (table→chart), proactive-code-file-
  // extra.ts (code→file), and proactive-document-extra.ts (prose/data→
  // document) for the full trigger designs. Safe to run unconditionally on
  // every non-streaming response: each is a scan of the ALREADY-FINISHED
  // text (no model call), and each is a no-op on the overwhelming majority
  // of responses. Each is independently wrapped in try/catch and gated by
  // its own explicit kill switch — a bug in any one of them must never break
  // an otherwise-successful response or take the others down with it.
  //
  // Skip condition (checked before EACH of the three): this turn already
  // produced a real file/document artifact (a dedicated file_generation/
  // code_file_generation triage stage, or a tool call's own document
  // artifact) — a second, redundant extra for the same underlying data
  // would be noise, not help. Recomputed before the code→file and
  // prose/data→document checks (not just once up front) so that if the
  // table→chart extra or the code→file extra itself just added a
  // tool_artifacts entry, the LATER checks see it too — at most one of
  // {code→file, prose/data→document} ever fires for a single response
  // (code→file takes priority: a concrete code deliverable is a less
  // ambiguous signal than the fuzzier "this looks like a report/record
  // list" heuristic). The table→chart extra is exempt from that mutual
  // exclusion — it produces an `image` artifact, not `document`/`file`, so
  // a response can legitimately get BOTH a chart AND a file/document extra
  // (e.g. a report that also contains a comparison table).
  const hasExplicitOrProactiveDocumentArtifact = (): boolean => {
    const existingMetadata = response.ailin_metadata;
    const existingToolArtifacts =
      existingMetadata && !('type' in existingMetadata) ? existingMetadata.tool_artifacts : undefined;
    return (
      (result.artifacts ?? []).some((artifact) => artifact.modality === 'file') ||
      (existingToolArtifacts ?? []).some(
        (artifact) => artifact.type === 'document' || artifact.type === 'file'
      )
    );
  };
  const appendProactiveToolArtifact = (artifact: ArtifactRef): void => {
    const existingMetadata = response.ailin_metadata;
    if (!existingMetadata || 'type' in existingMetadata) return;
    existingMetadata.tool_artifacts = [...(existingMetadata.tool_artifacts ?? []), artifact];
  };
  const proactiveResponseFinishReason = response.choices?.[0]?.finish_reason;

  if (process.env.STRUCTURED_EXTRAS_TABLE_CHART_ENABLED !== 'false') {
    try {
      if (!hasExplicitOrProactiveDocumentArtifact()) {
        const chartArtifact = buildProactiveTableChartArtifact(safeResponseContent(response));
        if (chartArtifact) appendProactiveToolArtifact(chartArtifact);
      }
    } catch (error) {
      log.warn({ error }, 'Proactive table-chart detection failed (non-fatal)');
    }
  }

  if (process.env.STRUCTURED_EXTRAS_CODE_FILE_ENABLED !== 'false') {
    try {
      if (!hasExplicitOrProactiveDocumentArtifact()) {
        const codeFileArtifact = await buildProactiveCodeFileArtifact(
          safeResponseContent(response),
          proactiveResponseFinishReason
        );
        if (codeFileArtifact) appendProactiveToolArtifact(codeFileArtifact);
      }
    } catch (error) {
      log.warn({ error }, 'Proactive code-file detection failed (non-fatal)');
    }
  }

  if (process.env.STRUCTURED_EXTRAS_DOCUMENT_ENABLED !== 'false') {
    try {
      if (!hasExplicitOrProactiveDocumentArtifact()) {
        const documentArtifact = await buildProactiveDocumentArtifact(
          safeResponseContent(response),
          proactiveResponseFinishReason
        );
        if (documentArtifact) appendProactiveToolArtifact(documentArtifact);
      }
    } catch (error) {
      log.warn({ error }, 'Proactive document/CSV detection failed (non-fatal)');
    }
  }

  // Apply branding (if configured)
  response = applyBranding(response, brandingOptions);
  response = ensureResponseUsage(response);

  // 🚨 NEW: Execute tool calls automatically if present
  response = await executeToolCallsAutomatically(
    response,
    enhancedRequest,
    log,
    organizationId,
    userId
  );
  response = ensureResponseUsage(response);

  // 🚨 CRITICAL: Auto-feedback integration for continuous learning across ALL  models
  try {
    const { getModelPerformanceTracker } = await import('./model-performance-tracker.js');
    const performanceTracker = getModelPerformanceTracker();

    // Track performance for each model used (could be multiple in parallel strategy).
    // LAT-7 (2026-06-11): analytics writes, not billing — previously awaited
    // SERIALLY (one DB round-trip per model) on the response path. Run them
    // concurrently and never block the response on them.
    void Promise.allSettled(
      result.modelsUsed.map((modelExecution) => {
        const taskType = getTaskType(enhancedRequest);

        const performanceUpdate: {
          modelId: string;
          taskType?: TaskType;
          responseTime: number;
          cost: number;
          qualityScore: number;
          success: boolean;
        } = {
          modelId: modelExecution.modelName,
          responseTime:
            modelExecution.durationMs || result.totalDuration / result.modelsUsed.length,
          cost: modelExecution.cost,
          qualityScore: result.qualityScore || 0.7,
          success: modelExecution.success !== false, // Default to success unless explicitly failed
        };
        if (taskType) {
          performanceUpdate.taskType = taskType;
        }

        log.debug(
          {
            modelId: modelExecution.modelName,
            taskType,
            responseTime: modelExecution.durationMs,
            cost: modelExecution.cost,
            qualityScore: result.qualityScore,
            success: modelExecution.success,
          },
          '✅ Auto-feedback recorded - continuous learning for ALL  models'
        );

        return performanceTracker.trackRequest(performanceUpdate);
      })
    ).then((settled) => {
      const failed = settled.filter((s) => s.status === 'rejected').length;
      if (failed > 0) {
        log.warn(
          { failed, total: settled.length },
          'Some performance-tracker writes failed (non-blocking)'
        );
      }
    });

    log.info(
      {
        modelsTracked: result.modelsUsed.length,
        taskType: getTaskType(chatRequest) || 'chat',
        totalCost: result.totalCost,
        qualityScore: result.qualityScore,
        continuousLearning: true, // ✅ System is learning from every request
      },
      '✅ Continuous learning updated for ALL models used in orchestration'
    );
  } catch (feedbackError) {
    // Don't fail the request if feedback fails - learning is best effort
    log.warn(
      {
        error: feedbackError,
        requestId,
      },
      'Auto-feedback recording failed, but request succeeded - learning continues'
    );
  }

  log.info(
    {
      strategy: result.strategyUsed,
      modelsUsed: result.modelsUsed.length,
      cost: result.totalCost,
      duration: result.totalDuration,
      continuousLearningEnabled: true, // ✅ Indicates system is learning
    },
    'Chat completion successful with continuous learning'
  );

  // Cache response asynchronously (non-blocking).
  cacheService.set(enhancedRequest, response, { organizationId }).catch((error: unknown) => {
    log.error({ error }, 'Failed to cache response');
  });

  // Log to database asynchronously (non-blocking)
  requestLogger
    .logOrchestration(result, organizationId, userId, '/v1/chat/completions', 'POST', chatRequest, identity)
    .catch((error: unknown) => {
      log.error({ error }, 'Failed to log request to database');
    });

  // Telemetry/quota counting, not billing (see debitTierRequest for the
  // financial ledger, which stays synchronous). Same fire-and-forget pattern
  // as cacheService.set/requestLogger.logOrchestration right above — nothing
  // reads this Promise's result, so it shouldn't block the response.
  trackChatUsage({
    organizationId,
    userId,
    requestId,
    request: enhancedRequest,
    billingOrganizationId,
    holdId: walletHoldId,
    result,
    cacheHit: false,
  }).catch((error: unknown) => {
    log.error({ error }, 'Failed to track chat usage');
  });

  return {
    response,
    fromCache: false,
  };
}

/**
 * Register all tool implementations into the Tool Registry.
 * Call this once at startup AFTER the module is loaded.
 * This enables strategies to access the same tools as the chat processor.
 */
/**
 * Maps the `media_plan` tool call's explicit arguments onto
 * `OrchestrationContext.requiredCapabilities` BEFORE the planner gate runs —
 * so an invocation that declares its modalities (`args.modalities:
 * ['video','image']`) routes through `evaluateMediaPlannerGate` even when the
 * free-text prompt alone wouldn't trip the capability keyword scan (the gate
 * unions these with its own text detection; see media-planner-gate.ts).
 *
 * Args understood (all optional):
 *   modalities: Array<'image'|'video'|'audio'|'music'|'document'|'web'>
 *       — declared capabilities involved in the composition.
 *   aspectRatio: string (e.g. '16:9') — image/video attribute constraint.
 *   durationSeconds: number — video/audio attribute constraint.
 *   resolution: string (e.g. '1920x1080') — image/video attribute constraint.
 *
 * NOTE: this only declares capabilities for ROUTING; the planner's own model
 * turns still refine the actual plan. Numeric constraints are best embedded
 * in the prompt text so `detectConstraintsFromText` can pick them up too.
 */
function deriveMediaPlanCapabilities(args: Record<string, unknown>): ModelCapability[] {
  if (!Array.isArray(args.modalities)) return [];
  // Policy (approved 2026-10-02): map EVERY known modality. Non-media
  // capabilities (web/pdf) matter because the gate unions these with its own
  // text detection and routes on `detectedCapabilities.size > 1` — dropping
  // them would make exactly the multi-capability compositions this tool
  // exists for (e.g. modalities:['video','web']) fail routing. Unknown
  // strings are skipped: the gate fails closed without a media capability
  // anyway, so a typo can never route anything on its own.
  const MODALITY_TO_CAPABILITY: Record<string, ModelCapability> = {
    image: 'image_generation',
    'image-edit': 'image_editing',
    video: 'video_generation',
    audio: 'audio_generation',
    music: 'music_generation',
    web: 'web_search',
    document: 'pdf_understanding',
    pdf: 'pdf_understanding',
  };
  const capabilities = new Set<ModelCapability>();
  for (const raw of args.modalities) {
    const capability = typeof raw === 'string' ? MODALITY_TO_CAPABILITY[raw] : undefined;
    if (capability) capabilities.add(capability);
  }
  return [...capabilities];
}

export function registerToolsInRegistry(): void {
  // Dynamic import to avoid circular dependency at module load time
  import('@/core/tools/tool-registry')
    .then(({ toolRegistry }) => {
      if (toolRegistry.isInitialized()) return; // Already registered

      // Cast handlers to the generic ToolHandler signature (args as Record<string, unknown>).
      // The original functions have typed args, but the registry uses generic args since
      // the model provides JSON that needs runtime validation, not compile-time.
      type GenericHandler = import('@/core/tools/tool-registry').ToolHandler;

      const reg = (
        name: string,
        description: string,
        category:
          | 'file'
          | 'git'
          | 'search'
          | 'code'
          | 'refactoring'
          | 'testing'
          | 'task'
          | 'analysis'
          | 'workflow'
          | 'web'
          | 'image'
          | 'video'
          | 'audio'
          | 'general',
        safeForStrategies: boolean,
        // `(...a: never[]) => Promise<unknown>` accepts EVERY concrete executor
        // signature via parameter contravariance — no `any` laundering needed.
        // The registry-facing shape is restored with the sanctioned narrowAs
        // (each executor's real args are parsed/validated by the tool layer).
        handler: (...a: never[]) => Promise<unknown>,
        aliases?: string[],
        // Explicit override of the category-derived triage auto-attach rule
        // (`isAutoRecommendable` in tool-registry.ts). Only needed when the
        // category alone would get it wrong.
        autoRecommendable?: boolean,
        // Auto-execution policy for a strategy's tool-calling loop
        // (`executeModelWithTools` in base-strategy.ts) — see
        // `ToolRegistration.strategyExecutionMode` (tool-registry.ts).
        // Independent of `safeForStrategies` above.
        strategyExecutionMode?: 'never' | 'quorumOnly',
        // JSON Schema for the tool's parameters (registry metadata — never
        // auto-serialized into a request's tools; the engine's media_plan
        // offer attaches its own copy so the model sees the schema).
        parameters?: Record<string, unknown>,
        // Explicit opt-in to automatic execution on a tenant request
        // (`ToolRegistration.tenantAutoExecute`, tool-registry.ts). Only for
        // tools whose effects never reach the API container itself.
        tenantAutoExecute?: boolean
      ) => {
        toolRegistry.register({
          name,
          description,
          category,
          safeForStrategies,
          autoRecommendable,
          strategyExecutionMode,
          parameters,
          ...(tenantAutoExecute !== undefined ? { tenantAutoExecute } : {}),
          handler: narrowAs<GenericHandler>(handler),
          aliases,
        });
      };

      // ── File Operations ────────────────────────────
      reg('write_file', 'Create or overwrite a file', 'file', true, executeWriteFileTool);
      reg('read_file', 'Read file contents', 'file', true, executeReadFileTool);
      reg('list_directory', 'List directory contents', 'file', true, executeListDirectoryTool);
      reg('delete_file', 'Delete a file', 'file', false, executeDeleteFileTool);
      reg('file_search', 'Search for files by name', 'file', true, executeFileSearchTool);

      // ── Search ─────────────────────────────────────
      reg('grep_search', 'Search file contents with regex', 'search', true, executeGrepSearchTool, [
        'grep_tool',
        'grep',
      ]);
      reg('codebase_search', 'Semantic codebase search', 'search', true, executeCodebaseSearchTool);
      reg(
        'semantic_search',
        'Semantic similarity search',
        'search',
        true,
        executeSemanticSearchTool
      );
      reg('web_search', 'Search the web', 'web', true, executeWebSearchTool, ['explore_web']);

      // ── Modality generation (option B, tool→modality bridge) ──────
      // safeForStrategies=false: video generation is billable + slow; do NOT let
      // every collective voter fire a generation UNCONDITIONALLY. Routes through
      // the ToolExecutionContext.invoker (CapabilityInvoker → VideoOrchestrationService).
      // strategyExecutionMode:'quorumOnly' (media-generation-delegation PR2):
      // a collective strategy's tool loop MAY still auto-execute this, but ONLY
      // when a strict majority of the collective's voters independently proposed
      // the exact same call — see `executeModelWithTools` (base-strategy.ts) and
      // `computeQuorumToolCall()` (core/aggregation/response-aggregator.ts).
      reg(
        'generate_video',
        'Generate a video from a text prompt',
        'video',
        false,
        async (
          args: Record<string, unknown>,
          toolCallId: string,
          ctx: ToolExecutionContext
        ): Promise<ToolResult> => {
          if (!ctx.invoker) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: 'Video generation capability not available in this context',
            };
          }
          const result = await ctx.invoker.generateVideo({
            prompt: typeof args.prompt === 'string' ? args.prompt : '',
            model: typeof args.model === 'string' ? args.model : undefined,
            duration: typeof args.duration === 'number' ? args.duration : undefined,
            aspectRatio: typeof args.aspectRatio === 'string' ? args.aspectRatio : undefined,
            size: typeof args.size === 'string' ? args.size : undefined,
            responseFormat: 'url',
          });
          const video = result.videos?.[0];
          return {
            tool_call_id: toolCallId,
            success: true,
            output: JSON.stringify({
              videos: result.videos,
              model: result.model,
              provider: result.provider,
            }),
            // Populate ModelExecution.artifacts (via executeModelWithTools) once
            // this tool call auto-executes inside a strategy — plumbing added in
            // PR1 (#476), wired here in PR2. Only when a real URL came back;
            // b64_json-only results are intentionally left unset (ArtifactRef.url
            // is required, non-optional).
            artifact: video?.url
              ? {
                  type: 'video',
                  url: video.url,
                  meta: { provider: result.provider, model: result.model },
                }
              : undefined,
          };
        },
        undefined,
        undefined,
        'quorumOnly'
      );

      // generate_media (media-generation-delegation PR2): the
      // best-of-N sibling of generate_video/single-shot image generation.
      // Routes through MediaConsensusStrategy.execute() — N independent
      // candidates via the real VideoOrchestrationService /
      // ImagesOrchestrationService, a deterministic quality gate, best pick —
      // instead of a naive single-shot call, so a quorum-gated generation
      // inside a collective's tool loop gets the SAME best-of-N treatment
      // `/v1/capabilities/media-plan/execute` already gives generation (see
      // capabilities-routes.ts's `mediaConsensusExecutor` wiring, PR #475).
      // safeForStrategies=false + strategyExecutionMode:'quorumOnly': same
      // quorum-gated auto-execution policy as generate_video, for the same
      // reason (billable + slow; one hallucinating voter must never fire it).
      reg(
        'generate_media',
        'Generate best-of-N media (an image or a video) from a text prompt: multiple independent candidates are generated, run through a deterministic quality gate, and the best candidate is returned.',
        'video',
        false,
        async (
          args: Record<string, unknown>,
          toolCallId: string,
          ctx: ToolExecutionContext
        ): Promise<ToolResult> => {
          const mediaType =
            args.type === 'image' ? 'image' : args.type === 'video' ? 'video' : undefined;
          if (!mediaType) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: 'generate_media requires "type" to be "image" or "video"',
            };
          }
          const prompt = typeof args.prompt === 'string' ? args.prompt : '';
          if (!prompt) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: 'generate_media requires a non-empty "prompt"',
            };
          }

          try {
            const { MediaConsensusStrategy } = await import(
              '@/core/orchestration/strategies/media-consensus-strategy'
            );
            const { VideoOrchestrationService: VideoSvc } = await import(
              '@/services/video-orchestration-service'
            );
            const { ImagesOrchestrationService } = await import(
              '@/services/images-orchestration-service'
            );

            // Section A (2026-09-23): real judge critics, gated behind
            // `config.mediaPlanner.judgeEnabled` (MEDIA_PLANNER_JUDGE_ENABLED,
            // default false). With the flag off — the default in every
            // environment until deliberately turned on — `critics` stays
            // `[]` exactly as before, so `MediaConsensusStrategy` keeps
            // degrading to scoringMode:'unavailable'/verdict:'uncertain' and
            // pickBestCandidate() deterministically picking the first
            // gate-passing candidate (see media-consensus-strategy.ts's own
            // documented degrade path). With the flag on,
            // `buildMediaCritics()` resolves a real vision-capable judge
            // model and returns role-differentiated critics, or degrades
            // gracefully (empty critics + a labeled
            // `qualityJudgingUnavailableReason`) when none resolves. Same
            // wiring as `/v1/capabilities/media-plan/execute`
            // (capabilities-routes.ts).
            let critics: Awaited<
              ReturnType<
                typeof import('@/core/orchestration/strategies/media-critics-factory').buildMediaCritics
              >
            >['critics'] = [];
            let qualityJudgingUnavailableReason: string | undefined;
            if (config.mediaPlanner.judgeEnabled) {
              const { buildMediaCritics } = await import(
                '@/core/orchestration/strategies/media-critics-factory'
              );
              const { getProviderRegistry } = await import('@/providers/provider-registry');
              const built = await buildMediaCritics({ providerRegistry: getProviderRegistry() });
              critics = built.critics;
              qualityJudgingUnavailableReason = built.qualityJudgingUnavailableReason;
            } else {
              // Inline copy of QUALITY_JUDGING_DISABLED_REASON (the test mock of that module only stubs buildMediaCritics).
              qualityJudgingUnavailableReason =
                'quality judging unavailable: judge disabled via config.mediaPlanner.judgeEnabled=false';
              ctx.log.info(
                'generate_media: judgeEnabled is false, generated media candidates are not quality judged'
              );
            }

            const executor = new MediaConsensusStrategy({
              videoService: mediaType === 'video' ? new VideoSvc() : undefined,
              imagesService: mediaType === 'image' ? new ImagesOrchestrationService() : undefined,
              critics,
              qualityJudgingUnavailableReason,
            });

            const requestId = `generate_media-${toolCallId}`;
            const userContext: OrchestrationContext = {
              organizationId: ctx.organizationId ?? '',
              userId: ctx.userId,
              requestId,
              models: [],
              taskType: 'creative',
              contextSize: 0,
            };

            // Caps on the model-authored multipliers (candidates, video seconds,
            // model pin). Shadow/off return the values exactly as sent.
            const caps = await applyGenerateMediaToolCaps({ mediaType, args, requestId });

            const result = await executor.execute({
              capability: mediaType === 'video' ? 'video_generation' : 'image_generation',
              prompt,
              stageName: 'generate_media_tool',
              stageIndex: 0,
              candidateCount: caps.candidateCount,
              videoOptions:
                mediaType === 'video'
                  ? {
                      model: caps.model,
                      duration: caps.duration,
                      aspectRatio:
                        typeof args.aspectRatio === 'string' ? args.aspectRatio : undefined,
                      size: typeof args.size === 'string' ? args.size : undefined,
                    }
                  : undefined,
              imageOptions:
                mediaType === 'image'
                  ? {
                      model: caps.model,
                    }
                  : undefined,
              userContext,
              requestId,
            });

            const url = result.bestArtifact?.url;
            if (!url) {
              return {
                tool_call_id: toolCallId,
                success: false,
                error: appendCapsNotice(
                  result.bestArtifact?.error ??
                    `generate_media: no viable ${mediaType} candidate (degraded=${result.degraded})`,
                  caps.notice
                ),
              };
            }

            const knownCostUsd =
              (result.reportedGenerationCostUsd ?? 0) + (result.totalJudgeCostUsd ?? 0);

            return {
              tool_call_id: toolCallId,
              success: true,
              output: JSON.stringify({
                url,
                provider: result.bestArtifact?.provider,
                model: result.bestArtifact?.model,
                candidateCount: result.candidates.length,
                degraded: result.degraded,
                ...(caps.notice ? { notice: caps.notice } : {}),
              }),
              // Provider/hub-reported generation cost of ALL N candidates (every
              // candidate is a real, paid provider call, not just the winner) plus
              // judge cost. Costs imputed from a pricing table or a token estimate
              // are excluded: an invented price must not become data. When nothing
              // is known the key is omitted ("absent, not 0", see ToolResult.cost),
              // so unknown spend is not reported as confirmed free.
              ...(knownCostUsd > 0 ? { cost: knownCostUsd } : {}),
              artifact: {
                type: mediaType,
                url,
                meta: {
                  provider: result.bestArtifact?.provider,
                  model: result.bestArtifact?.model,
                  candidateIndex: result.bestCandidateIndex,
                  degraded: result.degraded,
                },
              },
            };
          } catch (err) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: `generate_media failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
        undefined,
        undefined,
        'quorumOnly',
        resolveGenerateMediaToolRegistrySchema()
      );

      // media_plan (2026-10-02): explicit tool access to the FULL
      // MediaPlannerStrategy — the bounded agentic planner behind
      // /v1/capabilities/media-plan/execute and the Section E safety net.
      // Where generate_media answers "best single image/video for this
      // prompt", media_plan answers "compose this multi-capability,
      // constraint-bearing media request": plan → generate → judge →
      // iterate, with unmetConstraints surfaced instead of silently
      // dropping requirements.
      // safeForStrategies=false + strategyExecutionMode:'quorumOnly':
      // same quorum-gated auto-execution policy as generate_media — the
      // planner fans out into MULTIPLE billable generations per invocation,
      // so one hallucinating voter must never fire it. Execution reuses the
      // orchestration engine's memoized strategy (runMediaPlannerRequest),
      // which goes through the same resolveMediaPlanRouting choke point as
      // every other entry point — the MEDIA_PLANNER_ENABLED flag / per-org
      // canary is structurally unbypassable from here.
      reg(
        'media_plan',
        'Plan and execute a media composition that spans multiple capabilities (e.g. video + soundtrack, image + web research) or carries explicit constraints (duration, resolution, aspect ratio, required audio track). Runs a bounded agentic planner; prefer generate_media for a single unconstrained image/video.',
        'video',
        false,
        async (
          args: Record<string, unknown>,
          toolCallId: string,
          ctx: ToolExecutionContext
        ): Promise<ToolResult> => {
          const prompt = typeof args.prompt === 'string' ? args.prompt : '';
          if (!prompt) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: 'media_plan requires a non-empty "prompt"',
            };
          }

          try {
            const { getOrchestrationEngine } = await import(
              '@/core/orchestration/orchestration-engine'
            );

            const requestId = `media_plan-${toolCallId}`;
            const chatRequest: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: prompt }] };
            const userContext: OrchestrationContext = {
              organizationId: ctx.organizationId ?? '',
              userId: ctx.userId,
              requestId,
              models: await getAllCatalogModels(),
              taskType: 'creative',
              contextSize: 0,
              requiredCapabilities: deriveMediaPlanCapabilities(args),
            };
            // F3: the planner narrates into the ENCLOSING request's observer
            // stream (runtime-attached field, same structural-cast contract
            // as getObserverFeed in base-strategy). Absent on non-request
            // paths → the feed stays the no-op default.
            if (ctx.observerFeed) {
              (userContext as { observerFeed?: typeof ctx.observerFeed }).observerFeed =
                ctx.observerFeed;
            }

            const outcome = await getOrchestrationEngine().runMediaPlannerRequest(
              chatRequest,
              userContext
            );
            if (!outcome.routed || !outcome.result) {
              return {
                tool_call_id: toolCallId,
                success: false,
                error: `media_planner_not_applicable: ${outcome.reason}`,
              };
            }

            const result = outcome.result;
            const degraded = result.metadata?.degraded === true;
            const rawContent = result.finalResponse?.choices?.[0]?.message?.content;
            const content =
              typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                  ? rawContent
                      .filter((part): part is TextContent => part.type === 'text')
                      .map((part) => part.text)
                      .join('\n')
                  : '';
            const firstArtifact = (result.artifacts ?? []).find((a) => typeof a.url === 'string');

            return {
              tool_call_id: toolCallId,
              success: !degraded,
              error: degraded ? `media_plan degraded: ${content}` : undefined,
              output: JSON.stringify({
                routedReason: outcome.reason,
                detectedCapabilities: outcome.detectedCapabilities,
                content,
                artifacts: result.artifacts ?? [],
                unmetConstraints: result.metadata?.['unmetConstraints'] ?? [],
              }),
              cost: result.totalCost,
              artifact: firstArtifact?.url
                ? {
                    type: firstArtifact.modality,
                    url: firstArtifact.url,
                    meta: { provider: firstArtifact.provider, model: firstArtifact.model },
                  }
                : undefined,
            };
          } catch (err) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: `media_plan failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
        undefined,
        undefined,
        'quorumOnly',
        MEDIA_PLAN_TOOL_PARAM_SCHEMA
      );

      // strategy_invoke (I4 — A05b §4(iii)/G9): strategy-as-tool. Lets any
      // strategy/agent run ANOTHER registered strategy — including the
      // explicit-only ones (massive-parallel, swarm-explore, double-diamond,
      // ...) — as a nested sub-orchestration. This is their ONLY non-explicit
      // reachability path, and it is deliberately bounded: the engine's
      // runStrategyTool inherits (never renews) the enclosing request's
      // deadline, caps nesting at STRATEGY_TOOL_MAX_DEPTH (default 1), caps
      // TOTAL delegations per run at STRATEGY_TOOL_MAX_INVOCATIONS (default 8)
      // via the per-run delegation ledger (B12), pre-flights the estimated
      // cost against the inherited budget minus prior delegations' actual
      // spend, and reuses the parent model pool. safeForStrategies=false +
      // strategyExecutionMode:'quorumOnly' (media_plan precedent): a nested
      // orchestration is billable, so one hallucinating voter must never fire
      // it. STRATEGY_TOOL_ENABLED gates the whole tool (default ON — opt-out
      // via `=false`; same choke-point pattern as MEDIA_PLANNER_ENABLED).
      reg(
        'strategy_invoke',
        'Run a named orchestration strategy as a bounded sub-orchestration of this request (inherits its deadline and spend budget; nesting capped at depth 1; total delegations per run capped — default 8). The composition path for strategies that are never auto-selected (e.g. massive-parallel, swarm-explore, double-diamond, persona-exploration). Refused — with a reason — when the feature flag, depth, deadline, per-run invocation-cap or budget guards fail.',
        'workflow',
        false,
        async (
          args: Record<string, unknown>,
          toolCallId: string,
          ctx: ToolExecutionContext
        ): Promise<ToolResult> => {
          const strategy = typeof args.strategy === 'string' ? args.strategy : '';
          const prompt = typeof args.prompt === 'string' ? args.prompt : '';
          const qualityTarget =
            typeof args.quality_target === 'number' ? args.quality_target : undefined;
          if (!strategy || !prompt) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: 'strategy_invoke requires non-empty "strategy" and "prompt" arguments',
            };
          }
          if (!isStrategyToolEnabled()) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error:
                "strategy_invoke refused: STRATEGY_TOOL_ENABLED is 'false' (opt-out flag)",
            };
          }
          const guard = checkStrategyToolGuards();
          if (!guard.allowed) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: `strategy_invoke refused: ${guard.reason ?? 'nested execution guard failed'}`,
            };
          }

          try {
            const { getOrchestrationEngine } = await import(
              '@/core/orchestration/orchestration-engine'
            );
            const outcome = await getOrchestrationEngine().runStrategyTool({
              strategyName: strategy,
              prompt,
              organizationId: ctx.organizationId ?? '',
              userId: ctx.userId,
              ...(qualityTarget !== undefined ? { qualityTarget } : {}),
              ...(ctx.observerFeed ? { observerFeed: ctx.observerFeed } : {}),
            });
            if (!outcome.ok) {
              return {
                tool_call_id: toolCallId,
                success: false,
                error: `strategy_invoke refused: ${outcome.error}`,
              };
            }

            const result = outcome.result;
            const degraded = result.metadata?.degraded === true;
            const rawContent = result.finalResponse?.choices?.[0]?.message?.content;
            const content =
              typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                  ? rawContent
                      .filter((part): part is TextContent => part.type === 'text')
                      .map((part) => part.text)
                      .join('\n')
                  : '';

            return {
              tool_call_id: toolCallId,
              success: !degraded,
              error: degraded ? `strategy_invoke degraded: ${content}` : undefined,
              output: JSON.stringify({
                strategy: result.strategyUsed,
                content,
                qualityScore: result.qualityScore,
                durationMs: result.totalDuration,
                nestedExecution: result.metadata?.['nested_execution'] ?? null,
              }),
              cost: result.totalCost,
            };
          } catch (err) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: `strategy_invoke failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
        undefined,
        undefined,
        'quorumOnly',
        STRATEGY_INVOKE_TOOL_PARAM_SCHEMA,
        // Nested orchestration under the request's own budget, deadline and
        // quorum: no effect on the API host.
        true
      );

      // ── Code ───────────────────────────────────────
      reg('search_replace', 'Search and replace in file', 'code', true, executeSearchReplaceTool);
      reg(
        'apply_multi_file_changes',
        'Apply multi-file changes',
        'code',
        false,
        executeApplyMultiFileChangesTool
      );
      reg(
        'batch_search_replace',
        'Batch search-replace',
        'code',
        false,
        executeBatchSearchReplaceTool
      );

      // ── Git ────────────────────────────────────────
      reg('git_status', 'Show git status', 'git', true, executeGitStatusTool);
      reg('git_diff', 'Show git diff', 'git', true, executeGitDiffTool);
      reg('git_commit', 'Create commit', 'git', false, executeGitCommitTool);
      reg('git_push', 'Push to remote', 'git', false, executeGitPushTool);
      reg('git_pull', 'Pull from remote', 'git', false, executeGitPullTool);
      reg('git_create_branch', 'Create branch', 'git', false, executeGitCreateBranchTool);
      reg('git_merge', 'Merge branches', 'git', false, executeGitMergeTool);
      reg('git_rebase', 'Rebase branch', 'git', false, executeGitRebaseTool);
      reg('git_resolve_conflict', 'Resolve conflict', 'git', false, executeGitResolveConflictTool);

      // ── Refactoring ────────────────────────────────
      reg(
        'extract_function',
        'Extract code into function',
        'refactoring',
        true,
        executeExtractFunctionTool
      );
      reg('rename_symbol', 'Rename symbol', 'refactoring', true, executeRenameSymbolTool);
      reg(
        'extract_variable',
        'Extract into variable',
        'refactoring',
        true,
        executeExtractVariableTool
      );
      reg('inline_function', 'Inline function', 'refactoring', true, executeInlineFunctionTool);
      reg('refactor_code', 'General refactoring', 'refactoring', true, executeRefactorCodeTool);

      // ── Code Execution (Sandbox) ─────────────────
      // autoRecommendable: true — the `code` category is otherwise
      // server-filesystem territory (search_replace, heal_file), but this
      // tool's effects are confined to the code sandbox, so triage may
      // attach it to a request that never asked for tools.
      reg(
        'code_execute',
        'Execute code in sandbox',
        'code',
        true,
        async (
          args: Record<string, unknown>,
          toolCallId: string,
          ctx: ToolExecutionContext & { projectId?: string }
        ) => {
          const code = typeof args.code === 'string' ? args.code : '';
          const language = typeof args.language === 'string' ? args.language : 'javascript';
          try {
            const { CodeExecutionService } = await import('@/services/code-execution-service');
            const service = new CodeExecutionService();
            const result = await service.executeCode({
              code,
              language: language as import('@/runtime/code-sandbox').SupportedLanguage,
              timeoutMs: 30000,
              userContext: {
                requestId: toolCallId,
                organizationId: ctx.organizationId || '',
                models: [],
                taskType: 'code-generation',
                contextSize: 0,
              },
              requestId: toolCallId,
            });
            // The model is told how the run ended, not just that it did not
            // succeed: a program that crashed, one that hit the time limit and a
            // sandbox that could not take the run call for different next steps.
            return {
              tool_call_id: toolCallId,
              success: result.success,
              output: result.stdout ?? '',
              error: result.success
                ? undefined
                : result.error ||
                  result.stderr ||
                  `Execution ${result.status}${result.reason ? ` (${result.reason})` : ''}${
                    result.exitCode !== undefined && result.exitCode !== null
                      ? `, exit code ${result.exitCode}`
                      : ''
                  }.`,
              metadata: {
                sandbox: result.sandboxBackend,
                status: result.status,
                exit_code: result.exitCode ?? null,
                output_truncated: result.outputTruncated === true,
              },
            };
          } catch (err) {
            return {
              tool_call_id: toolCallId,
              success: false,
              error: `Code execution failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        },
        ['execute_code'],
        true,
        undefined,
        undefined,
        // Runs in the code sandbox backend (never the local host backend in
        // production, see runtime/sandbox-factory.ts).
        true
      );

      // ── Code Quality ───────────────────────────────
      reg('heal_file', 'Auto-fix file errors', 'code', true, executeHealFileTool);
      reg('generate_tests', 'Generate tests', 'testing', true, executeGenerateTestsTool);
      reg('detect_errors', 'Detect code errors', 'testing', true, executeDetectErrorsTool);
      reg('validate_code', 'Validate code', 'testing', true, executeValidateCodeTool);

      // ── Tasks ──────────────────────────────────────
      reg('todo_write', 'Write todos', 'task', false, executeTodoWriteTool);
      reg('create_todo', 'Create todo', 'task', false, executeCreateTodoTool);
      reg('update_todo', 'Update todo', 'task', false, executeUpdateTodoTool);
      reg('check_todo', 'Check todo status', 'task', true, executeCheckTodoTool);
      reg('list_todos', 'List todos', 'task', true, executeListTodosTool);

      // ── Analysis ───────────────────────────────────
      reg(
        'find_symbol_references',
        'Find references',
        'analysis',
        true,
        executeFindSymbolReferencesTool,
        ['find_references']
      );
      reg('analyze_codebase', 'Analyze codebase', 'analysis', true, executeAnalyzeCodebaseTool);
      reg(
        'get_dependency_graph',
        'Dependency graph',
        'analysis',
        true,
        executeGetDependencyGraphTool,
        ['dependency_graph']
      );
      reg('explore_codebase', 'Explore codebase', 'analysis', true, executeExploreCodebaseTool);

      // ── Image ──────────────────────────────────────
      reg('analyze_image', 'Analyze image', 'image', true, executeAnalyzeImageTool);
      reg('compare_images', 'Compare images', 'image', true, executeCompareImagesTool);
      reg(
        'extract_code_from_screenshot',
        'Extract code from screenshot',
        'image',
        true,
        executeExtractCodeFromScreenshotTool
      );

      // ── Workflow ────────────────────────────────────
      reg('execute_workflow', 'Execute workflow', 'workflow', false, executeExecuteWorkflowTool);
      reg('list_workflows', 'List workflows', 'workflow', true, executeListWorkflowsTool);
      reg('register_workflow', 'Register workflow', 'workflow', false, executeRegisterWorkflowTool);

      toolRegistry.markInitialized();
    })
    .catch((err) => {
      // Non-fatal: tools work via fallback switch in executeRealTool
      console.warn('Failed to register tools in registry:', err);
    });
}
