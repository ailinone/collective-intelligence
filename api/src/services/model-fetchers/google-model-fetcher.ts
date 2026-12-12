// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Google/Gemini Model Fetcher
 *
 * Dynamically fetches models from Google AI API.
 */

import { BaseProviderModelFetcher, type ProviderModel } from './provider-model-fetcher';
import type { ModelCapability } from '@/types';
import { logger } from '@/utils/logger';

/**
 * Google Model Fetcher
 * Fetches models dynamically from Google AI API
 */
export class GoogleModelFetcher extends BaseProviderModelFetcher {
  protected providerName = 'google';
  private apiKey: string;
  private log = logger.child({ component: 'google-fetcher' });

  constructor(apiKey: string) {
    super();
    this.apiKey = apiKey;
  }

  async getModels(): Promise<ProviderModel[]> {
    try {
      // Google AI Studio API endpoint for listing models
      // 100% Dynamic - No hardcoded models
      const { default: fetch } = await import('node-fetch');
      const apiKey = this.apiKey;

      // Validate API key is not mock
      if (!apiKey || apiKey.includes('mock') || apiKey.includes('test-')) {
        this.log.warn(
          { keyPresent: Boolean(apiKey) },
          'Google API key appears to be mock/test key - skipping model discovery'
        );
        return [];
      }

      // Google AI Studio uses generativelanguage.googleapis.com API
      let endpoint: string;
      try {
        const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
        endpoint = url.toString();
      } catch (urlError) {
        this.log.error(
          { error: urlError instanceof Error ? urlError.message : String(urlError) },
          'Failed to construct Google AI Studio API URL'
        );
        return [];
      }

      this.log.debug(
        { endpoint: 'https://generativelanguage.googleapis.com/v1beta/models' },
        'Fetching models from Google AI Studio API'
      );

      const response = await fetch(endpoint, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        const payload = {
          status: response.status,
          statusText: response.statusText,
          error: errorText.substring(0, 500),
        };
        const expectedStatus = new Set([400, 401, 403, 404, 429]);
        if (expectedStatus.has(response.status)) {
          this.log.warn(payload, 'Google AI Studio model discovery unavailable (non-critical)');
        } else {
          this.log.error(payload, 'Failed to fetch models from Google AI Studio API');
        }
        return [];
      }

      const data = (await response.json()) as {
        models?: Array<{
          name: string;
          displayName?: string;
          description?: string;
          supportedGenerationMethods?: string[];
        }>;
      };

      if (!data.models || !Array.isArray(data.models)) {
        this.log.warn('Google AI Studio API returned invalid response format');
        return [];
      }

      const models: ProviderModel[] = [];

      for (const modelData of data.models) {
        try {
          // Extract model ID from name (format: models/gemini-1.5-pro)
          const modelId = modelData.name?.replace('models/', '') || '';

          if (!modelId) {
            continue;
          }

          const capabilities = this.extractCapabilitiesFromGoogle(modelId, modelData);
          const { contextWindow, maxOutputTokens, pricing, pricingSource } =
            this.estimateModelSpecs(modelId);

          const metadata = {
            endpoint: this.determineEndpoint({ capabilities, metadata: {} } as ProviderModel),
            tools: this.extractTools({ capabilities, metadata: {} } as ProviderModel),
            family: this.extractFamily(modelId),
            tier: this.extractTier(modelId),
            source: 'google-ai-api',
            displayName: modelData?.displayName,
            description: modelData?.description,
            supportedGenerationMethods: modelData?.supportedGenerationMethods ?? [],
            supportsGenerateContent: this.supportsGenerateContent(
              modelData?.supportedGenerationMethods
            ),
            pricingSource,
          };

          const model: ProviderModel = {
            id: modelId,
            name: modelId,
            displayName: modelData?.displayName || this.formatDisplayName(modelId),
            contextWindow,
            maxOutputTokens,
            capabilities,
            pricing,
            metadata,
          };

          models.push(model);
        } catch (error) {
          this.log.warn({ modelData, error }, 'Failed to create model info');
          // Continue with next model
        }
      }

      this.log.info(
        { count: models.length },
        'Successfully fetched models from Google AI Studio API'
      );
      return models;
    } catch (error) {
      this.log.warn(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        'Google model discovery failed (non-critical)'
      );
      // 100% Dynamic Discovery: Return empty array on failure
      // No hardcoded fallback - models must come from API
      return [];
    }
  }

