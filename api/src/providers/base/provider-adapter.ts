// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Base Provider Adapter Interface
 * All provider adapters must implement this interface
 */

import type {
  ChatRequest,
  ChatResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  Model,
  Provider,
  Usage,
} from '@/types';
import type {
  AudioTTSRequest,
  AudioTTSResponse,
  AudioSTTRequest,
  AudioSTTResponse,
  ImageGenRequest,
  ImageGenResponse,
  ImageEditRequest,
  ImageEditResponse,
  ImageVariationRequest,
  ImageVariationResponse,
  VideoGenRequest,
  VideoGenResponse,
  MusicGenRequest,
  MusicGenResponse,
  VisionRequest,
  VisionResponse,
  ModerationRequest,
  ModerationResponse,
  RerankRequest,
  RerankResponse,
} from '@/types/model-client';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import {
  distributedBulkheadManager,
  type BulkheadLike,
} from '@/core/resilience/distributed-bulkhead';
import { distributedCircuitBreakerManager } from '@/core/resilience/distributed-circuit-breaker';
import { tokenBucketManager } from '@/core/resilience/token-bucket-limiter';
import { providerTpmRejectedTotal } from '@/observability/ci-metrics';
import { priceUsageByClass } from './token-class-cost';
import { maskCredentials } from './error-redaction';

/**
 * Health check result
 */
export interface HealthCheckResult {
  healthy: boolean;
  latency?: number;
  error?: string;
  checkedAt: Date;
}

/**
 * Provider balance/credit check result
 */
export interface BalanceCheckResult {
  hasCredits: boolean;
  balance?: number;
  currency?: string;
}

/**
 * Provider configuration
 */
export interface ProviderConfig {
  apiKey: string;
  baseUrl?: string;
  organization?: string;
  timeout?: number;
  maxRetries?: number;
  retryDelay?: number;
  /** Scale-to-100k Phase 2: optional additional keys, rotated alongside apiKey. See @/types ProviderConfig. */
  apiKeyPool?: string[];
}

/**
 * Wire protocol a provider speaks for a realtime, bidirectional audio session.
 * These are TRANSPORTS, not capabilities: `realtime` / `realtime_audio` /
 * `audio_to_audio` in the ontology say what the session does; this says how
 * the bytes get there.
 *
 *  - `openai-realtime-ws`: WebSocket to `/realtime`, `Authorization: Bearer`,
 *    JSON client/server events (`session.update`,
 *    `input_audio_buffer.append`, `response.audio.delta`, …).
 *  - `google-live-ws`: WebSocket to the Live API `BidiGenerateContent`
 *    endpoint, `setup` handshake then `realtimeInput` / `serverContent`.
 */
export type RealtimeTransportKind = 'openai-realtime-ws' | 'google-live-ws';

export interface RealtimeTransportSupport {
  /** `null` = this provider has no realtime transport the gateway can bridge. */
  readonly kind: RealtimeTransportKind | null;
  /** Vendor documentation for the protocol. MANDATORY when `kind` is set. */
  readonly evidenceUrl?: string;
}

/**
 * Declared NATIVE speaker-diarization support for a provider's transcription
 * API. See `ProviderAdapter.getDiarizationSupport()`.
 */
export interface DiarizationSupport {
  /**
   * True only when the provider's own API returns speaker labels in response
   * to a documented request parameter. Prompt-level "please label speakers"
   * does NOT qualify — that produces invented labels.
   */
  readonly native: boolean;
  /**
   * Vendor documentation URL proving the parameter exists. MANDATORY whenever
   * `native` is true; this is the audit trail that separates a verified claim
   * from an optimistic one.
   */
  readonly evidenceUrl?: string;
  /** Documented request parameter(s) the adapter sets. Diagnostics only. */
  readonly requestParameters?: readonly string[];
  /** True when the provider accepts a caller-supplied speaker count hint. */
  readonly acceptsSpeakerCountHint?: boolean;
}

/**
 * Abstract base class for all provider adapters
 */
