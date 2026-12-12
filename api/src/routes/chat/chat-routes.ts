// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Chat completion routes
 * POST /v1/chat/completions (streaming and non-streaming)
 *
 * ARCHITECTURE DECISION: Only chat completions implemented
 * - No assistants/threads/responses endpoints (Assistants API)
 * - CLI operates in one-shot mode, not conversational
 * - Each command is independent, context prepared locally
 * - Future: Consider assistants for persistent agents/refactoring sessions
 */

import type { FastifyInstance } from 'fastify';
import type { ChatRequest, ChatMessage, ExecutionStrategyName, MessageContent } from '@/types';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import { observeJailbreakInput } from '@/core/orchestration/prompts/jailbreak-input-shadow';
import {
  authenticate as _authenticate,
  isPlatformAdminRequest,
} from '@/middleware/auth-middleware';
import { logger } from '@/utils/logger';
import { nanoid } from 'nanoid';
import { processChatRequest } from '@/services/chat-request-processor';
import { enqueueIfNeeded, queueManagerMiddleware } from '@/api/middleware/queue-manager';
import { getRequestLogger } from '@/services/request-logger';
import { readStreamEvents, readStreamOwner } from '@/cache/stream-event-buffer';
import {
  getCollectiveRun,
  listCollectiveRunsByRequestId,
} from '@/core/coordination/collective-run-repository';
import { projectRunReplayFrames } from '@/core/coordination/run-replay-projection';
import { getProviderRegistry } from '@/providers/provider-registry';
import { sanitizeToolSchemas } from '@/utils/tool-schema-sanitizer';
import { checkQuota } from '@/services/quota-service';
import { evaluateGovernance } from '@/services/org-governance-service';
import { gateChatRequest, releaseChatHold, walletInstance } from '@/services/prepaid-wallet-gate';
import { evaluateTargetPolicyGate } from '@/services/strategy-target-policy';
import { evaluateCollectiveStrategyGate } from '@/core/coordination/collective-strategy-gate';
import { screenChatInput } from '@/services/chat-input-moderation-gate';
import { prepareEndUserMemory } from '@/core/memory/end-user-memory';
import { checkAndConsumePlanDailyQuota, planQuotaExceededBody } from '@/services/plan-quota-gate';
import { prepaidWalletResponses } from '@/services/prepaid-wallet-openapi';
import { recordSecurityEvent } from '@/services/security-audit-service';
import { bindAutoDecisionBilling, bindServerBillingCell } from '@/services/chat-billing-cell';
import { providerAvailabilityService } from '@/services/provider-availability-service';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { getHeaderString } from '@/utils/type-guards';
import { getClientIp } from '@/utils/client-ip';
import { isDevelopment, brandingConfig } from '@/config';
import { degradedHttpStatus, DEGRADED_REASON_HEADER } from './degraded-response-status';
import {
  createFallbackModelsResolver,
  readProviderCapabilities,
  type CapabilityRoutesOptions,
} from './provider-capabilities';
import {
  resolveAilinVirtualModelAlias,
  resolveTierCarrier,
} from '@/services/ailin-virtual-model-service';
import { HIGH_EFFORT_QUALITY_TARGET_FLOOR, isReasoningEffort } from '@/utils/reasoning-effort';
import { checkExplicitModelExists, unknownModelErrorBody } from '@/services/explicit-model-guard';
import {
  debitTierRequest,
  estimatePromptTokens,
  extractTierContext,
  gateTierRequest,
  isTierBillingEnabled,
} from '@/services/pricing-tier-billing';
import { executeRouteWithRetry } from '@/utils/route-retry';
import { withIdempotency } from '@/middleware/idempotency-middleware';
import {
  STRATEGY_INPUT_VALUES,
  canonicalizeStrategyInput,
  resolveExecutionStrategy,
} from '@/core/orchestration/strategy-contract';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import {
  anonymousGuestApiKeyId,
  anonymousQuotaExceededBody,
  checkAndConsumeAnonymousQuota,
  inAnonymousQuotaScope,
} from '@/services/anonymous-quota-gate';
import { ChatExecutionEnvelope } from '@/services/chat-execution-envelope';
import { handleStreamingRequest } from './chat-streaming-handler';
import {
  chatFreeTierApiKeyId,
  checkAndConsumeFreeTierAutoQuota,
  CREDITS_CONTINUE_MODEL_CELL,
  freeTierQuotaExceededBody,
  isCreditsContinueRequested,
  isFreeTierAutoQuotaEnabled,
  isInChatFreeTierScope,
  isPatAutoBillingScope,
} from '@/services/free-tier-quota-gate';
import {
  attachCollectiveStrategyBillingCarrier,
  isCollectiveStrategyBillingEnabled,
} from '@/services/collective-strategy-billing';
import {
  isPerUserAutoBillingEnabled,
  lookupActingUserOrganizationId,
  resolveAutoBillingDisposition,
  resolveOrProvisionChatActingUserOrganizationId,
  type AutoBillingDisposition,
} from '@/services/auto-preset-billing';
import {
  FREE_TIER_ALLOWED_STRATEGIES,
  FREE_TIER_FALLBACK_STRATEGY,
} from '@/core/orchestration/triage-service';
import {
  checkRequestLimits,
  requestLimitBody,
  resolveRequestLimits,
} from '@/config/request-limits';

// Pure helpers of the single-model stream, importable from here as before.
export {
  classifyEmptyToolsFallbackChain,
  hasMeaningfulStreamedOutput,
} from '@/core/orchestration/streaming/single-model-stream';

/**
 * Per-request cost ceiling applied when `ailin_free_tier_scope` is set (see
 * that field's doc in types/index.ts). Matches `ailin-economy`'s own
 * cost-cascade cap (ailin-virtual-model-service.ts's DEFAULT_PROFILES) — the
 * platform's existing notion of what a free-tier request is allowed to cost,
 * applied here to `ailin-auto`'s per-model-call ceiling too.
 */
const FREE_TIER_MAX_COST_USD = 0.003;

/**
 * Apply the free-tier cost/strategy ceiling to a request already confirmed to
 * be in free-tier scope (anonymous or the dedicated chat-free-tier key).
 * Mutates and returns `chatRequest`.
 *
 * Both halves close a real bypass, found in security review: the earlier
 * version only DEFAULTED `max_cost` (`?? FREE_TIER_MAX_COST_USD`), so a
 * client that supplied its own — higher, or absent-cap-meaning — value kept
 * it verbatim. And `applyFreeTierStrategyCap` (triage-service.ts) only runs
 * inside orchestration-engine.ts's triage-gated branches, which are skipped
 * entirely whenever `request.strategy` is explicitly set — so a request with
 * `model:"ailin-auto", strategy:"consensus"` reached dispatch with the
 * client's explicit strategy untouched, never seeing the cap at all. Clearing
 * an out-of-allowlist explicit `strategy` here, before the request ever
 * reaches orchestration, closes that gap without touching the shared
 * dispatch code every other request (paid, authenticated, or otherwise) also
 * runs through.
 */
export function applyFreeTierCeiling(chatRequest: ChatRequest): void {
  chatRequest.max_cost = Math.min(
    chatRequest.max_cost ?? FREE_TIER_MAX_COST_USD,
    FREE_TIER_MAX_COST_USD
  );
  if (
    chatRequest.strategy &&
    !FREE_TIER_ALLOWED_STRATEGIES.has(chatRequest.strategy as ExecutionStrategyName)
  ) {
    chatRequest.strategy = FREE_TIER_FALLBACK_STRATEGY;
  }
  chatRequest.ailin_free_tier_scope = true;
}

/**
 * Request body schema
 */