  private async createProviderModel(
    modelId: string,
    modelData?: {
      displayName?: string;
      description?: string;
      supportedGenerationMethods?: string[];
    }
  ): Promise<ProviderModel> {
    // Use modelData if provided (from API), otherwise extract from model ID
    const capabilities = this.extractCapabilitiesFromGoogle(modelId, modelData);
    const { contextWindow, maxOutputTokens, pricing } = this.estimateModelSpecs(modelId);

    const metadata = {
      endpoint: this.determineEndpoint({ capabilities, metadata: {} } as ProviderModel),
      tools: this.extractTools({ capabilities, metadata: {} } as ProviderModel),
      family: this.extractFamily(modelId),
      tier: this.extractTier(modelId),
      source: 'google-ai-api',
      description: modelData?.description,
    };

    return {
      id: modelId,
      name: modelId,
      displayName: modelData?.displayName || this.formatDisplayName(modelId),
      contextWindow,
      maxOutputTokens,
      capabilities,
      pricing,
      metadata,
    };
  }

  private extractCapabilitiesFromGoogle(
    modelId: string,
    modelData?: { supportedGenerationMethods?: string[] }
  ): ModelCapability[] {
    const capabilities: ModelCapability[] = [];
    const normalizedModelId = modelId.toLowerCase();
    const isComputerUseModel = normalizedModelId.includes('computer-use');
    const isLikelyEmbeddingModel =
      normalizedModelId.includes('embedding') || normalizedModelId.includes('embed');
    const isLikelyAudioModel =
      normalizedModelId.includes('tts') ||
      normalizedModelId.includes('speech') ||
      normalizedModelId.includes('audio') ||
      normalizedModelId.includes('transcrib') ||
      normalizedModelId.includes('voice');
    const isLikelyImageModel =
      normalizedModelId.includes('imagen') || normalizedModelId.includes('image');
    const isLikelyVideoModel =
      normalizedModelId.includes('veo') || normalizedModelId.includes('video');
    const isLikelyNonChatModel =
      isLikelyEmbeddingModel || isLikelyAudioModel || isLikelyImageModel || isLikelyVideoModel;
    const methods = (modelData?.supportedGenerationMethods ?? []).map((method) =>
      method.toLowerCase()
    );
    const hasMethodMetadata = methods.length > 0;
    const supportsGenerateContent = this.supportsGenerateContent(
      modelData?.supportedGenerationMethods
    );
    const supportsEmbeddings =
      this.supportsEmbeddings(modelData?.supportedGenerationMethods) || isLikelyEmbeddingModel;

    // Use provider-declared methods as source of truth when available.
    if (supportsGenerateContent && !isLikelyNonChatModel) {
      capabilities.push('chat', 'text_generation', 'streaming');
    }

    if (supportsEmbeddings) {
      capabilities.push('embedding', 'embeddings');
    }

    if (isLikelyAudioModel) {
      capabilities.push('audio', 'text_to_speech', 'tts');
    }

    if (isLikelyImageModel) {
      capabilities.push('image_generation');
    }

    if (isLikelyVideoModel) {
      capabilities.push('video_generation');
    }

    // Fallback heuristic only when the provider does not return method metadata.
    if (!hasMethodMetadata && !isComputerUseModel && !isLikelyNonChatModel) {
      capabilities.push('chat', 'text_generation', 'streaming');
    }

    // Computer-use preview models are not guaranteed to support generateContent.
    if (isComputerUseModel) {
      capabilities.push('computer_use');
    }

    const canInferGenerativeCapabilities =
      supportsGenerateContent || (!hasMethodMetadata && !isLikelyNonChatModel);

    // Infer advanced generative capabilities only for models that can generate text.
    if (canInferGenerativeCapabilities) {
      if (
        modelId.includes('vision') ||
        modelId.includes('multimodal') ||
        modelId.includes('pro') ||
        modelId.match(/\d+\.\d+/)
      ) {
        capabilities.push('vision', 'multimodal');
      }

      if (
        modelId.includes('pro') ||
        modelId.includes('premium') ||
        modelId.match(/\d+\.\d+/) ||
        modelId.match(/^\d+\.\d+/)
      ) {
        capabilities.push('function_calling', 'json_mode');
      }
    }

    if (isComputerUseModel && supportsGenerateContent !== true) {
      return capabilities.filter(
        (capability) =>
          capability !== 'chat' && capability !== 'text_generation' && capability !== 'streaming'
      );
    }

    return Array.from(new Set(capabilities));
  }

  private supportsGenerateContent(supportedMethods?: string[]): boolean {
    if (!supportedMethods || supportedMethods.length === 0) {
      return false;
    }

    const methods = supportedMethods.map((method) => method.toLowerCase());
    return methods.includes('generatecontent') || methods.includes('streamgeneratecontent');
  }