export abstract class ProviderAdapter {
  protected config: ProviderConfig;
  protected name: string;
  protected displayName: string;
  protected bulkhead!: BulkheadLike; // Bulkhead instance for resource isolation — distributed (fleet-wide), scale-to-100k Phase 2
  protected circuitBreaker!: ReturnType<typeof distributedCircuitBreakerManager.getBreaker>; // Circuit breaker for failure protection (v5.0)
  protected adaptiveTimeout: {
    currentTimeout: number;
    lastUpdate: number;
    recordLatency?: (latency: number) => Promise<void>;
  } | null = null; // Adaptive timeout tracker (v5.0)

  /** Public read access to the provider's registry key (balance probing, jobs).
   *  Named `adapterKey` because several subclasses already declare a
   *  `providerName` field and TypeScript forbids redeclaring it. */
  get adapterKey(): string {
    return this.name;
  }

  constructor(name: string, displayName: string, config: ProviderConfig) {
    this.name = name;
    this.displayName = displayName;
    this.config = {
      timeout: 60000, // 60s default
      maxRetries: 3,
      retryDelay: 1000, // 1s
      ...config,
    };

    // Initialize bulkhead for this provider (v5.0 - INTEGRATED)
    this.initializeBulkhead();
  }

  /**
   * Get API key for external client construction (realtime sessions, fine-tuning
   * clients). Never log or serialize the result; access is trace-logged.
   */
  getApiKey(): string {
    logger.trace({ provider: this.name }, 'credential accessed via getApiKey');
    return this.config.apiKey;
  }

  private poolRotationIndex = 0;

  /**
   * All configured keys for this provider — apiKey plus any apiKeyPool
   * entries, deduplicated. Adapters that support multi-account rotation
   * (see the OpenAI adapter for the reference implementation) use this list
   * to build multiple upstream clients/credentials instead of just one.
   */
  protected getAllApiKeys(): string[] {
    const keys = [this.config.apiKey, ...(this.config.apiKeyPool ?? [])].filter(
      (k): k is string => typeof k === 'string' && k.length > 0
    );
    return Array.from(new Set(keys));
  }

  /**
   * Round-robin the next key/index across getAllApiKeys(). Stateful per
   * adapter instance — fine for spreading load across accounts, NOT a
   * fleet-wide-fair mechanism (each replica rotates independently). That's
   * an acceptable tradeoff here: the goal is to avoid pinning 100% of a
   * provider's traffic to a single account, not to perfectly balance load
   * across accounts fleet-wide.
   */
  protected nextPoolIndex(poolSize: number): number {
    const index = this.poolRotationIndex % Math.max(1, poolSize);
    this.poolRotationIndex++;
    return index;
  }

  /**
   * Initialize bulkhead pattern and circuit breaker for this provider
   * Provides resource isolation and failure protection
   */
  private initializeBulkhead(): void {
    try {
      // Configure bulkhead based on provider tier
      const config = this.getBulkheadConfig();
      this.bulkhead = distributedBulkheadManager.getBulkhead(this.name, config);

      // Configure circuit breaker for this provider
      this.circuitBreaker = distributedCircuitBreakerManager.getBreaker(
        `${this.name}-api`,
        'llm-provider'
      );

      logger.info(
        { provider: this.name, bulkhead: config },
        '✅ Bulkhead + Circuit Breaker enabled'
      );
    } catch (error) {
      logger.warn(
        { provider: this.name, error },
        '⚠️ Resilience patterns initialization failed, continuing without'
      );
    }
  }