const chatCompletionSchema = {
  body: {
    type: 'object',
    properties: {
      model: {
        type: 'string',
        description:
          'Model ID (e.g., "gpt-4", "claude-3-opus"), "auto", or Ailin virtual aliases (e.g., "ailin-auto", "ailin-best", "ailin-fast", "ailin-economy", "ailin-consensus"). Virtual aliases map to autonomous orchestration profiles and still use dynamic provider/model discovery.',
      },
      messages: {
        type: 'array',
        maxItems: resolveRequestLimits().maxMessages,
        items: {
          type: 'object',
          required: ['role', 'content'],
          properties: {
            role: {
              type: 'string',
              enum: ['system', 'user', 'assistant', 'function', 'tool'],
              description:
                'Message role: system (instructions), user (user input), assistant (model response), function/tool (tool results)',
            },
            content: {
              oneOf: [
                { type: 'string', description: 'Text content' },
                {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      type: {
                        type: 'string',
                        enum: ['text', 'image_url'],
                        description:
                          'Content part type: text (plain text) or image_url (image reference)',
                      },
                      text: {
                        type: 'string',
                        description: 'Text content (required when type is "text")',
                      },
                      image_url: {
                        type: 'object',
                        description: 'Image URL object (required when type is "image_url")',
                        properties: {
                          url: {
                            type: 'string',
                            description:
                              'Image URL (must be publicly accessible or use data URI format)',
                          },
                          detail: {
                            type: 'string',
                            enum: ['low', 'high', 'auto'],
                            description:
                              'Image detail level: low (cost-effective, 512x512), high (full resolution), auto (adaptive based on image size)',
                          },
                        },
                      },
                    },
                  },
                  description:
                    'Array of content parts (text and/or images) for multimodal messages',
                },
                {
                  type: 'object',
                  properties: {
                    type: {
                      type: 'string',
                      description: 'Content type (e.g., "text", "image_url")',
                    },
                    text: {
                      type: 'string',
                      description: 'Text content (when type is "text")',
                    },
                    image_url: {
                      type: 'object',
                      description: 'Image URL object (when type is "image_url")',
                    },
                  },
                  additionalProperties: true,
                  description:
                    'Content object format (alternative to array format for multimodal content)',
                },
              ],
              description: 'Message content (string, array of parts, or object)',
            },
            name: {
              type: 'string',
              description: 'Optional name for the message (for function/tool messages)',
            },
            tool_calls: {
              type: 'array',
              items: { type: 'object', additionalProperties: true },
              description: 'Tool calls made by the assistant',
            },
            tool_call_id: {
              type: 'string',
              description: 'ID of the tool call this message responds to',
            },
          },
        },
        minItems: 1,
        description: 'Array of messages in the conversation. Must contain at least one message.',
      },
      temperature: {
        type: 'number',
        minimum: 0,
        maximum: 2,
        default: 1,
        description:
          'Sampling temperature (0-2). Higher values make output more random. Lower values make it more focused and deterministic.',
      },
      max_tokens: {
        type: 'integer',
        minimum: 1,
        maximum: resolveRequestLimits().maxTokensCeiling,
        description:
          'Maximum number of tokens to generate in the completion. Model-dependent limits apply, and the plan sets a lower ceiling (400 max_tokens_exceeds_limit).',
      },
      top_p: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Nucleus sampling parameter. Consider tokens with top_p probability mass. Alternative to temperature.',
      },
      frequency_penalty: {
        type: 'number',
        minimum: -2,
        maximum: 2,
        default: 0,
        description: 'Penalty for frequent tokens (-2 to 2). Positive values reduce repetition.',
      },
      presence_penalty: {
        type: 'number',
        minimum: -2,
        maximum: 2,
        default: 0,
        description: 'Penalty for new topics (-2 to 2). Positive values encourage new topics.',
      },
      stop: {
        oneOf: [
          { type: 'string', description: 'Single stop sequence' },
          {
            type: 'array',
            items: { type: 'string' },
            maxItems: 4,
            description: 'Up to 4 stop sequences',
          },
        ],
        description: 'Stop sequences. Generation stops when any sequence is encountered.',
      },
      stream: {
        type: 'boolean',
        default: false,
        description:
          'Enable streaming mode. Returns Server-Sent Events (SSE) stream of completion chunks.',
      },
      tools: {
        type: 'array',
        maxItems: resolveRequestLimits().maxTools,
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['function'] },
            function: {
              type: 'object',
              description: 'Function tool definition. Required when type is "function".',
              properties: {
                name: {
                  type: 'string',
                  description:
                    'Function name (must be unique, lowercase/underscore, a-z, 0-9, _). Used by the model to identify which function to call.',
                },
                description: {
                  type: 'string',
                  description:
                    'Function description explaining what the function does. The model uses this to decide when to call the function.',
                },
                parameters: {
                  type: 'object',
                  additionalProperties: true,
                  description:
                    'JSON Schema object defining function parameters. Must be valid JSON Schema describing the expected input structure.',
                },
              },
            },
          },
        },
        description:
          'List of tools (functions) available to the model. Model may choose to call these tools.',
      },
      tool_choice: {
        oneOf: [
          {
            type: 'string',
            enum: ['none', 'auto'],
            description: 'Tool choice mode: none (no tools) or auto (model decides)',
          },
          { type: 'object', additionalProperties: true, description: 'Force specific tool call' },
        ],
        description:
          'Controls which tool (if any) the model calls. "none" disables tools, "auto" lets model decide.',
      },
      response_format: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['json_object', 'text'] },
        },
        description: 'Response format. Use { type: "json_object" } to force JSON output.',
      },
      // Ailin-specific extensions
      strategy: {
        type: 'string',
        enum: STRATEGY_INPUT_VALUES,
        description:
          'Ailin-specific: Canonical strategy contract with compatibility aliases. Canonical: single, cost, speed, quality, balanced, parallel, debate, quality_multipass, dynamic.',
      },
      max_cost: {
        type: 'number',
        minimum: 0,
        description:
          'Ailin-specific: Maximum cost in USD for this request. Orchestration will select models within budget.',
      },
      quality_target: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Ailin-specific: Quality target (0-1). Higher values prioritize quality over cost/speed.',
      },
      reasoning_effort: {
        type: 'string',
        enum: ['low', 'medium', 'high'],
        description:
          'Canonical reasoning-effort hint (matches the OpenAI o-series convention). Controls how much a model should "think" before answering: low/medium/high map to increasing internal reasoning-token budgets on models with native extended thinking, and bias model/quality selection at high effort. Reconciled with the lower-level `thinking_budget` field by resolveReasoningEffort() — an explicit `thinking_budget` always takes precedence over this enum.',
      },
      thinking_budget: {
        type: 'integer',
        minimum: 1,
        maximum: resolveRequestLimits().maxThinkingBudget,
        description:
          'Ailin-specific: explicit native-thinking token budget for models with extended-thinking support (e.g. DeepSeek-R1, QwQ). A more specific override of `reasoning_effort` — when both are set, this numeric value wins verbatim.',
      },
      task_type: {
        type: 'string',
        description:
          'Ailin-specific: Task type hint (e.g., "code-generation", "analysis", "creative") for better model selection',
      },
      no_cache: {
        type: 'boolean',
        description:
          'Ailin-specific: Skip semantic cache lookup. Used for experiment validation to force real LLM calls.',
      },
      strict_model: {
        type: 'boolean',
        description:
          'Ailin-specific: with a pinned `model`, answer with exactly that model or fail (404 `strict_model_not_found`, 424 `strict_model_unavailable`, 409 `strict_model_substituted`) instead of falling back to another model. Ignored when `model` is "auto" or an `ailin-*` alias. Default: false (the server default can be flipped with STRICT_MODEL_DEFAULT).',
      },
      user: {
        type: 'string',
        description:
          'Stable identifier of the end user behind this API key (OpenAI-compatible, up to 256 characters). Partitions memory and cache per end user; never stored raw. Without it, requests authenticated only by an API key run without memory.',
      },
      ailin_memory: {
        type: 'boolean',
        description:
          'Ailin-specific: set to false to run this request without memory (nothing is read from or written to the end user memory).',
      },
      freeze_learning: {
        type: 'boolean',
        description:
          'Ailin-specific: Do not feed learning/bandit updates from this request. Used by the experiment harness during the frozen measurement phase to keep the system fixed.',
      },
      rag_config: {
        type: 'object',
        description:
          'Ailin-specific (native RAG): retrieve the most relevant chunks from the named vector stores (scoped to your organization) using the last user message as the query, and inject them as a grounding context message before the conversation runs. Retrieved sources are returned in ailin_metadata.retrieval.',
        properties: {
          vector_store_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description:
              'Vector store IDs to search. Only stores owned by your organization are queried.',
          },
          top_k: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Per-store nearest-neighbour depth (default 5).',
          },
          max_chunks: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Hard cap on total chunks injected across all stores (default 8).',
          },
          score_threshold: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: 'Drop retrieved chunks whose cosine similarity is below this value.',
          },
        },
        required: ['vector_store_ids'],
      },
    },
    required: ['messages'],
  },
};

export const chatCompletionResponseSchema = {
  type: 'object',
  required: ['id', 'object', 'created', 'model', 'choices', 'usage'],
  additionalProperties: true,
  properties: {
    id: { type: 'string', description: 'Unique identifier for the completion' },
    object: { type: 'string', description: 'Object type identifier (always "chat.completion")' },
    created: { type: 'integer', description: 'Unix timestamp when the completion was created' },
    model: { type: 'string', description: 'Model ID used for this completion' },
    choices: {
      type: 'array',
      description: 'Array of completion choices. Usually contains one choice unless n > 1',
      items: {
        type: 'object',
        required: ['index', 'message', 'finish_reason'],
        additionalProperties: true,
        description: 'A completion choice containing the generated message',
        properties: {
          index: { type: 'integer', description: 'Index of the choice (0-based)' },
          finish_reason: {
            anyOf: [
              { type: 'null', description: 'Completion reason not reported by the provider' },
              {
                type: 'string',
                description:
                  'Reason for completion: stop (natural end), length (token limit), tool_calls (tool usage required), content_filter (content filtered), or function_call (deprecated)',
              },
            ],
            description: 'Reason the model stopped generating',
          },
          logprobs: {
            anyOf: [
              { type: 'null', description: 'No logprobs returned' },
              {
                type: 'object',
                additionalProperties: true,
                description: 'Log probability information for tokens',
              },
            ],
            description: 'Log probabilities for tokens (if requested)',
          },
          message: {
            type: 'object',
            required: ['role', 'content'],
            additionalProperties: true,
            description: 'The generated message from the model',
            properties: {
              role: { type: 'string', description: 'Message role: assistant (model response)' },
              content: {
                oneOf: [
                  {
                    type: 'null',
                    description:
                      'No text content — an assistant message that only carries tool_calls has a null content per the OpenAI wire format',
                  },
                  { type: 'string', description: 'Text content as a string' },
                  {
                    type: 'array',
                    description: 'Array of content parts (for multimodal responses)',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      description: 'Content part object (text, image_url, etc.)',
                    },
                  },
                ],
                description: 'Message content (string or array of parts)',
              },
              refusal: {
                anyOf: [
                  { type: 'null', description: 'No refusal reason' },
                  {
                    type: 'string',
                    description: 'Reason why the model refused to respond (safety/content policy)',
                  },
                ],
                description: 'Refusal reason if the model declined to respond',
              },
              tool_calls: {
                anyOf: [
                  { type: 'null', description: 'No tool calls made' },
                  {
                    type: 'array',
                    description: 'Array of tool calls made by the model',
                    items: {
                      type: 'object',
                      additionalProperties: true,
                      description: 'Tool call object containing function name and arguments',
                    },
                  },
                ],
                description: 'Tool calls made by the model (if tools were used)',
              },
            },
          },
        },
      },
    },
    usage: {
      type: 'object',
      required: ['prompt_tokens', 'completion_tokens', 'total_tokens'],
      additionalProperties: true,
      description: 'Token usage statistics for this completion',
      properties: {
        prompt_tokens: { type: 'integer', description: 'Number of tokens in the prompt' },
        completion_tokens: { type: 'integer', description: 'Number of tokens in the completion' },
        total_tokens: { type: 'integer', description: 'Total tokens used (prompt + completion)' },
      },
    },
    system_fingerprint: {
      anyOf: [
        { type: 'null', description: 'No system fingerprint available' },
        { type: 'string', description: 'System fingerprint for reproducibility' },
      ],
      description: 'System fingerprint identifying the backend configuration used',
    },
    ailin_metadata: {
      type: 'object',
      additionalProperties: true,
      description:
        'Ailin-specific metadata about the completion (model used, provider, cost, etc.)',
    },
  },
};