  private supportsEmbeddings(supportedMethods?: string[]): boolean {
    if (!supportedMethods || supportedMethods.length === 0) {
      return false;
    }

    const methods = supportedMethods.map((method) => method.toLowerCase());
    return methods.some((method) => method === 'embedcontent' || method === 'batchembedcontents');
  }

  /**
   * Extract model family using generic pattern extraction, not hardcoded names
   */
  private extractFamily(modelId: string): string {
    const normalized = modelId.toLowerCase();

    // Extract base family name (first meaningful segment before version/qualifier)
    // This works for any model name pattern
    const match = normalized.match(/^([a-z]+(?:-\d+)?(?:\.\d+)?)/);
    if (match && match[1]) {
      const prefix = match[1];
      // Format to title case
      return prefix
        .split('-')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
    }

    // Fallback: extract first segment
    const segments = normalized.split('-');
    if (segments.length > 0 && segments[0]) {
      return segments[0].charAt(0).toUpperCase() + segments[0].slice(1);
    }

    return 'Unknown';
  }

  private extractTier(modelId: string): string {
    if (modelId.includes('pro')) return 'premium';
    if (modelId.includes('flash')) return 'fast';
    return 'standard';
  }

  private formatDisplayName(modelId: string): string {
    return modelId
      .split('-')
      .map((word) => {
        if (word === 'pro') return 'Pro';
        if (word === 'flash') return 'Flash';
        if (word === 'vision') return 'Vision';
        return word.charAt(0).toUpperCase() + word.slice(1);
      })
      .join(' ');
  }

  /**
   * Source-of-truth tag for a price returned by {@link estimateModelSpecs} —
   * identical rationale/shape to `VertexAIModelFetcher.PRICING_SOURCES`: a
   * model that falls through to the generic default is indistinguishable
   * downstream from one with a confirmed price unless something says so.
   */
  private static readonly PRICING_SOURCES = [
    'gemini-1.5-tier-table',
    'gemini-2.5-tier-table',
    'gemini-3.1-tier-table',
    'gemini-3.5-tier-table',
    'gemini-pro-legacy-tier-table',
    'bison-legacy-tier-table',
    'default-fallback',
    'unknown',
  ] as const;

  /**
   * Estimate model specifications for the Google AI Studio (native Gemini
   * API) fetcher.
   *
   * ## 2026-09 audit finding
   *
   * This table had branches ONLY for `gemini-1.5`, `gemini-pro` (the 2023-era
   * bare model), and PaLM's `bison` — every `gemini-2.0`/`gemini-2.5`/
   * `gemini-3.x` id (the entire current Gemini lineup) fell through to the
   * generic default (~$0.00025/$0.0005 per 1M), roughly 1000-5000x below the
   * real rate card. This is the SAME bug class already found and fixed in
   * the sibling `VertexAIModelFetcher.estimateVertexModelSpecs` (2026-09-05,
   * "82 of 89 (92%) of google/vertex-ai rows were affected") — it was never
   * ported to this fetcher, which backs the separate native `google` catalog
   * provider (`GOOGLE_API_KEY`, `generativelanguage.googleapis.com`) instead
   * of Vertex AI's `aiplatform.googleapis.com`.
   *
   * The tier prices below mirror the already-approved Vertex table (same
   * reference files — see that file's doc comment for exactly which field
   * each number comes from) and were independently re-checked against
   * ai.google.dev/gemini-api/docs/pricing (2026-09-09), which prices Gemini
   * API and Vertex AI identically per token. A sub-pattern with no confirmed
   * reference price (e.g. a bare `gemini-3.1-flash` with no `-lite` suffix,
   * `gemini-3.5-pro`, or anything from the `gemini-3.6`/`3.7`/`3.8` lines
   * that shipped after this fix) is deliberately left at the flagged
   * `default-fallback` rather than guessed from a sibling tier.
   */
  private estimateModelSpecs(modelId: string): {
    contextWindow: number;
    maxOutputTokens: number;
    pricing: { inputCostPer1M: number; outputCostPer1M: number; currency: string };
    pricingSource: (typeof GoogleModelFetcher.PRICING_SOURCES)[number];
  } {
    const name = modelId.toLowerCase();

    if (name.includes('gemini-1.5')) {
      if (name.includes('pro')) {
        return {
          contextWindow: 2_097_152,
          maxOutputTokens: 8_192,
          pricing: { inputCostPer1M: 3.5, outputCostPer1M: 10.5, currency: 'USD' },
          pricingSource: 'gemini-1.5-tier-table',
        };
      }
      if (name.includes('flash')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 8_192,
          pricing: { inputCostPer1M: 0.075, outputCostPer1M: 0.3, currency: 'USD' },
          pricingSource: 'gemini-1.5-tier-table',
        };
      }
    }