  /**
   * Get bulkhead configuration for this provider
   */
  protected getBulkheadConfig(): {
    maxConcurrent: number;
    maxQueueSize: number;
    queueTimeout: number;
  } {
    // Tier-based configuration
    const tierConfigs: Record<
      string,
      { maxConcurrent: number; maxQueueSize: number; queueTimeout: number }
    > = {
      openai: { maxConcurrent: 20, maxQueueSize: 100, queueTimeout: 60000 },
      anthropic: { maxConcurrent: 20, maxQueueSize: 100, queueTimeout: 60000 },
      google: { maxConcurrent: 20, maxQueueSize: 100, queueTimeout: 60000 },
      deepseek: { maxConcurrent: 10, maxQueueSize: 50, queueTimeout: 45000 },
      mistral: { maxConcurrent: 15, maxQueueSize: 75, queueTimeout: 50000 },
      xai: { maxConcurrent: 10, maxQueueSize: 50, queueTimeout: 45000 },
      cohere: { maxConcurrent: 10, maxQueueSize: 50, queueTimeout: 45000 },
      nvidia: { maxConcurrent: 15, maxQueueSize: 75, queueTimeout: 55000 },
      'nvidia-hub': { maxConcurrent: 15, maxQueueSize: 75, queueTimeout: 55000 },
      aihubmix: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      novita: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      moonshot: { maxConcurrent: 15, maxQueueSize: 75, queueTimeout: 55000 },
      minimax: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      jina: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      friendli: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      aiml: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      imagerouter: { maxConcurrent: 8, maxQueueSize: 40, queueTimeout: 45000 },
      openrouter: { maxConcurrent: 20, maxQueueSize: 100, queueTimeout: 60000 },
      orqai: { maxConcurrent: 18, maxQueueSize: 90, queueTimeout: 60000 },
      edenai: { maxConcurrent: 12, maxQueueSize: 60, queueTimeout: 50000 },
      heliconeai: { maxConcurrent: 15, maxQueueSize: 75, queueTimeout: 55000 },
    };

    const base = tierConfigs[this.name] || {
      maxConcurrent: 10,
      maxQueueSize: 50,
      queueTimeout: 30000,
    };

    // Scale-to-100k Phase 2: per-provider ceiling should be a config value,
    // not a hardcoded constant that only a code change can adjust. Optional
    // JSON override, e.g.:
    //   PROVIDER_BULKHEAD_LIMITS={"openai":{"maxConcurrent":80}}
    // Merges over (not replaces) the built-in defaults above, so operators
    // can tune a single provider without restating every field/provider.
    const override = this.getBulkheadOverride();
    return override ? { ...base, ...override } : base;
  }