export function normalizeChatRequest(chatRequest: ChatRequest): ChatRequest {
  const normalizedMessages = (chatRequest.messages ?? []).map((message) =>
    normalizeChatMessage(message)
  );

  const normalizedStrategyInput =
    typeof chatRequest.strategy === 'string'
      ? canonicalizeStrategyInput(chatRequest.strategy)
      : undefined;
  const resolvedStrategy =
    typeof chatRequest.strategy === 'string'
      ? resolveExecutionStrategy(chatRequest.strategy)
      : undefined;

  const modelValue = typeof chatRequest.model === 'string' ? chatRequest.model.trim() : '';
  const aliasResolution = resolveAilinVirtualModelAlias(modelValue);
  const modelProvided = modelValue.length > 0;
  const explicitlyAuto = modelValue.toLowerCase() === 'auto' || aliasResolution !== null;
  const hasUserFlag = 'user_specified_model' in chatRequest;
  const strategyFromAlias =
    !chatRequest.strategy && aliasResolution?.strategy ? aliasResolution.strategy : undefined;

  // FIX (2026-08-22, request Td9Rzv...): tools with absent/`{}`/non-object
  // `function.parameters` (or `type: ['object']`) poison the WHOLE request at
  // strict providers (OpenAI 400 invalid_function_parameters). The sanitizer
  // rewrites them; log once per request so a misbehaving chat client is
  // visible without spamming per-tool lines.
  const normalizedToolNames: string[] = [];
  const normalizedRequest: ChatRequest = {
    ...chatRequest,
    model: aliasResolution ? aliasResolution.model : chatRequest.model,
    strategy:
      resolvedStrategy ?? (normalizedStrategyInput === 'dynamic' ? 'auto' : chatRequest.strategy),
    messages: normalizedMessages,
    tools: sanitizeToolSchemas(chatRequest.tools, {
      onNormalization: (event) => normalizedToolNames.push(event.name),
    }),
  };
  if (normalizedToolNames.length > 0) {
    logger.warn(
      { normalizedTools: normalizedToolNames },
      'Normalized invalid tool parameter schemas (absent/empty/non-object parameters or invalid root type)'
    );
  }

  if (strategyFromAlias) {
    normalizedRequest.strategy = strategyFromAlias;
  }
  if (
    aliasResolution?.qualityTarget !== undefined &&
    normalizedRequest.quality_target === undefined
  ) {
    normalizedRequest.quality_target = aliasResolution.qualityTarget;
  }
  if (aliasResolution?.maxCost !== undefined && normalizedRequest.max_cost === undefined) {
    normalizedRequest.max_cost = aliasResolution.maxCost;
  }
  if (aliasResolution?.taskType && normalizedRequest.task_type === undefined) {
    normalizedRequest.task_type = aliasResolution.taskType;
  }
  if (aliasResolution?.constraints) {
    normalizedRequest.ailin_constraints = mergeRuntimeConstraints(
      aliasResolution.constraints,
      normalizedRequest.ailin_constraints
    );
  }
  // Preserve the `<strategy>:<tier>` pricing context across normalization (the model
  // id is rewritten to 'auto' above). SERVER-side: the client cannot inject a tier
  // rate — it only ever comes from the resolved alias.
  if (aliasResolution?.tier && aliasResolution.tierRate) {
    normalizedRequest.ailin_tier = aliasResolution.tier;
    normalizedRequest.ailin_tier_rate = aliasResolution.tierRate;
  } else {
    delete normalizedRequest.ailin_tier;
    delete normalizedRequest.ailin_tier_rate;
  }
  // SECURITY (billing precedence): the billing profile (markup multipliers, flat
  // fees, minimum/maximum charge) is a SERVER-side revenue policy keyed off the
  // resolved alias. It MUST NOT be overridable by the client — previously a
  // request could send `ailin_billing: { enabled: false }` (or lowered
  // multipliers/fees) and `enabled === false` short-circuits applyBillingProfile()
  // in billing-usage-tracker.ts, zeroing the platform markup the caller should be
  // charged. We therefore make the alias profile authoritative and DROP any
  // client-supplied ailin_billing:
  //   - if the alias carries a billing profile, that profile always wins;
  //   - if it does not, we strip the client value entirely (a client cannot
  //     inject a more-favorable profile when none was server-configured).
  // This matches responses-routes.ts, which already uses aliasResolution?.billing
  // directly and ignores any client-sent value.
  if (aliasResolution?.billing) {
    normalizedRequest.ailin_billing = aliasResolution.billing;
  } else {
    delete normalizedRequest.ailin_billing;
  }
  if (aliasResolution?.alias) {
    normalizedRequest.ailin_alias = aliasResolution.alias;
  }
  // SECURITY (billing identity): `ailin_wallet_org` names the wallet that
  // gateChatRequest/debitChatRequest charge (prepaid-wallet-gate prefers it
  // over the authenticated org). It is SERVER-set only, in chat-routes after
  // this normalization (per-user billing path, #720/#721) — a client that
  // could smuggle it through would drain ANOTHER org's wallet. Strip any
  // client-supplied value unconditionally; the per-user billing sites re-set
  // it below from the actor-verified identity.
  delete normalizedRequest.ailin_wallet_org;
  // SECURITY (billing identity): `ailin_auto_billing` turns on the wallet hold
  // and debit of an automatic decision; it is set server-side after this
  // normalization (chat-billing-cell.ts). Never accepted from the wire.
  delete normalizedRequest.ailin_auto_billing;
  // Same for `ailin_free_tier_scope`: it exempts a request from both billing
  // markers and is set only by applyFreeTierCeiling, after this normalization.
  delete normalizedRequest.ailin_free_tier_scope;
  // SECURITY (prompt integrity, 2026-11): `ailin_execution_system_prompt` is
  // the engine-stamped carrier that strategy sub-requests re-inherit as a
  // SYSTEM message (execution-system-prompt-inheritance.ts). A client that
  // could smuggle it would inject arbitrary system text into every
  // participant, critic and synthesizer. Strip unconditionally; the engine
  // re-stamps it from the prompt it builds.
  delete normalizedRequest.ailin_execution_system_prompt;
  // SECURITY (execution integrity): `consensusPlan` is read by the consensus
  // strategy as its voter/judge roster and has no server-side writer — from
  // the body it let a client pick participants (and their price fields)
  // outside the eligible pool. Never accepted from the wire.
  delete (normalizedRequest as ChatRequest & { consensusPlan?: unknown }).consensusPlan;
  // SECURITY (memory isolation): the memory scope and end-user subject are
  // server-set only (core/memory/end-user-memory.ts); a client that could set
  // them would read or write another end user's memory.
  delete normalizedRequest.ailin_memory_scope;
  delete normalizedRequest.ailin_end_user;

  if (aliasResolution) {
    normalizedRequest.user_specified_model = false;
  } else if (!hasUserFlag) {
    normalizedRequest.user_specified_model = modelProvided && !explicitlyAuto;
  }

  // Reasoning_effort foundation (2026-09).
  //
  // 1) Defensive validation: the JSON schema enforces the closed enum for
  //    real HTTP callers, but `normalizeChatRequest` also runs for
  //    internally-constructed requests (tests, the experiment harness) that
  //    bypass Fastify validation. Drop a garbage value rather than let it
  //    silently reach `resolveReasoningEffort()` — the object spread above
  //    (`...chatRequest`) already carried whatever was on the incoming
  //    request forward unchanged, so this only needs to correct it, not add
  //    it (propagation-without-loss is the point: a VALID value survives the
  //    whole alias-resolution pass untouched).
  if (
    normalizedRequest.reasoning_effort !== undefined &&
    !isReasoningEffort(normalizedRequest.reasoning_effort)
  ) {
    delete normalizedRequest.reasoning_effort;
  }

  // 2) Selection-bias stretch goal: 'high' effort biases toward the SAME
  //    quality-selection hook the alias system and the triage layer already
  //    use for "the caller wants high quality" — `quality_target >= 0.9`
  //    (see orchestration-engine.ts `applyTriageRoute`'s
  //    `clientWantsHighQuality` check and the `preferQuality` alias check).
  //    Reusing that exact, already-wired threshold instead of inventing a
  //    new heuristic. Never overrides an explicit client-set or
  //    alias-resolved `quality_target` — this only fills the gap when
  //    nothing else expressed a quality preference.
  if (
    normalizedRequest.reasoning_effort === 'high' &&
    normalizedRequest.quality_target === undefined
  ) {
    normalizedRequest.quality_target = HIGH_EFFORT_QUALITY_TARGET_FLOOR;
  }

  return normalizedRequest;
}

function mergeRuntimeConstraints(
  base: NonNullable<ChatRequest['ailin_constraints']>,
  overrides: ChatRequest['ailin_constraints']
): ChatRequest['ailin_constraints'] {
  if (!overrides) {
    return base;
  }

  const mergeStringArray = (a?: string[], b?: string[]): string[] | undefined => {
    const merged = [...(a ?? []), ...(b ?? [])].map((entry) => entry.trim()).filter(Boolean);
    return merged.length > 0 ? Array.from(new Set(merged)) : undefined;
  };

  return {
    requiredCapabilities:
      overrides.requiredCapabilities && overrides.requiredCapabilities.length > 0
        ? Array.from(new Set(overrides.requiredCapabilities))
        : base.requiredCapabilities,
    requiredTools: mergeStringArray(base.requiredTools, overrides.requiredTools),
    requiredEndpoint: overrides.requiredEndpoint ?? base.requiredEndpoint,
    preferredProviders: mergeStringArray(base.preferredProviders, overrides.preferredProviders),
    excludedProviders: mergeStringArray(base.excludedProviders, overrides.excludedProviders),
    maxInputCostPer1k: overrides.maxInputCostPer1k ?? base.maxInputCostPer1k,
    maxOutputCostPer1k: overrides.maxOutputCostPer1k ?? base.maxOutputCostPer1k,
    maxAverageCostPer1k: overrides.maxAverageCostPer1k ?? base.maxAverageCostPer1k,
    minContextWindow: overrides.minContextWindow ?? base.minContextWindow,
  };
}

function normalizeChatMessage(message: ChatMessage): ChatMessage {
  const normalizedContent = normalizeMessageContent(message.content);

  return {
    ...message,
    content: normalizedContent,
  };
}

function normalizeMessageContent(content: ChatMessage['content']): ChatMessage['content'] {
  if (Array.isArray(content)) {
    return content.map((item) => normalizeContentItem(item));
  }

  if (typeof content === 'string') {
    return content;
  }

  if (content == null) {
    return '';
  }

  return String(content);
}

function normalizeContentItem(
  item: MessageContent | string | Record<string, unknown>
): MessageContent {
  if (typeof item === 'string') {
    return { type: 'text', text: item };
  }

  if (typeof item === 'object' && item !== null) {
    const typed = item as Record<string, unknown>;

    if (typed.type === 'text') {
      const text = typeof typed.text === 'string' ? typed.text : String(typed.text ?? '');
      return { type: 'text', text };
    }

    if (typed.type === 'image_url') {
      const imageUrl = typed.image_url;
      if (
        typeof imageUrl === 'object' &&
        imageUrl !== null &&
        'url' in imageUrl &&
        typeof imageUrl.url === 'string'
      ) {
        const detail =
          'detail' in imageUrl && typeof imageUrl.detail === 'string'
            ? (imageUrl.detail as 'low' | 'high' | 'auto')
            : undefined;
        return {
          type: 'image_url',
          image_url: {
            url: imageUrl.url,
            detail,
          },
        };
      }
    }
  }

  return {
    type: 'text',
    text: typeof item === 'object' ? JSON.stringify(item) : String(item ?? ''),
  };
}

/**
 * CI-CHAT-0018 (read-side) — project the PERSISTED CollectiveRun for a
 * requestId into replay frames when the Redis stream buffer no longer has
 * the run. Org-scoped end to end: both lookups filter on the caller's
 * organizationId, so a caller that doesn't own the run gets `null` and the
 * route keeps its 0012 anti-enumeration 404. Returns `null` when nothing
 * was persisted for this (requestId, org) pair — fail-open callers decide
 * whether that means 404.
 */
async function projectPersistedRunReplay(
  requestId: string,
  organizationId: string,
  since: number
): Promise<string[] | null> {
  try {
    const runs = await listCollectiveRunsByRequestId(requestId, organizationId, 1);
    if (runs.length === 0) return null;
    const full = await getCollectiveRun(runs[0].id, organizationId);
    if (!full) return null;
    return projectRunReplayFrames(full.run, full.signals, {
      runId: requestId,
      startSeq: since + 1,
      hideModels: brandingConfig.hideModels,
    });
  } catch (err) {
    logger.warn(
      { err, requestId, organizationId },
      'persisted-run replay projection failed; serving buffer-only replay (fail-open)'
    );
    return null;
  }
}

/**
 * Register chat routes
 */
