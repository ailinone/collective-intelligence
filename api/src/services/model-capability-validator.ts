// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Model Capability Validator
 *
 * Runtime validation of model capabilities to ensure declared capabilities
 * match actual model behavior. Critical for reliable model selection across
 * ALL  registered models from VertexAI, OpenRouter, and other providers.
 */

import type { Model, ModelCapability, ChatRequest, ChatResponse as _ChatResponse } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';

const log = logger.child({ component: 'model-capability-validator' });

export interface CapabilityValidationResult {
  modelId: string;
  capabilities: ModelCapability[];
  validationStatus: 'valid' | 'invalid' | 'unknown';
  lastValidated: Date;
  confidence: number; // 0-1
  issues?: string[];
  /**
   * 2026-09-05 — root-cause fix for a confirmed wiring bug: whether
   * this result came from an ACTUAL provider round-trip (`performValidation`)
   * or was a pass-through of the catalog's declared capabilities because
   * `TEST_USE_REAL_API_KEYS` was not set (true for 100% of production
   * traffic — that flag only turns on in the test suite).
   *
   * Before this field existed, the skip path returned
   * `validationStatus: 'valid', confidence: 0.9` — indistinguishable from a
   * real pass — so every dashboard/consumer of this result silently treated
   * "we never asked the provider" as "we asked and it confirmed". This flag
   * makes that distinction observable WITHOUT changing `validationStatus`
   * (selection logic branches on `validationStatus !== 'valid'` to decide
   * whether to persist a correction; flipping that for the skip path would
   * make every one of the ~25 validated candidates on every request look
   * like a detected mismatch, firing a DB write + warn log per candidate per
   * request — the exact log-flood/write-storm this skip path exists to
   * avoid). See `getValidationStats()` for an aggregate view.
   */
  verified: boolean;
}

export interface ValidationTestResult {
  capability: ModelCapability;
  supported: boolean;
  error?: string;
  responseTime?: number;
}

/**
 * Model Capability Validator
 * Validates ALL registered models () from all providers
 */
export class ModelCapabilityValidator {
  private readonly VALIDATION_CACHE_TTL = 24 * 60 * 60; // 24 hours
  private readonly MAX_VALIDATION_ATTEMPTS = 3;
  private readonly MIN_TEST_MAX_TOKENS = 16; // OpenRouter/OpenAI can require >= 16 for max output tokens

  // Probe failure backoff (follow-up to V3-0010): probes that COMPLETE are
  // cached with `verified: true` (even invalid/unknown), so `hasVerifiedResult()`
  // keeps them quiet for the 24h TTL. But a probe that THROWS before caching
  // leaves no record — without backoff that model would be re-probed on every
  // selection pass, burning provider quota against keys known to be broken.
  // Exponential from PROBE_BACKOFF_BASE_MS, capped at PROBE_BACKOFF_MAX_MS;
  // cleared by a verified success.
  private static readonly PROBE_BACKOFF_BASE_MS = 15 * 60_000; // 15 minutes
  private static readonly PROBE_BACKOFF_MAX_MS = 24 * 60 * 60_000; // 24 hours
  private probeBackoffUntil = new Map<string, number>();
  private probeFailureCounts = new Map<string, number>();

  // In-memory cache for validation results (across all  models)
  private validationCache = new Map<string, CapabilityValidationResult>();

  // In-flight background validations, for dedup (V3-0010)
  private inFlightValidations = new Map<string, Promise<void>>();

  private readonly probeTimeoutMs: number;

  constructor(options: { probeTimeoutMs?: number } = {}) {
    this.probeTimeoutMs = options.probeTimeoutMs ?? 30_000;
  }