  private getBulkheadOverride(): Partial<{
    maxConcurrent: number;
    maxQueueSize: number;
    queueTimeout: number;
  }> | null {
    const raw = process.env.PROVIDER_BULKHEAD_LIMITS;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<
        string,
        Partial<{
          maxConcurrent: number;
          maxQueueSize: number;
          queueTimeout: number;
        }>
      >;
      return parsed[this.name] ?? null;
    } catch (error) {
      logger.warn(
        { provider: this.name, error },
        'PROVIDER_BULKHEAD_LIMITS is not valid JSON — ignoring override'
      );
      return null;
    }
  }

  /**
   * TPM (tokens-per-minute) budget for this provider — scale-to-100k Phase 2
   * follow-up (issue #152). Distinct from the bulkhead's concurrency cap:
   * this bounds total token throughput over time, not simultaneous calls.
   * Sized conservatively by default; override per-provider via
   * PROVIDER_TPM_LIMITS (JSON env, same merge pattern as
   * PROVIDER_BULKHEAD_LIMITS).
   */
  protected getTpmConfig(): { capacity: number; refillRatePerSecond: number } {
    const tierConfigs: Record<string, { capacity: number; refillRatePerSecond: number }> = {
      openai: { capacity: 450_000, refillRatePerSecond: 7_500 }, // 450k burst, ~450k/min sustained
      anthropic: { capacity: 400_000, refillRatePerSecond: 6_667 },
      google: { capacity: 400_000, refillRatePerSecond: 6_667 },
    };

    const base = tierConfigs[this.name] || { capacity: 150_000, refillRatePerSecond: 2_500 };
    const override = this.getTpmOverride();
    return override ? { ...base, ...override } : base;
  }

  private getTpmOverride(): Partial<{ capacity: number; refillRatePerSecond: number }> | null {
    const raw = process.env.PROVIDER_TPM_LIMITS;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Record<
        string,
        Partial<{ capacity: number; refillRatePerSecond: number }>
      >;
      return parsed[this.name] ?? null;
    } catch (error) {
      logger.warn(
        { provider: this.name, error },
        'PROVIDER_TPM_LIMITS is not valid JSON — ignoring override'
      );
      return null;
    }
  }

  /**
   * Consume `estimatedTokens` from this provider's fleet-wide TPM budget.
   * Throws if the budget is exhausted. Called from executeThroughBulkhead
   * BEFORE acquiring a bulkhead lease — a TPM-limited request shouldn't hold
   * a concurrency slot while doing nothing.
   */
  private async consumeTpmBudget(estimatedTokens: number): Promise<void> {
    const { capacity, refillRatePerSecond } = this.getTpmConfig();
    const bucket = tokenBucketManager.getBucket('provider-tpm', this.name, {
      capacity,
      refillRate: refillRatePerSecond,
    });
    const allowed = await bucket.consume(estimatedTokens);
    if (!allowed) {
      providerTpmRejectedTotal.inc({ provider: this.name });
      throw new Error(
        `Provider ${this.name} TPM budget exhausted (requested ${estimatedTokens} tokens, capacity ${capacity}/${refillRatePerSecond}/s). Try again later.`
      );
    }
  }

  /**
   * Reconcile a TPM reservation with actual usage (see TokenBucket.refund).
   * The up-front estimate reserves prompt + full max_tokens; after the call
   * returns, the unused surplus (estimate − actual) goes back to the bucket.
   * Without this, a 128k-output model reserves ~129k per call while using a
   * few thousand, collapsing the provider's sustainable call rate to
   * capacity/max_tokens per minute — observed in prod as the anthropic tier
   * exhausting within one experiment burst (2026-11-02, A07 singles).
   *
   * Refunds only when the actual usage is known (> 0): an unknown-usage
   * response keeps its full reservation (conservative by design).
   */
  protected async refundTpmSurplus(
    estimatedTokens: number | undefined,
    actualTokens: number | undefined
  ): Promise<void> {
    if (
      typeof estimatedTokens !== 'number' ||
      estimatedTokens <= 0 ||
      typeof actualTokens !== 'number' ||
      actualTokens <= 0
    ) {
      return;
    }
    const surplus = Math.floor(estimatedTokens - actualTokens);
    if (surplus <= 0) return;
    const { capacity, refillRatePerSecond } = this.getTpmConfig();
    const bucket = tokenBucketManager.getBucket('provider-tpm', this.name, {
      capacity,
      refillRate: refillRatePerSecond,
    });
    await bucket.refund(surplus);
  }

  /**
   * Get provider name
   */
  getName(): string {
    return this.name;
  }

  /**
   * Get provider display name
   */
  getDisplayName(): string {
    return this.displayName;
  }

  /**
   * Get provider information
   */
  abstract getProvider(): Promise<Provider>;

  /**
   * Get available models
   */
  abstract getModels(): Promise<Model[]>;

  /**
   * Chat completion (non-streaming)
   * Note: Actual implementations should call this.executeThroughBulkhead()
   *
   * @param options.signal Optional cancellation signal. When aborted, an
   * implementation SHOULD abort its underlying HTTP request rather than let
   * it run to completion in the background — a caller that aborted has
   * already given up on the result. Adapters that haven't been wired for
   * cancellation yet may safely ignore this (existing callers omit it).
   */
  abstract chatCompletion(
    request: ChatRequest,
    options?: { signal?: AbortSignal }
  ): Promise<ChatResponse>;

  /**
   * Execute operation through full resilience stack (v5.0 - INTEGRATED)
   * TPM budget (if estimatedTokens given) → Bulkhead → Circuit Breaker → Operation
   *
   * @param estimatedTokens Optional token-cost estimate for this call. When
   * provided, consumes from the provider's fleet-wide TPM budget before
   * attempting to acquire a bulkhead lease (scale-to-100k Phase 2 follow-up,
   * issue #152). Omit to keep the prior concurrency-only behavior — existing
   * call sites that don't estimate token cost are unaffected.
   */
  protected async executeThroughBulkhead<T>(
    operation: () => Promise<T>,
    operationName: string = 'operation',
    estimatedTokens?: number
  ): Promise<T> {
    const startTime = Date.now();

    if (typeof estimatedTokens === 'number' && estimatedTokens > 0) {
      await this.consumeTpmBudget(estimatedTokens);
    }

    try {
      // Layer 1: Bulkhead (resource isolation)
      const bulkheadOperation = async () => {
        // Layer 2: Circuit Breaker (failure protection)
        if (this.circuitBreaker) {
          return await this.circuitBreaker.execute(operation);
        }
        return await operation();
      };

      let result: T;
      if (this.bulkhead) {
        result = await this.bulkhead.execute(bulkheadOperation);
      } else {
        result = await bulkheadOperation();
      }

      // Record latency for adaptive timeouts
      const latency = Date.now() - startTime;
      if (this.adaptiveTimeout && this.adaptiveTimeout.recordLatency) {
        await this.adaptiveTimeout.recordLatency(latency).catch(() => {});
      }

      return result;
    } catch (error) {
      const latency = Date.now() - startTime;

      // Record latency even on failure
      if (this.adaptiveTimeout && this.adaptiveTimeout.recordLatency) {
        await this.adaptiveTimeout.recordLatency(latency).catch(() => {});
      }

      logger.warn(
        {
          provider: this.name,
          operation: operationName,
          latency,
          error: getErrorMessage(error),
        },
        'Resilience stack rejected operation'
      );
      throw error;
    }
  }

  /**
   * Chat completion (streaming)
   */
  abstract chatCompletionStream(request: ChatRequest): AsyncGenerator<ChatResponse, void, unknown>;

  /**
   * Generate embeddings
   */
  abstract generateEmbeddings(request: EmbeddingRequest): Promise<EmbeddingResponse>;

  /**
   * Health check
   */
  abstract healthCheck(): Promise<HealthCheckResult>;

  /**
   * Check provider balance/credits.
   * Optional — providers without a balance API should leave the default (returns null).
   * Returning null means "unable to check"; returning { hasCredits: false } means "confirmed no credits".
   */
  async checkBalance(): Promise<BalanceCheckResult | null> {
    return null;
  }

  /**
   * Calculate cost for a request/response
   */
  abstract calculateCost(model: Model, inputTokens: number, outputTokens: number): number;

  /** Cost of a whole usage, cache classes at their own rates (token-class-cost.ts). */
  calculateUsageCost(model: Model, usage: Partial<Usage> | undefined | null): number {
    return priceUsageByClass(model, this.name, usage, (m, i, o) => this.calculateCost(m, i, o)).costUsd;
  }

  /**
   * Normalize model name (convert provider-specific to standard)
   * Can be async for adapters that need to fetch model info
   */
  abstract normalizeModelName(modelName: string): string | Promise<string>;

  /**
   * Text-to-Speech (TTS)
   * Converts text to audio
   *
   * @returns AudioTTSResponse with audio buffer
   * @throws Error if provider doesn't support TTS or if request fails
   */
  // Base-class default implementations throw because the capability is not
  // supported by every provider. Parameters are intentionally unused at this
  // layer (subclasses that override use them with non-prefixed names —
  // TypeScript permits parameter renaming in overrides).
  async textToSpeech(_model: Model, _request: AudioTTSRequest): Promise<AudioTTSResponse> {
    throw new Error(
      `${this.name}: textToSpeech not implemented. Provider does not support TTS capability.`
    );
  }

  /**
   * Speech-to-Text (STT)
   * Transcribes audio to text
   *
   * @returns AudioSTTResponse with transcribed text
   * @throws Error if provider doesn't support STT or if request fails
   */
  async speechToText(_model: Model, _request: AudioSTTRequest): Promise<AudioSTTResponse> {
    throw new Error(
      `${this.name}: speechToText not implemented. Provider does not support STT capability.`
    );
  }

  /**
   * Whether this provider's transcription API performs speaker diarization
   * NATIVELY — i.e. the upstream returns per-word or per-utterance speaker
   * labels because a request parameter asked it to.
   *
   * Why this is a declaration and not an inference: every STT provider can be
   * *asked* for speaker labels in a prompt, and most will happily invent them.
   * The `diarization` capability is therefore gated on this method returning
   * `native: true`, and `AudioOrchestrationService` fails closed rather than
   * transcribing with a provider that would return an unlabelled transcript
   * the caller could mistake for a diarized one.
   *
   * Overriding this WITHOUT an `evidenceUrl` pointing at the vendor's own
   * documentation for the parameter is a contract violation — the
   * `diarization-support-contract` test asserts the pair.
   *
   * Default: not supported. Subclasses opt in.
   */
  getDiarizationSupport(): DiarizationSupport {
    return { native: false };
  }

  /**
   * The realtime WebSocket transport this provider exposes, if any.
   *
   * `/v1/realtime` bridges a client session to a provider session. Which wire
   * protocol to speak upstream is a PROVIDER fact, so it is declared here
   * rather than inferred from a provider-name list in the route — a new
   * realtime provider becomes bridgeable by overriding this method and
   * nothing else.
   *
   * Default: no transport. The gateway then serves the session with its own
   * composite STT→chat→TTS pipeline instead.
   */
  getRealtimeTransport(): RealtimeTransportSupport {
    return { kind: null };
  }

  /**
   * Whether this adapter translates a `video_url` content part into the
   * provider's own video input, so the model sees the whole clip. Default:
   * no. An adapter that does not know the part drops it, which is why the
   * native video path (`video-native-understanding.ts`) only sends the request
   * to adapters that declare it.
   */
  supportsNativeVideoInput(): boolean {
    return false;
  }

  /**
   * Image Generation
   * Generates images from text prompts
   *
   * @returns ImageGenResponse with image buffer or URL
   * @throws Error if provider doesn't support image generation or if request fails
   */
  async imageGenerate(_model: Model, _request: ImageGenRequest): Promise<ImageGenResponse> {
    throw new Error(
      `${this.name}: imageGenerate not implemented. Provider does not support image generation capability.`
    );
  }

  /**
   * Image Edit
   * Edits images based on prompt and optional mask
   *
   * @param model Model to use
   * @param request Request with image, mask, and prompt
   * @returns ImageEditResponse with edited image
   * @throws Error if provider doesn't support image editing
   */
  abstract imageEdit(model: Model, request: ImageEditRequest): Promise<ImageEditResponse>;

  /**
   * Image Variations
   * Creates variations of an existing image
   *
   * @param model Model to use
   * @param request Request with source image
   * @returns ImageVariationResponse with variation images
   * @throws Error if provider doesn't support image variations
   */
  abstract imageVariation(
    model: Model,
    request: ImageVariationRequest
  ): Promise<ImageVariationResponse>;

  /**
   * Video Generation
   * Generates videos from prompt and optional conditioning media
   */
  async videoGenerate(_model: Model, _request: VideoGenRequest): Promise<VideoGenResponse> {
    throw new Error(
      `${this.name}: videoGenerate not implemented. Provider does not support video generation capability.`
    );
  }

  /**
   * Music Generation (2026-09-06)
   * Generates a musical composition from a text prompt or structured
   * composition plan. Distinct from `textToSpeech` — no spoken text input,
   * minutes-long output, provider-shaped composition plans.
   */
  async generateMusic(_model: Model, _request: MusicGenRequest): Promise<MusicGenResponse> {
    throw new Error(
      `${this.name}: generateMusic not implemented. Provider does not support music generation capability.`
    );
  }

  /**
   * Web Search
   * Performs web search for grounding
   *
   * @param model Model with web_search capability
   * @param request Search request
   * @returns Search results
   * @throws Error if provider doesn't support web search
   */
  async webSearch(
    _model: Model,
    _request: { query: string; maxResults?: number; options?: Record<string, unknown> }
  ): Promise<{ text: string; raw: unknown }> {
    throw new Error(
      `${this.name}: webSearch not implemented. Provider does not support web search capability.`
    );
  }

  /**
   * Content Moderation
   * Classifies content for policy violations
   *
   * @param model Model with moderation capability
   * @param request Moderation request
   * @returns Moderation result
   * @throws Error if provider doesn't support moderation
   */
  abstract moderate(model: Model, request: ModerationRequest): Promise<ModerationResponse>;

  /**
   * Document reranking (cross-encoder second stage of retrieval).
   *
   * Deliberately NOT given a base fallback: unlike `vision()`, which can be
   * emulated on top of `chatCompletion`, there is no honest way to fake a
   * cross-encoder. An LLM asked to "score these documents" is a different
   * (slower, pricier, unranked) operation, and pretending otherwise would
   * re-introduce the advertise-then-react failure mode the operability layer
   * exists to prevent. Providers that cannot rerank must keep throwing here
   * so `isAdapterMethodImplemented` reports them as non-rerank.
   *
   * @param model Model with the `reranking` capability
   * @param request Query + candidate documents
   * @returns Documents ordered by descending relevance, indices referring to
   *          the ORIGINAL request order
   * @throws Error if the provider does not support reranking
   */
  async rerank(_model: Model, _request: RerankRequest): Promise<RerankResponse> {
    throw new Error(
      `${this.name}: rerank not implemented. Provider does not support reranking capability.`
    );
  }

  /**
   * Vision (Image Understanding)
   * Analyzes images and answers questions
   *
   * @param model Model with vision capability
   * @param request Vision request with image and prompt
   * @returns VisionResponse with analysis
   * @throws Error if provider doesn't support vision
   */
  async vision(model: Model, request: VisionRequest): Promise<VisionResponse> {
    const toImageUrl = (image: Buffer | string): string => {
      if (Buffer.isBuffer(image)) {
        return `data:image/png;base64,${image.toString('base64')}`;
      }

      const trimmed = image.trim();
      if (!trimmed) {
        throw new Error(`${this.name}: vision request image is empty`);
      }

      if (
        trimmed.startsWith('http://') ||
        trimmed.startsWith('https://') ||
        trimmed.startsWith('data:')
      ) {
        return trimmed;
      }

      // Best-effort fallback for base64-only payloads.
      if (/^[A-Za-z0-9+/=\r\n]+$/.test(trimmed) && trimmed.length > 32) {
        return `data:image/png;base64,${trimmed.replace(/\s+/g, '')}`;
      }

      return trimmed;
    };

    const imageUrl = toImageUrl(request.image);
    const response = await this.chatCompletion({
      model: model.name || model.id,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: request.prompt },
            {
              type: 'image_url',
              image_url: {
                url: imageUrl,
                detail:
                  typeof request.options?.detail === 'string' &&
                  (request.options.detail === 'low' ||
                    request.options.detail === 'high' ||
                    request.options.detail === 'auto')
                    ? request.options.detail
                    : 'auto',
              },
            },
          ],
        },
      ],
      temperature:
        typeof request.options?.temperature === 'number' ? request.options.temperature : 0.2,
      max_tokens:
        typeof request.options?.max_tokens === 'number' ? request.options.max_tokens : 1024,
    });

    const firstChoice = response.choices?.[0];
    const messageContent = firstChoice?.message?.content;
    const content = this.extractTextFromChatContent(messageContent);

    return {
      content,
      raw: response,
    };
  }

  /**
   * Extract text from assistant message content that may be string or multimodal array.
   */
  protected extractTextFromChatContent(content: unknown): string {
    if (typeof content === 'string') {
      return content;
    }

    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (!part || typeof part !== 'object') return '';
          const textDescriptor = Object.getOwnPropertyDescriptor(part, 'text');
          return typeof textDescriptor?.value === 'string' ? textDescriptor.value : '';
        })
        .filter((segment) => segment.length > 0)
        .join('\n')
        .trim();
    }

    return '';
  }

  /**
   * Validate configuration
   */
  protected validateConfig(): void {
    if (!this.config.apiKey) {
      throw new Error(`${this.name}: API key is required`);
    }
  }

  /**
   * Retry logic with exponential backoff.
   *
   * The entire retry sequence is routed through the resilience stack
   * (bulkhead → circuit breaker → adaptive timeout) via
   * {@link executeThroughBulkhead}. Wrapping the whole loop — rather than
   * each individual attempt — is deliberate and required for correct
   * fast-fail behavior: when the circuit breaker is OPEN,
   * `executeThroughBulkhead` rejects immediately, so the retry loop never
   * runs and never sleeps through its exponential backoff. Per-attempt
   * wrapping would instead let the loop catch the open-circuit error and
   * back off, defeating the fast-fail. On the happy path the supplied
   * `operation` still runs exactly once and returns identically.
   */
  protected async withRetry<T>(
    operation: () => Promise<T>,
    operationName: string,
    estimatedTokens?: number,
    signal?: AbortSignal
  ): Promise<T> {
    return this.executeThroughBulkhead(
      async () => {
        const maxRetries = this.config.maxRetries || 3;
        let lastError: Error | undefined;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          // Re-check right before firing the next attempt: abort can land
          // while we're asleep in the backoff below (routine — the
          // collective per-call timeout commonly lands a retry's backoff
          // sleep across the abort boundary), and without this the loop
          // wakes up and fires one more HTTP call anyway — sometimes fully
          // uncancelled, for endpoints that don't forward `signal` (e.g.
          // OpenAI's responses/images/embeddings/audio).
          //
          // Must throw a genuine AbortError here, not lastError as-is:
          // lastError is whatever real error failed on the previous attempt
          // (e.g. ECONNRESET, HTTP 500) and its .name is never 'AbortError',
          // so base-strategy.ts's wasDeliberatelyCancelled check (error.name
          // === 'AbortError' && signal?.aborted) would misclassify this
          // deliberate cancellation as a genuine provider failure and poison
          // provider health / trip the near-zero-skip logic. Synthesize the
          // same DOMException('AbortError') shape a real aborted fetch/SDK
          // call would throw, preserving the original failure's message for
          // debuggability.
          if (signal?.aborted) {
            throw new DOMException(lastError?.message ?? 'Aborted', 'AbortError');
          }

          try {
            return await operation();
          } catch (error) {
            lastError = error as Error;

            // Deliberate cancellation — retrying just re-issues a call the
            // caller already gave up on; rethrow immediately, preserving
            // AbortError so callers can tell this apart from a real failure.
            if (signal?.aborted) {
              throw error;
            }

            // Don't retry on client errors (4xx)
            if (this.isClientError(error)) {
              throw error;
            }

            // Don't retry if we've exhausted attempts
            if (attempt === maxRetries) {
              break;
            }

            // Exponential backoff
            const delay = this.config.retryDelay! * Math.pow(2, attempt);
            if (signal?.aborted) {
              throw lastError; // don't sleep through backoff either
            }
            await this.sleep(delay);
          }
        }

        throw new Error(
          `${this.name}: ${operationName} failed after ${maxRetries + 1} attempts: ${lastError?.message}`
        );
      },
      operationName,
      estimatedTokens
    );
  }

  /**
   * Check if error is a client error (4xx) that shouldn't be retried
   */
  protected isClientError(error: unknown): boolean {
    if (typeof error === 'object' && error !== null) {
      // Safely extract status/statusCode without type assertions
      let statusCode: number | null = null;

      const statusDescriptor = Object.getOwnPropertyDescriptor(error, 'status');
      if (statusDescriptor && typeof statusDescriptor.value === 'number') {
        statusCode = statusDescriptor.value;
      }

      if (statusCode === null) {
        const statusCodeDescriptor = Object.getOwnPropertyDescriptor(error, 'statusCode');
        if (statusCodeDescriptor && typeof statusCodeDescriptor.value === 'number') {
          statusCode = statusCodeDescriptor.value;
        }
      }

      return statusCode !== null && statusCode >= 400 && statusCode < 500;
    }
    return false;
  }

  /**
   * Sleep for a specified duration
   */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Sanitize error message (remove sensitive data)
   */
  protected sanitizeError(error: unknown): string {
    return maskCredentials(error instanceof Error ? error.message : String(error));
  }
}