export async function registerChatRoutes(
  server: FastifyInstance,
  orchestrationEngine: OrchestrationEngine
): Promise<void> {
  /**
   * GET /v1/runs/:runId/events?since=seq (CI-CHAT-0003, R3)
   *
   * Replay of a streamed run from the Redis event buffer. Returns the same
   * SSE wire the original connection carried (buffered post-branding), so a
   * consumer that dropped mid-stream resumes by re-running its parser over
   * this response with `since` = last seen `ailin_metadata.seq`.
   *
   * Auth: under PROTECTED_ROUTE_PREFIXES (/v1) — the global API-key hook
   * authenticates this route like every other product route. CI-CHAT-0012:
   * authentication alone is not enough — a run's frames carry response
   * content, so replay is restricted to the organization that produced the
   * run (owner recorded in Redis at stream time). Unknown owner, missing
   * auth context, and wrong-org all return the SAME 404 so run ids cannot
   * be enumerated and pre-ACL buffers fail closed.
   */
  server.get<{ Params: { runId: string }; Querystring: { since?: string } }>(
    '/v1/runs/:runId/events',
    async (request, reply) => {
      if (process.env.ENABLE_STREAM_RESUME !== 'true') {
        return reply.code(503).send({
          error: { message: 'Stream resume is disabled', code: 'stream_resume_disabled' },
        });
      }
      const { runId } = request.params;
      // runId is a nanoid requestId (alnum + _ -). Rejecting anything else
      // before it becomes a Redis key segment.
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(runId)) {
        return reply
          .code(400)
          .send({ error: { message: 'Invalid runId', code: 'invalid_run_id' } });
      }
      const sinceRaw = request.query?.since ?? '0';
      const since = Number.parseInt(sinceRaw, 10);
      if (!Number.isFinite(since) || since < 0) {
        return reply
          .code(400)
          .send({ error: { message: 'Invalid since cursor', code: 'invalid_since' } });
      }
      // CI-CHAT-0012 — tenant ACL on replay. Fail CLOSED: the raw Redis
      // buffer is only trusted when the owner record is present AND
      // strictly matches the caller's org — an unknown owner (expired
      // TTL, write race, Redis hiccup) never authorizes it, same
      // treatment as an expired buffer, not as "no mismatch found".
      const extendedRequest = request as ExtendedFastifyRequest;
      const callerOrgId =
        typeof extendedRequest.organizationId === 'string' ? extendedRequest.organizationId : '';
      const ownerOrgId = await readStreamOwner(runId);
      // A live buffer owner that isn't the caller's org is a definitive
      // mismatch (requestIds are single-owner nanoids) — reject without
      // consulting persistence, exactly as 0012 did.
      if (callerOrgId.length === 0 || (ownerOrgId !== null && ownerOrgId !== callerOrgId)) {
        return reply.code(404).send({ error: { message: 'Run not found', code: 'run_not_found' } });
      }
      const bufferedOwnerMatches = ownerOrgId !== null && ownerOrgId === callerOrgId;
      let frames = bufferedOwnerMatches ? await readStreamEvents(runId, since) : [];
      if (frames.length === 0) {
        // CI-CHAT-0018 (read-side) — the stream buffer (owner + events share
        // the 15 min TTL) expired, which used to make every persisted run
        // replay as an unconditional 404. Fall back to the PERSISTED
        // CollectiveRun written by ci#916/#921, resolved org-scoped: the
        // lookup only succeeds when this caller's org owns a run for this
        // requestId, so the anti-enumeration contract (same 404 for
        // unknown / other-org / expired-without-persistence) is preserved
        // and no new information leaks.
        const persisted = await projectPersistedRunReplay(runId, callerOrgId, since);
        if (persisted === null && !bufferedOwnerMatches) {
          return reply
            .code(404)
            .send({ error: { message: 'Run not found', code: 'run_not_found' } });
        }
        frames = persisted ?? [];
      }
      const body =
        frames.join('') +
        `data: [DONE]

`;
      return reply
        .code(200)
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-store')
        .send(body);
    }
  );

  /**
   * POST /v1/chat/completions
   * Chat completion endpoint (streaming and non-streaming)
   */
  server.post<{ Body: ChatRequest }>(
    '/v1/chat/completions',
    {
      // Paid gate (boot invariant, paid-route-gate-invariant.ts): wallet hold (gateChatRequest) before execution, settled by the chat execution envelope.
      config: { paidGate: 'chat-wallet' },
      schema: {
        tags: ['Chat'],
        summary: 'Create a chat completion',
        description:
          'Create a chat completion with intelligent multi-model orchestration. Supports streaming and non-streaming modes. Automatically selects the best model based on requirements, cost, and quality targets.',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          ...chatCompletionSchema.body,
          required: ['messages'],
          additionalProperties: true,
        },
        response: {
          ...prepaidWalletResponses,
          200: {
            description: 'Successful completion',
            ...chatCompletionResponseSchema,
          },
          202: {
            description: 'Request queued for asynchronous processing',
            type: 'object',
            properties: {
              status: { type: 'string', enum: ['queued'], description: 'Queue status' },
              message: { type: 'string', description: 'Queue message' },
              queueId: { type: 'string', description: 'Queue ID for tracking' },
              position: { type: 'integer', description: 'Position in queue' },
              estimatedWaitTimeMs: {
                type: 'integer',
                description: 'Estimated wait time in milliseconds',
              },
              priority: { type: 'integer', description: 'Request priority' },
              tier: {
                type: 'string',
                enum: ['enterprise', 'pro', 'free'],
                description: 'User tier',
              },
              systemLoad: { type: 'number', description: 'Current system load' },
              reason: { type: 'string', description: 'Reason for queueing' },
              pollAfterMs: {
                type: 'integer',
                description: 'Recommended polling interval in milliseconds',
              },
              statusUrl: { type: 'string', description: 'URL to check request status' },
              expiresAt: { type: 'integer', description: 'Unix timestamp when request expires' },
            },
          },
          400: {
            description: 'Bad request (invalid input)',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string', description: 'Error message' },
                  type: { type: 'string', description: 'Error type' },
                  code: { type: 'string', description: 'Error code' },
                },
              },
            },
          },
          401: {
            description: 'Unauthorized',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  type: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          404: {
            description:
              'The explicitly requested `model` does not exist in any provider. Returned only for a client-pinned id; `auto`, `ailin-*` aliases and an absent model never reach this path.',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  type: { type: 'string' },
                  code: { type: 'string', description: 'model_not_found' },
                  param: { type: 'string' },
                },
              },
            },
          },
          429: {
            description: 'Rate limit exceeded',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  type: { type: 'string' },
                  code: { type: 'string' },
                  // free-tier quota: when the daily allowance resets (the
                  // response schema is a serialization ALLOWLIST — fastify
                  // strips anything not declared here, which silently ate
                  // reset_at for months).
                  reset_at: { type: 'string' },
                  // org quota gate: requests left in the window.
                  remaining: { type: 'integer' },
                },
              },
              // free-tier quota enrichment: can the caller pay to continue?
              credits_continue: {
                type: 'object',
                properties: {
                  balance_usd: { type: ['number', 'null'] },
                  model_cell: { type: 'string' },
                },
              },
            },
          },
          500: {
            description: 'Internal server error',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  type: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
          503: {
            description:
              'Content moderation is temporarily unavailable and the platform fails closed (code `moderation_unavailable`). Retry shortly.',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  message: { type: 'string' },
                  type: { type: 'string' },
                  code: { type: 'string' },
                },
              },
            },
          },
        },
      },
      // queueManagerMiddleware populates `request.queueContext` from the
      // current system load (see request-queue-service.ts's `shouldQueue`,
      // >80% capacity or an existing waiting job) — it requires tenantContext
      // to already be set, which `_authenticate`/the global apiKeyAuthMiddleware
      // hook guarantee by this point. `enqueueIfNeeded` below reads that
      // context to decide whether to return a 202 async-acknowledgment instead
      // of processing inline; it is only ever CONSULTED on the non-streaming
      // branch (streaming has no 202/poll equivalent — see the "Queueing is
      // NOT replicated here" comment further down for the deliberate
      // streaming exclusion). Previously this hook was imported under an
      // underscore-prefixed unused-var alias but never registered, so
      // `queueContext` was always undefined and `enqueueIfNeeded` always took
      // the `queued: false` branch — the load-shed protection this route's
      // schema already documents (see the 202 response above) never actually
      // engaged, regardless of real system load.
      preHandler: [_authenticate, queueManagerMiddleware],
    },
    async (request, reply) => {
      // Read the RAW, client-submitted model BEFORE normalizeChatRequest
      // rewrites it to 'auto' for every ailin-* alias (see
      // anonymous-quota-gate.ts header) — the anonymous-visitor scope check
      // below depends on seeing exactly what the client sent.
      const rawModel = typeof request.body?.model === 'string' ? request.body.model : undefined;

      const chatRequest = normalizeChatRequest(request.body);
      const userContext = createOrchestrationContext(request);
      const organizationId = userContext.organizationId;
      const userId = userContext.userId || '';
      // The organization the BILLING gates (prepaid wallet hold/debit, plan
      // daily quota) run against. Null = the key principal org above. Set
      // ONLY by the per-user ailin-auto path below, from the actor-verified
      // acting user's own organization — authorization (quota/governance/
      // feature flags) keeps the principal org everywhere else.
      let billingOrganizationId: string | null = null;
      // Per-user ailin-auto plan subscriber (owner decision 2026-10-03): billed
      // by plan, never by wallet — exempt from the collective billing cell.
      let planBilledSubscriber = false;

      if (!organizationId || !userId) {
        return reply.status(401).send({
          error: {
            code: 'unauthorized',
            message: 'Tenant context required',
          },
        });
      }

      // Server ceilings on what one request may ask for (R0-09): messages, tools,
      // max_tokens by plan, thinking_budget, n and the constraint lists. Checked
      // before any gate, hold or provider call.
      const limitViolation = checkRequestLimits(request.body, {
        tier: (request as ExtendedFastifyRequest).tenantContext?.tier,
      });
      if (limitViolation) {
        request.log.warn(
          { organizationId, code: limitViolation.code, received: limitViolation.received },
          'Chat completion denied by a request ceiling'
        );
        return reply.status(400).send(requestLimitBody(limitViolation));
      }

      // Telemetry only (JAILBREAK_INPUT_DETECTOR_MODE, default off): counts jailbreak-shaped user
      // input before any gate can reject the request. Never throws, blocks or alters the request.
      observeJailbreakInput(chatRequest.messages);

      // ── Anonymous-visitor daily free quota (ailin-economy) ─────────────
      // In scope ONLY for the one designated M2M guest key + literal
      // model:"ailin-economy" (checked on the RAW body, not the
      // post-normalization value). Every other request is untouched — this
      // never runs, and never consults the wallet, for normal traffic.
      const requestApiKeyId = (request as ExtendedFastifyRequest).apiKey?.id;
      const anonHeaders = request.headers as Record<string, string | string[] | undefined>;

      // Session affinity (2026-09): carry the resolved API-key id
      // and, when present, the client's conversation id down through
      // orchestrationEngine.{execute,createStreamingPlan,executeStream}'s
      // buildContext() — see `ailin_session_scope`'s doc comment
      // (types/index.ts). Set unconditionally, for EVERY request (not just
      // the anonymous-quota scope above), and always overwrites whatever a
      // client sent, mirroring `ailin_anonymous_context`'s established
      // server-set-only pattern.
      chatRequest.ailin_session_scope = {
        apiKeyId: requestApiKeyId,
        conversationId: getHeaderString(anonHeaders, 'x-ailin-conversation-id'),
      };

      const anonScope = inAnonymousQuotaScope({
        apiKeyId: requestApiKeyId,
        rawModel,
        visitorIdHeader: getHeaderString(anonHeaders, 'x-anonymous-visitor-id'),
        // Chat-backend forwards the ORIGINAL browser's IP/UA/Accept-Language
        // as data (custom headers), not via the connection itself — every
        // anonymous request reaches ci from chat-backend's own (whitelisted)
        // egress IP regardless of which visitor is asking, so the connection
        // -level signal can't distinguish visitors from each other.
        visitorIpHeader: getHeaderString(anonHeaders, 'x-anonymous-visitor-ip'),
        visitorUserAgentHeader: getHeaderString(anonHeaders, 'x-anonymous-visitor-user-agent'),
        visitorAcceptLanguageHeader: getHeaderString(
          anonHeaders,
          'x-anonymous-visitor-accept-language'
        ),
      });
      if (anonScope.inScope && anonScope.visitorIdHash && requestApiKeyId) {
        const anonVisitorIp = getHeaderString(anonHeaders, 'x-anonymous-visitor-ip');
        const anonResult = await checkAndConsumeAnonymousQuota(
          requestApiKeyId,
          anonScope.visitorIdHash,
          anonVisitorIp || undefined
        );
        if (!anonResult.allowed) {
          return reply.status(429).send(anonymousQuotaExceededBody(anonResult.resetAt));
        }
        // Cost/strategy ceiling, not just a request counter (see
        // applyFreeTierCeiling's doc above): a daily count bounds how many
        // free calls a visitor gets, not what any single one can cost or
        // which strategy it runs. `ailin-economy` already had its own
        // maxCost via ailin-virtual-model-service.ts's DEFAULT_PROFILES; this
        // is the equivalent for the anonymous path generally, applied
        // uniformly here rather than per-alias.
        applyFreeTierCeiling(chatRequest);
        // Audit context for anonymous-chat-audit.ts — one investigable row per
        // anonymous completion (visitor fingerprint/IP/UA + messages + response
        // + models served). Server-set from trusted headers; overwrite any
        // client-supplied value unconditionally.
        chatRequest.ailin_anonymous_context = {
          apiKeyId: requestApiKeyId,
          visitorFingerprint: anonScope.visitorIdHash,
          visitorIp: anonVisitorIp || undefined,
          userAgent: getHeaderString(anonHeaders, 'x-anonymous-visitor-user-agent') || undefined,
          acceptLanguage:
            getHeaderString(anonHeaders, 'x-anonymous-visitor-accept-language') || undefined,
        };
      } else if (requestApiKeyId && requestApiKeyId === anonymousGuestApiKeyId()) {
        // Defense in depth: the dedicated anonymous-guest M2M key exists for
        // exactly one purpose (ailin-economy chat completions carrying the
        // visitor header). Nothing else stops this key from being used for
        // any other model or endpoint today — without this check, a leaked
        // key (or a chat-backend bug) would get free, uncounted access to
        // the whole model catalog through this identity. Reject anything
        // that doesn't match the expected shape instead of silently
        // processing it unmetered and uncounted.
        return reply.status(403).send({
          error: {
            code: 'anonymous_key_scope_violation',
            message:
              'This API key is restricted to POST /v1/chat/completions with model "ailin-economy" and the X-Anonymous-Visitor-Id header set.',
          },
        });
      } else if (
        rawModel === 'ailin-economy' &&
        getHeaderString(anonHeaders, 'x-anonymous-visitor-id')
      ) {
        // Diagnostic for the quota-gate blind spot: the request LOOKS like an
        // anonymous-visitor call (guest model + visitor header present) but
        // the gate did not fire and the defense-in-depth branch above did not
        // match either. The only way both skip silently is `request.apiKey?.id`
        // differing from the configured ANONYMOUS_GUEST_API_KEY_ID — e.g. the
        // key VALUE chat-backend sends resolves to a different api_keys row
        // than the row ID configured here (duplicate/rotated key), or the
        // global apiKeyAuthMiddleware did not attach the key at all. Log the
        // two IDs (plus the authenticated key's name to spot duplicate
        // 'chat-anonymous-guest' rows instantly) so ONE probe pinpoints the
        // mismatch. Never logs header values or the key itself.
        request.log.warn(
          {
            apiKeyId: requestApiKeyId ?? null,
            apiKeyName: (request as ExtendedFastifyRequest).apiKey?.name ?? null,
            configuredGuestKeyId: anonymousGuestApiKeyId() ?? null,
            hasVisitorIdHeader: true,
          },
          'Anonymous-looking request skipped quota gate: authenticated API key id does not match ANONYMOUS_GUEST_API_KEY_ID'
        );
      }

      // ── Authenticated daily free quota (ailin-auto) ─────────────────────
      // TWO arms, one block (#722):
      //  (a) the designated chat-free-tier API key id (chat's backend
      //      forwards the X-Acting-User identity) — `chatFreeTierScope`; and
      //  (b) the PAT arm: any OTHER non-internal API key (a user's personal
      //      `ai1sk_…`) sending literal model "ailin-auto" —
      //      `patAutoBillingScope`. Before (b) existed, such requests fell
      //      through this whole block: no quota counter, no wallet gate, no
      //      debit — a revenue leak on the public API surface.
      // Both require the literal model:"ailin-auto" (checked on the RAW
      // body) + a real userId, and both are keyed on API key ids rather than
      // organizationId (an org-scoped counter over `ailin-auto` would also
      // cap financial's and guide's unrelated usage of the same org — see
      // free-tier-quota-gate.ts's file header). Internal service keys are
      // structurally excluded from (b) via INTERNAL_SERVICE_API_KEY_IDS.
      // Requests authenticated any other way are untouched. Within the
      // allowance this is a no-op (request proceeds as today, still exempt
      // from the wallet gate below) — EXCEPT for a wallet-billable acting
      // user (per-user ailin-auto billing below): they skip the counter and
      // the ceiling entirely and pay through the wallet gate instead. Once
      // the free allowance is exceeded, the ailin-auto request is rejected
      // with an enriched 429 — unless the user explicitly consented to
      // continue with wallet credits (x-ailin-credits-continue, #717), in
      // which case the published carrier is attached server-side and the
      // wallet gates take over. Never silently swapped to a billed model.
      const chatFreeTierScope = isInChatFreeTierScope({
        apiKeyId: requestApiKeyId,
        rawModel,
        userId,
      });
      // #722 PAT arm: the billing identity here is the key OWNER (the
      // middleware derives userId/organizationId from the same api_keys→users
      // row), so the disposition below runs with `principalIsActingUser` —
      // and the free-counter fallback keys on the DESIGNATED chat key id, so
      // one person has ONE daily free allowance across the chat UI and all
      // their API keys.
      const patAutoBillingScope = isPatAutoBillingScope({
        apiKeyId: requestApiKeyId,
        rawModel,
        userId,
      });
      if (isFreeTierAutoQuotaEnabled() && (chatFreeTierScope || patAutoBillingScope)) {
        // OWNER PRODUCT DECISION (2026-10-02, see auto-preset-billing.ts):
        // Ailin¹ Auto is a PAID product. The free 5/day counter applies only
        // to users with no wallet balance and no active subscription — and
        // only when a per-user identity was actually verified (the shared
        // key principal id can never represent a person to bill). A billable
        // user gets the SAME server-set tier carrier normalizeChatRequest
        // sets for `<strategy>:<tier>` cells — it deleted the pair above
        // (the ailin-auto alias resolves tier-less), so re-setting it here,
        // post-normalization, is the only sanctioned introduction point and
        // flows straight into the existing wallet gate/hold/debit machinery.
        let disposition: AutoBillingDisposition | null = null;
        // The end user's resolved org for FREE users (identity resolved but
        // not billable): used to target the credits-continue consent path's
        // balance lookup + wallet charge at THEIR wallet, not the principal's.
        let freeUserOrg: string | null = null;
        if (
          isPerUserAutoBillingEnabled() &&
          (patAutoBillingScope || getHeaderString(anonHeaders, 'x-acting-user'))
        ) {
          // JIT-provisioning hints (attachForwardedActorIdentity sets these
          // ONLY inside the actor-token-verified branch): let a first-seen
          // invited user be provisioned through the exact same
          // ensureProvisionedOnBehalf path the internal surface uses, instead
          // of fail-closing every billable path for a missing users row.
          const actingUserHints = {
            email: (request as ExtendedFastifyRequest).actingUserEmail,
            tenant: (request as ExtendedFastifyRequest).actingUserTenant,
          };
          disposition = await resolveAutoBillingDisposition({
            userId,
            principalOrganizationId: organizationId,
            // #722: PAT arm bills the key owner — skip the chat-path
            // identity-swap guard (see auto-preset-billing.ts).
            principalIsActingUser: patAutoBillingScope,
            ...(actingUserHints.email && actingUserHints.tenant
              ? {
                  lookupUserOrganizationId: (id: string) =>
                    resolveOrProvisionChatActingUserOrganizationId(id, actingUserHints),
                }
              : {}),
          });
          if (disposition.kind === 'billable_wallet') {
            // Attach the published `auto:base` carrier SERVER-side — the
            // carrier (ailin_tier + ailin_tier_rate) is the ONLY thing
            // resolveTier (prepaid-wallet-gate) keys on. Without it the
            // request would execute with NO wallet gate, NO debit and NO
            // ceiling: unlimited free ailin-auto for a paying user.
            const carrier = resolveTierCarrier(CREDITS_CONTINUE_MODEL_CELL) as {
              ailin_tier?: ChatRequest['ailin_tier'];
              ailin_tier_rate?: ChatRequest['ailin_tier_rate'];
            };
            if (!carrier.ailin_tier || !carrier.ailin_tier_rate) {
              // Rate-card/contract drift: fall back to the free daily counter
              // (rate-limited) rather than an unbilled execution.
              request.log.error(
                { cell: CREDITS_CONTINUE_MODEL_CELL, userId },
                'per-user billing carrier unresolved — falling back to the free daily quota instead of unbilled execution'
              );
              disposition = { kind: 'free', reason: 'billing_probe_failed' };
            } else {
              billingOrganizationId = disposition.organizationId;
              chatRequest.ailin_tier = carrier.ailin_tier;
              chatRequest.ailin_tier_rate = carrier.ailin_tier_rate;
              // #721's server-set wallet-org override: gate/debit prefer this
              // ChatRequest field, so every downstream debit site (including
              // ones that only see the request object) targets the USER's org.
              chatRequest.ailin_wallet_org = billingOrganizationId;
            }
          } else if (disposition.kind === 'billable_plan') {
            // OWNER DECISION (2026-10-03, auto-preset-billing.ts): a subscriber
            // consumes their PLAN, never their wallet. No carrier is attached,
            // so resolveTier finds no tier cell: no 402 hold, no wallet debit.
            // Setting billingOrganizationId skips the free 5/day counter and
            // routes trackChatUsage's api_requests report to the user's plan
            // (the consumption side of the plan ceiling) — volume stays
            // governed by plan-quota-gate / billing, not the wallet.
            billingOrganizationId = disposition.organizationId;
            planBilledSubscriber = true;
          } else if (disposition.organizationId) {
            freeUserOrg = disposition.organizationId;
          }
        }
        if (!billingOrganizationId) {
          if (disposition?.kind === 'free') {
            request.log.info(
              { userId, reason: disposition.reason },
              'ailin-auto per-user billing: not billable — consuming the free daily quota'
            );
          }
          const freeTierResult = await checkAndConsumeFreeTierAutoQuota(
            // #722: PAT-arm requests count against the DESIGNATED chat
            // key's bucket (not their own key id) — one person, one free
            // daily allowance across chat and API.
            patAutoBillingScope ? (chatFreeTierApiKeyId() as string) : (requestApiKeyId as string),
            userId
          );
          if (!freeTierResult.allowed) {
            if (isCreditsContinueRequested(request.headers)) {
              // Credits-continue (#717/#721): the user consented to spend
              // prepaid wallet credits past the free allowance. Attach the
              // published `auto:base` billing carrier SERVER-side
              // (normalization already stripped any client-sent carrier) so
              // the wallet gate/debit charge through the proven
              // `<strategy>:<tier>` plumbing. The free-tier cost ceiling is
              // intentionally NOT applied — this request is paid. Per-user
              // billing addition: the hold/debit target the USER's wallet
              // (ailin_wallet_org + billingOrganizationId) — a zero-balance
              // user gets the wallet 402 telling them to top up instead of
              // silently spending the platform principal's.
              const carrier = resolveTierCarrier(CREDITS_CONTINUE_MODEL_CELL) as {
                ailin_tier?: ChatRequest['ailin_tier'];
                ailin_tier_rate?: ChatRequest['ailin_tier_rate'];
              };
              if (!carrier.ailin_tier || !carrier.ailin_tier_rate) {
                // Rate-card/contract drift: refuse rather than bill at nothing.
                request.log.error(
                  { cell: CREDITS_CONTINUE_MODEL_CELL },
                  'credits-continue carrier unresolved — rejecting instead of unbilled execution'
                );
                return reply.status(429).send(freeTierQuotaExceededBody(freeTierResult.resetAt));
              }
              if (!freeUserOrg) {
                // No active user record for the forwarded identity (#721) —
                // we cannot name the wallet to charge, so consent cannot be
                // honored; the platform principal is never the fallback.
                request.log.warn(
                  { userId },
                  'credits-continue consent but acting user/org unresolved — rejecting'
                );
                return reply.status(429).send(freeTierQuotaExceededBody(freeTierResult.resetAt));
              }
              chatRequest.ailin_wallet_org = freeUserOrg;
              chatRequest.ailin_tier = carrier.ailin_tier;
              chatRequest.ailin_tier_rate = carrier.ailin_tier_rate;
              billingOrganizationId = freeUserOrg;
              request.log.info(
                {
                  userId,
                  tier: carrier.ailin_tier,
                  billedOrg: freeUserOrg,
                  resetAt: freeTierResult.resetAt,
                },
                'free-tier quota exhausted — continuing with wallet credits'
              );
            } else {
              // Enrich the 429 so the chat UI can offer "continue with credits"
              // only when the org actually has a balance. Fail-open to `null`
              // (UI falls back to always showing the offer). Per-user billing:
              // look up the END USER's org balance when known (#721).
              let balanceUsd: number | null = null;
              try {
                // Available (balance - active holds) matches what the wallet
                // gate tests on consent — the gross balance could offer a
                // "continue with credits" the hold then 402s.
                balanceUsd = await walletInstance().getAvailableUsd(freeUserOrg ?? organizationId);
              } catch (error) {
                request.log.warn({ error }, 'credits-continue balance lookup failed');
              }
              return reply.status(429).send(
                freeTierQuotaExceededBody(freeTierResult.resetAt, {
                  balance_usd: balanceUsd,
                  model_cell: CREDITS_CONTINUE_MODEL_CELL,
                })
              );
            }
          } else {
            // Cost/strategy ceiling, same reasoning as the anonymous path
            // above. Never applied to billable users — a paying request runs
            // the strategy the orchestrator would pick for any paid preset.
            applyFreeTierCeiling(chatRequest);
          }
        }
      } else if (
        requestApiKeyId &&
        requestApiKeyId === chatFreeTierApiKeyId() &&
        !chatFreeTierScope
      ) {
        // Defense in depth, same reasoning as the anonymous-guest-key check
        // above: chat's backend is expected to only ever send model:"ailin-auto"
        // over this dedicated key. Independent of `isFreeTierAutoQuotaEnabled()`
        // on purpose — this rejects misuse of the credential itself (leaked key,
        // chat-backend bug sending the wrong model) regardless of whether the
        // quota-counting feature happens to be toggled on right now.
        return reply.status(403).send({
          error: {
            code: 'chat_free_tier_key_scope_violation',
            message:
              'This API key is restricted to POST /v1/chat/completions with model "ailin-auto".',
          },
        });
      }

      // ── Billing cell from the EXECUTING strategy ───────────────────────
      // A collective strategy (explicit `strategy` field included) always
      // carries a server-set cell at or above its family floor, so the
      // per-user wallet resolution, the target-policy gate, the wallet hold
      // and the debit below all see it. See chat-billing-cell.ts.
      const billingCell = bindServerBillingCell(chatRequest, { planBilledSubscriber });
      if (billingCell.kind === 'rejected') {
        return reply.status(billingCell.status).send(billingCell.body);
      }
      if (billingCell.kind === 'bound') {
        request.log.info(
          {
            strategy: billingCell.strategy,
            cell: billingCell.cell,
            previousTier: billingCell.previousTier,
          },
          'collective strategy bound to a server-side billing cell'
        );
      }
      // ── Collective strategy requested WITHOUT a priced alias ───────────
      // The wallet bills exactly the requests carrying the server-set
      // ailin_tier/ailin_tier_rate pair, and normalizeChatRequest only sets it
      // from the model ALIAS. `{"model":"auto","strategy":"war-room"}` (debate,
      // consensus, expert-panel, … or a client `ailin_alias` engine profile that
      // resolves to one) therefore ran the same multi-model fan-out as the sold
      // cells with no hold and no debit (audit 2026-11-27). Derive the carrier
      // from the strategy — the tier the equivalent bare alias carries — so the
      // gate below places the hold (402 insufficient_funds) and the debit fires.
      // Never overrides an existing carrier (sold aliases, the ailin-auto
      // `auto:base` carrier, credits-continue). Skipped when billingOrganizationId
      // is already set: that is a `billable_plan` ailin-auto subscriber (owner
      // decision 2026-10-03: a subscriber consumes the PLAN, never the wallet) —
      // the wallet-billed per-user cases already carry their carrier above.
      // Runs BEFORE the per-user block below so an acting chat user's collective
      // request is held/debited against THEIR wallet, like any paid preset.
      // Runs AFTER bindServerBillingCell (which already priced an explicit
      // collective `strategy`, raising a cheaper carrier to the family floor),
      // so in practice it covers the strategy reached only through the
      // client-selectable `ailin_alias` engine profile; it never overrides a
      // carrier. Runs BEFORE bindAutoDecisionBilling so such a request is billed
      // at its collective cell, not as an automatic decision (one marker only).
      if (!billingOrganizationId && isCollectiveStrategyBillingEnabled()) {
        const collectiveCell = attachCollectiveStrategyBillingCarrier(chatRequest);
        if (collectiveCell) {
          request.log.info(
            {
              family: collectiveCell.family,
              tier: collectiveCell.tier,
              strategy: chatRequest.strategy,
              requestedAlias: chatRequest.ailin_alias,
            },
            'collective strategy requested without a priced alias — billing carrier derived from the strategy'
          );
        }
      }

      // An automatic decision (`model: 'auto'`, tier-less virtual profiles) is
      // billed at the real cost of what executes. Never on the shared platform
      // keys, whose per-user path above decides who pays.
      const autoBilling = bindAutoDecisionBilling(chatRequest, {
        planBilledSubscriber,
        sharedPlatformKey:
          requestApiKeyId !== undefined &&
          (requestApiKeyId === chatFreeTierApiKeyId() ||
            requestApiKeyId === anonymousGuestApiKeyId()),
      });
      if (autoBilling.kind === 'bound') {
        request.log.info(
          { floorCell: autoBilling.floorCell },
          'automatic decision bound to wallet billing at real cost'
        );
      }

      // ── Per-user billing identity for EXPLICIT paid presets ────────────
      // A request that already carries the server-set `<strategy>:<tier>`
      // carrier (user picked a paid preset like consensus:medium) is billed
      // by the wallet machinery against whatever org reaches gateChatRequest/
      // debitChatRequest. Without this block that org is the shared chat key
      // principal — the PLATFORM would pay for every chat user's paid preset
      // out of its own wallet. Same per-user resolution as ailin-auto above,
      // minus the free/probe logic: the wallet gate itself decides via the
      // 402 hold. Resolve-only; an unresolvable user (no ci row) keeps the
      // principal org (current behavior) rather than fabricating an org.
      if (
        !billingOrganizationId &&
        isPerUserAutoBillingEnabled() &&
        ((chatRequest.ailin_tier && chatRequest.ailin_tier_rate) || chatRequest.ailin_auto_billing) &&
        getHeaderString(anonHeaders, 'x-acting-user')
      ) {
        const paidPresetHints = {
          email: (request as ExtendedFastifyRequest).actingUserEmail,
          tenant: (request as ExtendedFastifyRequest).actingUserTenant,
        };
        const actingOrg = await (
          paidPresetHints.email && paidPresetHints.tenant
            ? resolveOrProvisionChatActingUserOrganizationId(userId, paidPresetHints)
            : lookupActingUserOrganizationId(userId)
        ).catch((error: unknown) => {
          // Same never-throw contract as resolveAutoBillingDisposition: a
          // transient DB error must not 500 a paid-preset request that
          // previously succeeded on the principal org — keep current billing.
          request.log.warn(
            { error, userId },
            'per-user billing: acting-user lookup failed — keeping the key principal organizationId'
          );
          return null;
        });
        if (actingOrg && actingOrg !== organizationId) {
          billingOrganizationId = actingOrg;
          // #721's server-set wallet-org override — see the ailin-auto path.
          chatRequest.ailin_wallet_org = actingOrg;
        }
      }

      // ── Explicit model must exist ──────────────────────────────────────
      // A model id the client wrote that exists in NO provider is a client
      // bug, and answering it with a silently substituted model is worse than
      // an error: the caller never learns the id was wrong and is billed for a
      // model it did not ask for. Measured: `"model":
      // "definitely-not-a-real-model-xyz"` returned 200.
      //
      // This is NOT the same as "pinned model is currently unusable" (filtered
      // by a health/balance/capability gate) — that case still degrades to
      // automatic selection on purpose, downstream. See explicit-model-guard.ts.
      // The check fails OPEN: an unreachable catalog admits the request.
      const explicitModelCheck = await checkExplicitModelExists(chatRequest);
      if (!explicitModelCheck.exists && explicitModelCheck.requestedModel) {
        request.log.info(
          { requestedModel: explicitModelCheck.requestedModel },
          'Rejecting chat completion: pinned model does not exist in any provider'
        );
        return reply.status(404).send(unknownModelErrorBody(explicitModelCheck.requestedModel));
      }

      // The independent read gates (quota counters, org governance, strategy
      // target policy, collective-strategy switch; R2-13) run concurrently.
      // The wallet gate MOVED OUT of this Promise.all (A3, ENT-001 Phase 1): it
      // reserves money, so it runs after every read gate and a policy-denied
      // target can never have reserved a hold. The priority of which error wins
      // when several gates reject (quota > governance > policy > strategy >
      // wallet) is preserved by checking the results in that order below,
      // so running the reads together changes no response.
      const [quotaCheck, governanceDecision, targetPolicy, strategyGate] = await Promise.all([
        checkQuota(organizationId, {
          organizationId,
          userId,
          operation: { requests: 1 },
        }),
        evaluateGovernance(organizationId, {
          strategy: chatRequest.strategy,
          model: chatRequest.model,
        }),
        evaluateTargetPolicyGate(organizationId, chatRequest),
        evaluateCollectiveStrategyGate(organizationId, chatRequest, (s) =>
          resolveExecutionStrategy(s)
        ),
      ]);

      if (!quotaCheck.allowed) {
        return reply.status(429).send({
          error: {
            code: 'quota_exceeded',
            message: quotaCheck.reason ?? 'Organization quota exceeded for chat completions.',
            remaining: quotaCheck.remaining,
            reset_at: quotaCheck.resetAt,
          },
        });
      }

      // Enterprise governance enforcement: monthly budget cap + access policy.
      // Fail-OPEN — orgs without governance configured are unaffected. A
      // configured cap (organization_budget_exceeded) or allow/block list
      // (policy_violation) is the only thing that can deny here, with 403.
      if (!governanceDecision.allowed) {
        await recordSecurityEvent({
          eventType:
            governanceDecision.code === 'organization_budget_exceeded'
              ? 'governance.budget.blocked'
              : 'governance.policy.blocked',
          severity: 'warning',
          message: governanceDecision.message ?? 'Request denied by organization governance.',
          userId,
          organizationId,
          metadata: {
            code: governanceDecision.code,
            requestedModel: chatRequest.model,
            requestedStrategy: chatRequest.strategy,
            ...(governanceDecision.details ?? {}),
          },
        });
        return reply.status(403).send({
          error: {
            code: governanceDecision.code,
            message: governanceDecision.message,
            ...(governanceDecision.details ?? {}),
          },
        });
      }

      // A3 — strategy target policy (ENT-001 Phase 1), per
      // a3-deny-matrix-design.md §2: AFTER org governance, BEFORE the wallet
      // hold. Fires only for composite `<family>:<tier>` targets (the
      // server-set ailin_tier carrier); legacy presets / raw ids / auto pass
      // through untouched. Default mode is `shadow` (decide + log, never
      // enforce). A denial is a structured 403 and — because this sits before
      // gateChatRequest — never leaves a hold behind.
      if (targetPolicy.applied && !targetPolicy.allowed) {
        request.log.warn(
          {
            organizationId,
            family: targetPolicy.family,
            planId: targetPolicy.decision.planId,
            basis: targetPolicy.decision.basis,
            reason: targetPolicy.decision.reason,
          },
          'Chat completion denied by strategy target policy'
        );
        return reply.status(targetPolicy.status).send(targetPolicy.body);
      }

      // SOTA wave 3 — per-family runtime gate for the newly offered
      // collectives (debate/blind-debate/devil-advocate-consensus/
      // safety-quorum/war-room/persona-exploration/hierarchical/compositor):
      // a sold cell still executes nothing while its flag is off (env
      // default-OFF + per-org canary). Same placement discipline as the A3
      // gate: AFTER governance/target-policy, BEFORE the wallet hold — a
      // denial is a structured 403 and never leaves a hold behind.
      if (strategyGate.applied && !strategyGate.allowed) {
        request.log.warn(
          { organizationId, family: strategyGate.family },
          'Chat completion denied: collective strategy runtime gate disabled'
        );
        return reply.status(strategyGate.status).send({ error: strategyGate.body });
      }

      // Inline input moderation (V3-0005, R0-22): screens everything the request
      // sends to a model — every role, content parts, tool-call arguments —
      // against the platform floor layered with the tenant's ModerationPolicy
      // (the end user's billing organization too) BEFORE any billing hold or
      // provider call. A blocked or unscreenable request is a structured 400, a
      // moderation outage a 503 — see inference-moderation-gate.
      const inputModeration = await screenChatInput({
        organizationId,
        billingOrganizationId,
        requestId: request.id,
        anonymous: !!chatRequest.ailin_anonymous_context,
        messages: chatRequest.messages ?? [],
      });
      if (inputModeration) {
        request.log.warn(
          { organizationId, code: inputModeration.body.error.code },
          'Chat completion denied by inline input moderation'
        );
        return reply.status(inputModeration.status).send(inputModeration.body);
      }

      // End-user memory: resolve the (organization, end user) partition after
      // every shared-key and moderation gate, and capture the user's turn now,
      // before execution mutates the request. Written only on success below.
      const endUserMemory = await prepareEndUserMemory(chatRequest, {
        organizationId,
        authenticatedUserId: userId,
        apiKeyId: requestApiKeyId,
        actingUserVerified: (request as ExtendedFastifyRequest).forwardedActorVerified === true,
      });

      // Prepaid-balance gate. Flag-gated (PREPAID_WALLET_GATE_ENABLED) and a
      // no-op for non-tiered models — only `<strategy>:<tier>` pricing cells are
      // gated. Rejects 402 insufficient_funds when the org wallet can't cover the
      // worst-case charge. Fail-open on wallet errors (see prepaid-wallet-gate).
      // (Moved out of the quota/governance Promise.all above so the target-policy
      // gate can run first — see that comment.) The hold runs against the END
      // USER's organization when the per-user billing path set one
      // (billingOrganizationId / ailin_wallet_org) — never the shared chat key
      // principal's.
      const walletGate = await gateChatRequest(
        billingOrganizationId ?? organizationId,
        chatRequest
      );
      if (!walletGate.allowed) {
        return reply.status(walletGate.status ?? 402).send(walletGate.body);
      }

      // Plan daily quota (PLAN_QUOTA_ENFORCEMENT_ENABLED, default OFF): the
      // plan's api_requests_daily ceiling from /v1/plans/resolve, counted per
      // (org, UTC-day). LAST admission step on purpose — a request denied by
      // quota/governance/wallet above must not burn plan allowance.
      // Flag-off is a structural no-op; fail-open (see plan-quota-gate).
      //
      // A request the wallet is paying for (a hold was reserved) is not plan
      // allowance: the product sells a plan and prepaid credits, together or
      // alone, and counting paid requests capped a prepaid-only customer at the
      // free plan's daily limit. Without a hold (unpriced, or the wallet failed
      // open) nothing is paying, so the quota applies.
      // PLAN_QUOTA_COUNTS_WALLET_PAID=true restores counting them.
      // An automatic decision (`ailin_auto_billing`, chat-billing-cell.ts) is
      // the exception: its hold covers the real cost of what triage picks, and
      // its usage still counts in the plan quota like any other request.
      const walletPays =
        walletGate.holdId !== undefined &&
        !chatRequest.ailin_auto_billing &&
        process.env.PLAN_QUOTA_COUNTS_WALLET_PAID !== 'true';
      if (!walletPays) {
        const planQuota = await checkAndConsumePlanDailyQuota(
          billingOrganizationId ?? organizationId,
          userId
        );
        if (planQuota.enforced && !planQuota.allowed) {
          // Nothing will execute, so give any reservation back now instead of
          // leaving it to expire.
          await releaseChatHold({
            organizationId: billingOrganizationId ?? organizationId,
            request: chatRequest,
            requestId: request.id,
            holdId: walletGate.holdId,
          });
          return reply
            .status(429)
            .send(planQuotaExceededBody(planQuota.resetAt ?? '', planQuota.limit ?? 0));
        }
      }

      const requestId = nanoid();
      const startTime = Date.now();

      const requestLog = logger.child({
        endpoint: '/v1/chat/completions',
        organizationId,
        userId,
        requestId,
        requestedModel: chatRequest.model,
        requestedStrategy: chatRequest.strategy,
        stream: chatRequest.stream,
      });

      requestLog.info('Chat completion request received');

      // Check if providers are available
      const providerRegistry = getProviderRegistry();
      const availableProviders = providerRegistry.getProviderNames();
      if (availableProviders.length === 0) {
        requestLog.error('No LLM providers configured');
        return reply.status(503).send({
          error: {
            code: 'service_unavailable',
            message:
              'No LLM providers are configured. Please configure at least one provider (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)',
          },
        });
      }

      // Prepaid spend gate for `<strategy>:<tier>` products. Flag-gated (default OFF)
      // and fail-open; covers BOTH streaming and non-streaming (runs before the split).
      // `tierCtx` is reused at the debit site inside the idempotency handler below.
      const tierCtx = isTierBillingEnabled()
        ? extractTierContext({
            tier: chatRequest.ailin_tier,
            tierRate: chatRequest.ailin_tier_rate,
          })
        : null;
      if (tierCtx) {
        const gate = await gateTierRequest(
          organizationId,
          tierCtx,
          estimatePromptTokens(chatRequest.messages),
          chatRequest.max_tokens ?? 4096
        );
        if (!gate.ok) {
          requestLog.warn(
            { tier: tierCtx.tier, balanceUsd: gate.balanceUsd, requiredUsd: gate.requiredUsd },
            'Tier request gated: insufficient prepaid balance'
          );
          return reply.status(402).send({
            error: {
              code: 'insufficient_funds',
              type: 'insufficient_funds',
              message: `Insufficient prepaid balance for tier '${tierCtx.tier}'. Balance $${gate.balanceUsd.toFixed(4)}, required ~$${gate.requiredUsd.toFixed(4)}. Add credits to continue.`,
            },
          });
        }
      }

      try {
        // Handle streaming (no cache for streaming)
        if (chatRequest.stream) {
          return handleStreamingRequest(
            request,
            reply,
            chatRequest,
            orchestrationEngine,
            organizationId,
            userId,
            requestLog,
            requestId,
            tierCtx,
            billingOrganizationId,
            // ci#751: the gate's pre-execution hold id — threaded so a
            // client-disconnect abort on the collective path can RELEASE it
            // immediately instead of leaving it reserved until its TTL.
            walletGate.holdId,
            endUserMemory
          );
        }

        // Attempt to enqueue if queue recommends (non-streaming only).
        // NOTE: queueing returns a 202 async-acknowledgment, not the final
        // completion, so it runs BEFORE idempotency and is never cached as a
        // replayable response.
        const queueDecision = await enqueueIfNeeded(request, requestId, chatRequest);
        if (queueDecision.queued) {
          requestLog.info(
            {
              queueId: queueDecision.response?.queueId,
              position: queueDecision.response?.position,
              tier: queueDecision.response?.tier,
              systemLoad: queueDecision.response?.systemLoad,
            },
            'Request routed to queue'
          );
          return reply.status(202).send(queueDecision.response);
        }

        // Wrap the billable execution with Idempotency-Key support. Without
        // the header this is a transparent passthrough; with it, identical
        // retries replay the original 200 response instead of re-billing.
        return await withIdempotency({
          request,
          reply,
          organizationId,
          requestBody: chatRequest,
          isStreaming: false,
          handler: async () => {
            // Output moderation, anonymous audit and memory of this answer (the
            // processor holds and debits): the envelope every chat path uses.
            const envelope = new ChatExecutionEnvelope({
              path: 'non_streaming',
              request: chatRequest,
              organizationId,
              billingOrganizationId,
              userId,
              requestId,
              holdId: walletGate.holdId,
              memory: endUserMemory,
              log: requestLog,
            });
            const { response } = await executeRouteWithRetry(
              () =>
                processChatRequest({
                  chatRequest,
                  orchestrationEngine,
                  organizationId,
                  userId,
                  requestId,
                  log: requestLog,
                  billingOrganizationId: billingOrganizationId ?? undefined,
                  walletHoldId: walletGate.holdId,
                  preserveInternalIdentity: isPlatformAdminRequest(request),
                  identity: {
                    apiKeyId: (request as ExtendedFastifyRequest).apiKey?.id,
                    ipAddress: getClientIp(request),
                  },
                }),
              {
                operationName: 'POST /v1/chat/completions',
                requestId,
                log: requestLog,
                isIdempotent: true,
                maxAttempts: 3,
                baseDelayMs: 200,
                maxDelayMs: 1200,
              }
            );

            // Output moderation (V3-0005): the finished response is screened
            // before it is returned or billed. Streams are windowed instead
            // (StreamOutputModerator). A blocked response is never returned.
            const outputModeration = await envelope.moderateFinalOutput(
              typeof response?.choices?.[0]?.message?.content === 'string'
                ? response.choices[0].message.content
                : ''
            );
            if (outputModeration) {
              requestLog.warn(
                { organizationId, code: outputModeration.body.error.code },
                'Chat completion output withheld by inline moderation'
              );
              return reply.status(outputModeration.status).send(outputModeration.body);
            }

            // Debit the prepaid wallet on the user's ACTUAL tokens at the tier rate.
            // Inside the idempotency handler → idempotent replays do NOT re-bill.
            if (tierCtx) {
              await debitTierRequest(
                organizationId,
                tierCtx,
                response?.usage?.prompt_tokens ?? 0,
                response?.usage?.completion_tokens ?? 0,
                requestId
              );
            }

            // Anonymous output tripwire (non-streaming): narrow deny-list
            // backstop for the exact incident class (2026-08-20 "vadia"). Only
            // the DELIVERED payload is sanitized; the audit row below keeps the
            // full original text for investigation. Fire-and-forget — audit
            // failure never breaks the response.
            const deliveredMessage = response?.choices?.[0]?.message;
            const tripwire =
              deliveredMessage && typeof deliveredMessage.content === 'string'
                ? envelope.screenFinalAnonymousOutput(deliveredMessage.content, response.model)
                : null;
            if (tripwire && deliveredMessage) {
              deliveredMessage.content = tripwire.refusal;
            }
            envelope.recordAnonymousAudit({
              modelsServed:
                (response as { ailin_metadata?: { models_used?: string[] } } | undefined)
                  ?.ailin_metadata?.models_used ??
                (typeof response?.model === 'string' ? [response.model] : []),
              responseText:
                (tripwire ? envelope.anonymousResponseText : undefined) ??
                (response?.choices?.[0]?.message?.content as string | undefined) ??
                undefined,
              inputTokens: response?.usage?.prompt_tokens ?? 0,
              outputTokens: response?.usage?.completion_tokens ?? 0,
              status: 'success',
              metadata: { streaming: false, outputTripwire: envelope.tripwireCategory },
            });

            // Degraded (fallback-failed) responses must not masquerade as
            // success (issue #967 item 1): the engine's `[DEGRADED]`
            // placeholder used to ship as HTTP 200, so monitors, load tests
            // and client backoff never saw the failure. Explicit 503 +
            // `x-degraded` header; the body is preserved unchanged. 503 is
            // non-2xx, so the idempotency layer does not cache it as a
            // replayable success — a client retry re-executes, which is
            // correct for a failed request.
            const degradedSurface = degradedHttpStatus(response?.ailin_metadata);
            for (const [header, value] of Object.entries(degradedSurface.headers)) {
              reply.header(header, value);
            }
            if (degradedSurface.status !== 200) {
              requestLog.warn(
                {
                  requestId,
                  degraded_reason: degradedSurface.headers[DEGRADED_REASON_HEADER],
                },
                'Chat completion delivered the degraded placeholder: 503 + x-degraded'
              );
            } else {
              // Successful, moderated, non-degraded answer: remember the end
              // user's own turn (never the answer).
              envelope.commitMemory();
            }
            return { httpStatus: degradedSurface.status, body: response };
          },
        });
      } catch (error: unknown) {
        const durationMs = Date.now() - startTime;
        const errorObj = error instanceof Error ? error : new Error(String(error));

        // Extract error details safely using type guards
        const { extractStatusCode } = await import('@/utils/type-guards');
        const statusCode = extractStatusCode(error);

        const errorMessage =
          error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : 'An unexpected error occurred';

        const errorStack = error instanceof Error ? error.stack : undefined;

        // Log error details for debugging
        requestLog.error(
          {
            error: errorMessage,
            stack: errorStack,
            statusCode: statusCode,
            errorType: error instanceof Error ? error.constructor.name : typeof error,
            errorName: error instanceof Error ? error.name : undefined,
          },
          'Chat completion failed'
        );

        // Log error to database asynchronously (don't await - non-blocking)
        const requestLogger = getRequestLogger();
        requestLogger
          .logError(
            organizationId,
            userId,
            requestId,
            '/v1/chat/completions',
            'POST',
            errorObj,
            durationMs,
            chatRequest,
            {
              apiKeyId: (request as ExtendedFastifyRequest).apiKey?.id,
              ipAddress: getClientIp(request),
            }
          )
          .catch((logError: unknown) => {
            const logErrorMessage = logError instanceof Error ? logError.message : String(logError);
            requestLog.error({ error: logErrorMessage }, 'Failed to log error to database');
          });

        // Handle specific error status codes
        if (statusCode === 429) {
          return reply
            .code(429)
            .type('application/json')
            .send({
              error: {
                code: 'rate_limit_exceeded',
                message: 'Rate limit exceeded. Please try again later.',
              },
            });
        }

        if (statusCode === 401) {
          return reply
            .code(401)
            .type('application/json')
            .send({
              error: {
                code: 'unauthorized',
                message: 'Invalid or missing authentication.',
              },
            });
        }

        if (statusCode && statusCode >= 400 && statusCode < 500) {
          const { extractErrorCodeFromObject } = await import('@/utils/type-guards');
          const clientErrorCode = extractErrorCodeFromObject(error) || 'bad_request';
          return reply
            .code(statusCode)
            .type('application/json')
            .send({
              error: {
                code: clientErrorCode,
                message: errorMessage || 'Request could not be processed',
              },
            });
        }

        // Handle Prisma errors specifically
        const { extractErrorCodeFromObject } = await import('@/utils/type-guards');
        const prismaCode = extractErrorCodeFromObject(error);
        if (prismaCode === 'P2002') {
          return reply
            .code(409)
            .type('application/json')
            .send({
              error: {
                code: 'duplicate_entry',
                message: 'A record with this value already exists',
              },
            });
        }
        if (prismaCode === 'P2003' || prismaCode === 'P2014') {
          return reply
            .code(400)
            .type('application/json')
            .send({
              error: {
                code: 'foreign_key_constraint',
                message: 'Invalid reference to related record',
              },
            });
        }
        if (prismaCode === 'P2025') {
          return reply
            .code(404)
            .type('application/json')
            .send({
              error: {
                code: 'record_not_found',
                message: 'The requested record was not found',
              },
            });
        }

        // Default error response - ensure proper serialization
        const errorResponse: {
          error: {
            code: string;
            message: string;
            stack?: string;
          };
        } = {
          error: {
            code: 'internal_error',
            message: errorMessage || 'An unexpected error occurred',
          },
        };

        // Add stack trace in development
        if (isDevelopment && errorStack) {
          errorResponse.error.stack = errorStack;
        }

        return reply.code(500).type('application/json').send(errorResponse);
      }
    }
  );
}