  /**
   * Validate model capabilities by testing them
   * Works with ALL providers: OpenAI, Anthropic, Google VertexAI, OpenRouter, etc.
   */
  async validateCapabilities(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<CapabilityValidationResult> {
    const cacheKey = `capability_validation:${model.id}`;

    // A cached VERIFIED result (real provider round-trip within TTL) wins over
    // everything — including the hermetic skip gate below, so a cached skip
    // entry can never shadow a later real validation.
    const cached = this.validationCache.get(cacheKey);
    if (
      cached?.verified &&
      Date.now() - cached.lastValidated.getTime() < this.VALIDATION_CACHE_TTL * 1000
    ) {
      return cached;
    }

    // Hermetic skip: only outside production (test suite / local dev without
    // real keys). Real API calls against mock keys would fail with 401/500 and
    // flood logs with expected errors.
    //
    // V3-0010 (2026-10-23): this gate previously keyed ONLY on
    // `TEST_USE_REAL_API_KEYS` — a test-suite-only flag, never set in prod —
    // so runtime validation was dead code for 100% of production traffic.
    // It is now scoped to non-production environments; production always
    // probes for real (see `requestValidation` for the non-blocking path).
    // The skip result stays `verified: false`/`confidence: 0` (2026-09-05)
    // and is cached only so `getValidationStats()` can report it as
    // unverified — the cache-first check above never serves it as final.
    if (process.env.TEST_USE_REAL_API_KEYS !== 'true' && process.env.NODE_ENV !== 'production') {
      const skipResult: CapabilityValidationResult = {
        modelId: model.id,
        capabilities: model.capabilities,
        validationStatus: 'valid',
        lastValidated: new Date(),
        confidence: 0,
        verified: false,
      };
      this.validationCache.set(cacheKey, skipResult);
      return skipResult;
    }

    // Perform validation - tests actual capabilities
    const result = await this.performValidation(model, providerAdapter);

    // Cache result
    this.validationCache.set(cacheKey, result);

    return result;
  }

  /**
   * True when a real provider round-trip confirmed this model's capabilities
   * and the result is still within TTL. Lets callers (the dynamic model
   * selector) skip adapter resolution + probe scheduling for models that are
   * already verified (V3-0010).
   */
  hasVerifiedResult(modelId: string): boolean {
    const cached = this.validationCache.get(`capability_validation:${modelId}`);
    return Boolean(
      cached?.verified && Date.now() - cached.lastValidated.getTime() < this.VALIDATION_CACHE_TTL * 1000
    );
  }

  /**
   * Schedule a capability probe WITHOUT blocking the caller (V3-0010).
   *
   * The selection hot path must not await real provider round-trips (up to 5
   * probes per model, ~25 candidates): this returns immediately, dedups
   * in-flight schedules, and lets the CURRENT request use declared
   * capabilities. The verified result (cached for 24h here, and persisted to
   * the catalog on a definitive `invalid`) benefits FUTURE requests.
   *
   * Persistence rule: a catalog correction is written ONLY when EVERY declared
   * capability failed a real probe (`invalid`). An `unknown` result (some
   * probes passed, some failed — possibly one transient 503) is logged but
   * never persisted: pruning catalog capabilities on ambiguous evidence would
   * let a single flaky probe rewrite the model catalog.
   */
  requestValidation(model: Model, providerAdapter: ProviderAdapter): void {
    const cacheKey = `capability_validation:${model.id}`;
    if (this.inFlightValidations.has(cacheKey) || this.hasVerifiedResult(model.id)) {
      return;
    }
    const backoffUntil = this.probeBackoffUntil.get(model.id);
    if (backoffUntil !== undefined && Date.now() < backoffUntil) {
      return;
    }

    const task = this.validateCapabilities(model, providerAdapter)
      .then((result) => {
        // Hermetic skip (non-prod without real keys) probed nothing — it is
        // neither a success nor a failure for backoff purposes.
        if (!result.verified) {
          return;
        }
        if (result.validationStatus === 'valid') {
          this.clearProbeBackoff(model.id);
          return;
        }
        const probeBackoffMs = this.scheduleProbeBackoff(model.id);
        if (result.validationStatus === 'invalid') {
          log.warn(
            {
              modelId: model.id,
              provider: model.provider,
              declaredCapabilities: model.capabilities,
              issues: result.issues,
              probeBackoffMs,
            },
            'Background capability probe: every declared capability failed a real probe — persisting catalog correction'
          );
          void this.updateModelCapabilities(model.id, result.capabilities).catch(() => {
            /* non-critical */
          });
          return;
        }
        log.warn(
          {
            modelId: model.id,
            provider: model.provider,
            issues: result.issues,
            confidence: result.confidence,
            probeBackoffMs,
          },
          'Background capability probe: partial mismatch (unknown) — logged, catalog NOT rewritten'
        );
      })
      .catch((error) => {
        const probeBackoffMs = this.scheduleProbeBackoff(model.id);
        log.warn(
          { error: getErrorMessage(error), modelId: model.id, probeBackoffMs },
          'Background capability probe failed — keeping declared capabilities'
        );
      })
      .finally(() => {
        this.inFlightValidations.delete(cacheKey);
      });

    this.inFlightValidations.set(cacheKey, task);
  }

  /**
   * Record a failed probe and return the backoff window (exponential from
   * PROBE_BACKOFF_BASE_MS, capped at PROBE_BACKOFF_MAX_MS) before the next
   * probe may be scheduled for this model.
   */
  private scheduleProbeBackoff(modelId: string): number {
    const failures = (this.probeFailureCounts.get(modelId) ?? 0) + 1;
    this.probeFailureCounts.set(modelId, failures);
    const backoffMs = Math.min(
      ModelCapabilityValidator.PROBE_BACKOFF_BASE_MS * 2 ** (failures - 1),
      ModelCapabilityValidator.PROBE_BACKOFF_MAX_MS
    );
    this.probeBackoffUntil.set(modelId, Date.now() + backoffMs);
    return backoffMs;
  }

  private clearProbeBackoff(modelId: string): void {
    this.probeFailureCounts.delete(modelId);
    this.probeBackoffUntil.delete(modelId);
  }

  /**
   * Perform actual capability validation across ALL provider types
   */
  private async performValidation(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<CapabilityValidationResult> {
    const startTime = Date.now();
    const testResults: ValidationTestResult[] = [];
    const issues: string[] = [];

    log.info(
      {
        modelId: model.id,
        provider: model.provider,
        declaredCapabilities: model.capabilities,
      },
      'Starting capability validation for model from provider ecosystem'
    );

    // Test each declared capability - works with ANY provider
    for (const capability of model.capabilities) {
      try {
        const testResult = await this.withProbeTimeout(
          this.testCapability(model, capability, providerAdapter)
        );
        testResults.push(testResult);

        if (!testResult.supported) {
          issues.push(`Capability '${capability}' not supported: ${testResult.error}`);
        }
      } catch (error) {
        testResults.push({
          capability,
          supported: false,
          error: getErrorMessage(error),
        });
        issues.push(`Capability '${capability}' validation failed: ${getErrorMessage(error)}`);
      }
    }

    // Calculate confidence and validation status
    const supportedCapabilities = testResults.filter((r) => r.supported).map((r) => r.capability);
    const failedCapabilities = testResults.filter((r) => !r.supported);

    let validationStatus: 'valid' | 'invalid' | 'unknown' = 'valid';
    let confidence = 1.0;

    if (failedCapabilities.length > 0) {
      validationStatus = failedCapabilities.length === testResults.length ? 'invalid' : 'unknown';
      confidence = supportedCapabilities.length / testResults.length;
    }

    const result: CapabilityValidationResult = {
      modelId: model.id,
      capabilities: supportedCapabilities,
      validationStatus,
      lastValidated: new Date(),
      confidence,
      issues: issues.length > 0 ? issues : undefined,
      verified: true,
    };

    const duration = Date.now() - startTime;
    log.info(
      {
        modelId: model.id,
        provider: model.provider,
        validationStatus,
        confidence,
        supportedCapabilities: supportedCapabilities.length,
        totalCapabilities: testResults.length,
        duration,
        issues: issues.length,
      },
      'Capability validation completed - model ready for orchestration'
    );

    return result;
  }

  /**
   * Bound a single capability probe so a hung adapter cannot wedge the
   * validator (or an in-flight background validation) forever (V3-0010).
   */
  private async withProbeTimeout(probe: Promise<ValidationTestResult>): Promise<ValidationTestResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ValidationTestResult>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`capability probe timed out after ${this.probeTimeoutMs}ms`)),
        this.probeTimeoutMs
      );
    });
    void probe.catch(() => {}); // no unhandled rejection if the timeout wins
    try {
      return await Promise.race([probe, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Test a specific capability - works with ALL provider adapters
   */
  private async testCapability(
    model: Model,
    capability: ModelCapability,
    providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    const startTime = Date.now();

    try {
      switch (capability) {
        case 'chat':
          return await this.testChatCapability(model, providerAdapter);
        case 'function_calling':
          return await this.testFunctionCallingCapability(model, providerAdapter);
        case 'streaming':
          return await this.testStreamingCapability(model, providerAdapter);
        case 'vision':
          return await this.testVisionCapability(model, providerAdapter);
        case 'json_mode':
          return await this.testJsonModeCapability(model, providerAdapter);
        default:
          // For capabilities we can't easily test, assume they're supported
          // This covers provider-specific capabilities
          return {
            capability,
            supported: true,
            responseTime: Date.now() - startTime,
          };
      }
    } catch (error) {
      return {
        capability,
        supported: false,
        error: getErrorMessage(error),
        responseTime: Date.now() - startTime,
      };
    }
  }

  /**
   * Test basic chat capability - works with ALL providers
   */
  private async testChatCapability(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    const testRequest: ChatRequest = {
      model: model.id,
      messages: [{ role: 'user', content: 'Say "test" and nothing else.' }],
      max_tokens: this.MIN_TEST_MAX_TOKENS,
      temperature: 0,
    };

    const response = await providerAdapter.chatCompletion(testRequest);

    const content = response.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.toLowerCase().includes('test')) {
      return { capability: 'chat', supported: true };
    }

    return {
      capability: 'chat',
      supported: false,
      error: 'Model did not respond with expected test message',
    };
  }

  /**
   * Test function calling capability - universal across providers
   */
  private async testFunctionCallingCapability(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    const testRequest: ChatRequest = {
      model: model.id,
      messages: [{ role: 'user', content: 'What is 2+2? Use the calculator function.' }],
      max_tokens: 50,
      temperature: 0,
      tools: [
        {
          type: 'function',
          function: {
            name: 'calculator',
            description: 'Calculate a mathematical expression',
            parameters: {
              type: 'object',
              properties: {
                expression: { type: 'string', description: 'Math expression to evaluate' },
              },
              required: ['expression'],
            },
          },
        },
      ],
      tool_choice: 'auto',
    };

    const response = await providerAdapter.chatCompletion(testRequest);

    const toolCalls = response.choices?.[0]?.message?.tool_calls;
    if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
      return { capability: 'function_calling', supported: true };
    }

    return {
      capability: 'function_calling',
      supported: false,
      error: 'Model did not use function calling',
    };
  }

  /**
   * Test streaming capability - works with streaming-enabled providers
   */
  private async testStreamingCapability(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    if (!providerAdapter.chatCompletionStream) {
      return {
        capability: 'streaming',
        supported: false,
        error: 'Provider does not support streaming',
      };
    }

    const testRequest: ChatRequest = {
      model: model.id,
      messages: [{ role: 'user', content: 'Say hello' }],
      max_tokens: this.MIN_TEST_MAX_TOKENS,
      temperature: 0,
      stream: true,
    };

    try {
      const stream = providerAdapter.chatCompletionStream(testRequest);
      let chunkCount = 0;

      for await (const _chunk of stream) {
        chunkCount++;
        if (chunkCount >= 2) break; // Just need to verify streaming works
      }

      if (chunkCount >= 2) {
        return { capability: 'streaming', supported: true };
      }

      return {
        capability: 'streaming',
        supported: false,
        error: 'Stream did not produce multiple chunks',
      };
    } catch (error) {
      return {
        capability: 'streaming',
        supported: false,
        error: `Streaming failed: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Test vision capability - for multimodal models
   */
  private async testVisionCapability(
    model: Model,
    _providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    // For vision testing, we'd need a test image
    // For now, assume vision models support vision if declared
    if (model.capabilities.includes('vision')) {
      return { capability: 'vision', supported: true };
    }

    return {
      capability: 'vision',
      supported: false,
      error: 'Model does not declare vision capability',
    };
  }

  /**
   * Test JSON mode capability - for structured output
   */
  private async testJsonModeCapability(
    model: Model,
    providerAdapter: ProviderAdapter
  ): Promise<ValidationTestResult> {
    const testRequest: ChatRequest = {
      model: model.id,
      messages: [{ role: 'user', content: 'Return a JSON object with name and age fields.' }],
      max_tokens: 50,
      temperature: 0,
      response_format: { type: 'json_object' },
    };

    try {
      const response = await providerAdapter.chatCompletion(testRequest);
      const content = response.choices?.[0]?.message?.content;

      if (typeof content === 'string') {
        JSON.parse(content); // Try to parse as JSON
        return { capability: 'json_mode', supported: true };
      }

      return {
        capability: 'json_mode',
        supported: false,
        error: 'Model did not return valid JSON',
      };
    } catch (error) {
      return {
        capability: 'json_mode',
        supported: false,
        error: `JSON mode failed: ${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * Update model capabilities in database based on validation
   * Critical for maintaining accuracy across all  models
   */
  async updateModelCapabilities(
    modelId: string,
    validatedCapabilities: ModelCapability[]
  ): Promise<void> {
    try {
      const { prisma } = await import('../database/client.js');

      const existing = await prisma.model.findFirst({
        where: { id: modelId },
        select: { uid: true },
      });
      if (!existing) {
        log.warn({ modelId }, 'Cannot update capabilities: model not found');
        return;
      }
      await prisma.model.update({
        where: { uid: existing.uid },
        data: {
          capabilities: validatedCapabilities,
          updatedAt: new Date(),
        },
      });

      log.info(
        {
          modelId,
          validatedCapabilities,
          capabilityCount: validatedCapabilities.length,
        },
        'Updated model capabilities in database - affects all future selections'
      );
    } catch (error) {
      log.error({ error, modelId }, 'Failed to update model capabilities in database');
    }
  }

  /**
   * Get validation statistics across all models
   *
   * 2026-09-05: added `verifiedModels`/`unverifiedModels` so a
   * caller can tell "we actually round-tripped the provider" apart from
   * "we skipped and trusted the catalog" — see `verified` on
   * `CapabilityValidationResult`. In production, where
   * `TEST_USE_REAL_API_KEYS` is never set, `unverifiedModels` will equal
   * `totalModelsValidated` for every cache entry; that is the honest signal
   * this fix exists to surface, not a regression.
   */
  getValidationStats(): {
    totalModelsValidated: number;
    validModels: number;
    invalidModels: number;
    unknownModels: number;
    averageConfidence: number;
    verifiedModels: number;
    unverifiedModels: number;
  } {
    const results = Array.from(this.validationCache.values());

    const totalModelsValidated = results.length;
    const validModels = results.filter((r) => r.validationStatus === 'valid').length;
    const invalidModels = results.filter((r) => r.validationStatus === 'invalid').length;
    const unknownModels = results.filter((r) => r.validationStatus === 'unknown').length;
    const verifiedModels = results.filter((r) => r.verified).length;
    const unverifiedModels = totalModelsValidated - verifiedModels;
    const averageConfidence =
      results.reduce((sum, r) => sum + r.confidence, 0) / totalModelsValidated;

    return {
      totalModelsValidated,
      validModels,
      invalidModels,
      unknownModels,
      averageConfidence: isNaN(averageConfidence) ? 0 : averageConfidence,
      verifiedModels,
      unverifiedModels,
    };
  }
}

// Singleton instance - manages validation for ALL  models
let validatorInstance: ModelCapabilityValidator | null = null;

export function getModelCapabilityValidator(): ModelCapabilityValidator {
  if (!validatorInstance) {
    validatorInstance = new ModelCapabilityValidator();
  }
  return validatorInstance;
}