    // Gemini 2.0 (SO098-F03): the old row gave every 2.0 id, flash and
    // flash-lite included, a pro price ($5/$15) and a 4M context that no 2.0
    // model has. There is no verified 2.0 price in this file, so the price is
    // unknown (0, tagged), which the community index may fill and selection
    // prices conservatively, instead of a confident wrong number.
    if (name.includes('gemini-2.0')) {
      return {
        contextWindow: 1_048_576,
        maxOutputTokens: 8_192,
        pricing: { inputCostPer1M: 0, outputCostPer1M: 0, currency: 'USD' },
        pricingSource: 'unknown',
      };
    }

    if (name.includes('gemini-2.5')) {
      // ai.google.dev/gemini-api/docs/pricing (checked 2026-09-09): all three
      // sub-tiers confirmed, base (<=200k context) rate. flash-lite MUST be
      // checked before flash — 'gemini-2.5-flash-lite'.includes('flash') is
      // also true.
      if (name.includes('flash-lite')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 0.1, outputCostPer1M: 0.4, currency: 'USD' },
          pricingSource: 'gemini-2.5-tier-table',
        };
      }
      if (name.includes('flash')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 0.3, outputCostPer1M: 2.5, currency: 'USD' },
          pricingSource: 'gemini-2.5-tier-table',
        };
      }
      // "pro" and any other 2.5 variant (bare "gemini-2.5") default to the
      // flagship 2.5 rate card.
      return {
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        pricing: { inputCostPer1M: 1.25, outputCostPer1M: 10.0, currency: 'USD' },
        pricingSource: 'gemini-2.5-tier-table',
      };
    }

    if (name.includes('gemini-3.1')) {
      if (name.includes('flash-lite')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 0.25, outputCostPer1M: 1.5, currency: 'USD' },
          pricingSource: 'gemini-3.1-tier-table',
        };
      }
      if (name.includes('pro')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 2.0, outputCostPer1M: 12.0, currency: 'USD' },
          pricingSource: 'gemini-3.1-tier-table',
        };
      }
      // A bare "gemini-3.1-flash" (no -lite) or any other 3.1 sub-variant has
      // no confirmed reference price — fall through to default-fallback
      // rather than reuse flash-lite's (or pro's) price.
    } else if (name.includes('gemini-3.5')) {
      if (name.includes('flash-lite')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 0.3, outputCostPer1M: 2.5, currency: 'USD' },
          pricingSource: 'gemini-3.5-tier-table',
        };
      }
      if (name.includes('flash')) {
        return {
          contextWindow: 1_048_576,
          maxOutputTokens: 65_536,
          pricing: { inputCostPer1M: 1.5, outputCostPer1M: 9.0, currency: 'USD' },
          pricingSource: 'gemini-3.5-tier-table',
        };
      }
      // No confirmed reference price for gemini-3.5-pro (or any other 3.5
      // sub-variant) — default-fallback.
    }

    // Gemini Pro (2023-era bare model, no version number)
    if (name.includes('gemini-pro')) {
      return {
        contextWindow: 32_768,
        maxOutputTokens: 2_048,
        pricing: { inputCostPer1M: 0.5, outputCostPer1M: 1.5, currency: 'USD' },
        pricingSource: 'gemini-pro-legacy-tier-table',
      };
    }

    // PaLM models
    if (name.includes('bison')) {
      return {
        contextWindow: 8_192,
        maxOutputTokens: 1_024,
        pricing: { inputCostPer1M: 0.5, outputCostPer1M: 1.0, currency: 'USD' },
        pricingSource: 'bison-legacy-tier-table',
      };
    }

    // Default specs - tagged so downstream cost-accounting can flag/query it
    // instead of silently trusting an unconfirmed number (identical contract
    // to VertexAIModelFetcher's `default-fallback`).
    this.log.warn(
      { modelId },
      'Google Gemini pricing fell through to the unverified default fallback — no confirmed ' +
        'reference price exists for this model id pattern.'
    );
    // The old default ($0.00025/$0.0005 per 1M) was a per-1K figure in a per-1M
    // field; an unknown price is 0 and tagged, never a near-free guess.
    return {
      contextWindow: 32_768,
      maxOutputTokens: 2_048,
      pricing: { inputCostPer1M: 0, outputCostPer1M: 0, currency: 'USD' },
      pricingSource: 'default-fallback',
    };
  }
}