// The streaming half of the route lives in chat-streaming-handler.ts.
export {
  STREAMING_MEDIA_GATE_TEXT_CAP,
  detectStreamingMediaGateModalities,
  detectStreamingMediaGateModality,
  extractLastUserTurnTextForMediaGate,
} from './chat-streaming-handler';

/**
 * Register provider-capability discovery endpoints.
 *
 * Registers exactly one route: `GET /v1/provider-capabilities`. It reads the
 * provider registry's cached provider snapshot (never live adapter I/O per
 * request) and needs no orchestration engine, which is why this function takes
 * none. `options` only tunes the model-listing fallback (see
 * `provider-capabilities.ts`); production passes none.
 *
 * `POST /v1/chat/completions/intelligent` and `POST /v1/analyze-requirements`
 * used to be registered here; both were removed on 2026-08-03. The retraction
 * is recorded in `docs/guides/migration-guide.md` ("Removed Endpoints") in this
 * repo, and in the public changelog (`reference/changelog.mdx`) in the separate
 * `guide` repo — this repo has no CHANGELOG file. Use `POST /v1/chat/completions`
 * with `model: "auto"`, which runs the same selection through the canonical
 * orchestration engine (with cost accounting and billing the removed routes
 * never had).
 */
export async function registerCapabilityRoutes(
  fastify: FastifyInstance,
  options: CapabilityRoutesOptions = {}
): Promise<void> {
  const resolveFallbackModels = createFallbackModelsResolver(options.fallbackModels);

  /**
   * GET /v1/provider-capabilities
   * Returns all available providers and their capabilities
   */
  fastify.get(
    '/v1/provider-capabilities',
    {
      schema: {
        description: 'Get all available providers and their model capabilities',
        tags: ['capabilities'],
        response: {
          200: {
            type: 'object',
            properties: {
              providers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    displayName: { type: 'string' },
                    status: { type: 'string' },
                    modelCount: { type: 'number' },
                    availability: {
                      type: 'object',
                      properties: {
                        status: { type: 'string' },
                        reason: { type: 'string' },
                        missingEnv: { type: 'array', items: { type: 'string' } },
                        lastUpdated: { type: 'string' },
                      },
                    },
                    models: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' },
                          name: { type: 'string' },
                          capabilities: { type: 'array', items: { type: 'string' } },
                          contextWindow: { type: 'number' },
                          inputCostPer1k: { type: 'number' },
                          outputCostPer1k: { type: 'number' },
                        },
                      },
                    },
                  },
                },
              },
              summary: {
                type: 'object',
                properties: {
                  totalProviders: { type: 'number' },
                  totalModels: { type: 'number' },
                  capabilityCounts: {
                    type: 'object',
                    additionalProperties: { type: 'number' },
                  },
                  availability: {
                    type: 'object',
                    additionalProperties: {
                      type: 'object',
                      properties: {
                        status: { type: 'string' },
                        reason: { type: 'string' },
                        missingEnv: {
                          type: 'array',
                          items: { type: 'string' },
                        },
                        lastUpdated: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
          500: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
      },
      preHandler: [_authenticate],
    },
    async (_request, reply) => {
      const requestLog = logger.child({
        endpoint: '/v1/provider-capabilities',
      });

      try {
        const payload = await readProviderCapabilities({
          registry: getProviderRegistry(),
          availabilitySnapshot: providerAvailabilityService.getSnapshot(),
          resolveFallbackModels,
          log: requestLog,
        });

        return reply.send(payload);
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        requestLog.error({ error: errorMessage }, 'Failed to get provider capabilities');
        return reply.status(500).send({
          error: {
            code: 'capabilities_fetch_failed',
            message: errorMessage,
          },
        });
      }
    }
  );
}
