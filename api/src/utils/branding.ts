// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Branding Utilities
 * Handles model name obfuscation and metadata filtering
 */

import type { ChatResponse, AilinMetadata } from '@/types';
import { brandingConfig } from '@/config';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'branding' });

export interface BrandingOptions {
  /**
   * The model id the client explicitly pinned on this request. Undefined for
   * auto/alias/strategy requests (see getPinnedModelId).
   */
  explicitModel?: string;
  /**
   * True ONLY for an authenticated platform operator (admin/owner of the
   * reserved platform organization, see `isPlatformAdminRequest`). Keeps the
   * real identity in the internal provenance fields that experiments and
   * canaries read (`subcalls[]`, `verification.verified_model_id`, `provider`,
   * `substituted_provider`, `strategy_execution_error`). Must NEVER be derived
   * from anything the client controls (body flag, header, query).
   */
  preserveInternalIdentity?: boolean;
}

/**
 * Both sides are compared as their full trimmed id AND their last '/'
 * segment: a catalog id like "openai/gpt-4o" (or "@cf/meta/llama-…") may be
 * executed and echoed back under the provider-stripped form, and vice versa.
 * Only an exact id/name match preserves identity — anything else keeps the
 * current branding (fail-closed).
 */
function modelRefVariants(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return [];
  const last = trimmed.split('/').pop() ?? trimmed;
  return last && last !== trimmed ? [trimmed, last] : [trimmed];
}

function executedExplicitModel(explicitModel: string, executed: unknown[]): boolean {
  const requested = modelRefVariants(explicitModel);
  if (requested.length === 0) return false;
  return executed.some((executedRef) => {
    const variants = modelRefVariants(executedRef);
    return variants.length > 0 && variants.some((v) => requested.includes(v));
  });
}

function responseExecutedExplicitModel(response: ChatResponse, explicitModel: string): boolean {
  const metadata = response.ailin_metadata;
  return executedExplicitModel(explicitModel, [
    response.model,
    metadata && !('type' in metadata) ? metadata.resolved_model : undefined,
    metadata && !('type' in metadata) ? metadata.final_decider_model_id : undefined,
    metadata && !('type' in metadata) ? metadata.final_decider_model_name : undefined,
  ]);
}

/**
 * Object keys that carry a real model or provider identity, normalized
 * (lower case, no `_` or `-`). Used by the deep mask for payloads whose shape
 * is not a typed completion (collective run rows, persisted traces).
 */
const IDENTITY_KEYS = new Set([
  'model',
  'modelid',
  'modelname',
  'provider',
  'providerid',
  'resolvedmodel',
  'resolvedprovider',
  'executionprovider',
  'finaldecidermodelid',
  'finaldecidermodelname',
  'verifiedmodelid',
  'substitutedprovider',
  'servedmodel',
  'servedprovider',
  'modelsused',
  'modelsserved',
  'fallbackchain',
]);

const MAX_MASK_DEPTH = 12;

function isMaskableIdentity(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Deep copy of `value` with every identity-bearing key (see IDENTITY_KEYS)
 * replaced by the brand name. Strings become the brand, string arrays become a
 * one-entry brand array, `null`/`undefined`/empty values stay as they are.
 * Never mutates the input. Depth-limited so a malformed payload cannot recurse
 * without bound.
 */
export function maskModelIdentityDeep<T>(value: T, depth = 0): T {
  if (depth > MAX_MASK_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => maskModelIdentityDeep(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[_-]/g, '');
    if (IDENTITY_KEYS.has(normalized)) {
      if (isMaskableIdentity(entry)) {
        out[key] = brandingConfig.brandName;
        continue;
      }
      if (Array.isArray(entry) && entry.some(isMaskableIdentity)) {
        out[key] = [brandingConfig.brandName];
        continue;
      }
    }
    out[key] = maskModelIdentityDeep(entry, depth + 1);
  }
  return out as T;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Real model/provider references found in a completion's metadata. */
function collectIdentityRefs(metadata: AilinMetadata, extra: unknown[] = []): string[] {
  const raw: unknown[] = [
    ...(Array.isArray(metadata.models_used) ? metadata.models_used : []),
    ...(Array.isArray(metadata.models_served) ? metadata.models_served : []),
    ...(Array.isArray(metadata.fallback_chain) ? metadata.fallback_chain : []),
    metadata.resolved_model,
    metadata.final_decider_model_id,
    metadata.final_decider_model_name,
    metadata.provider,
    metadata.substituted_provider,
    ...extra,
  ];
  const subcalls: unknown[] = Array.isArray(metadata.subcalls) ? metadata.subcalls : [];
  for (const entry of subcalls) {
    if (entry && typeof entry === 'object') {
      const e = entry as Record<string, unknown>;
      raw.push(e.model_id, e.model_name, e.provider_model, e.provider);
    }
  }
  const refs = new Set<string>();
  for (const ref of raw) {
    if (typeof ref !== 'string') continue;
    for (const variant of modelRefVariants(ref)) {
      // Very short tokens ("o1", "ai") would shred ordinary words in an error
      // string; the full ids and names are what actually leak.
      if (variant.length >= 4) refs.add(variant);
    }
  }
  return [...refs].sort((a, b) => b.length - a.length);
}

/** Replace every known real reference inside free text with the brand name. */
function scrubIdentityText(text: string, refs: string[]): string {
  let scrubbed = text;
  for (const ref of refs) {
    scrubbed = scrubbed.replace(new RegExp(escapeRegExp(ref), 'gi'), brandingConfig.brandName);
  }
  return scrubbed;
}

function maskSubcallEntry(entry: unknown, sharedRefs: string[]): unknown {
  if (!entry || typeof entry !== 'object') return entry;
  const masked = { ...(entry as Record<string, unknown>) };
  if (isMaskableIdentity(masked.model_id)) masked.model_id = brandingConfig.brandName;
  if (isMaskableIdentity(masked.model_name)) masked.model_name = brandingConfig.brandName;
  if (isMaskableIdentity(masked.provider_model)) masked.provider_model = brandingConfig.brandName;
  if (isMaskableIdentity(masked.provider)) masked.provider = brandingConfig.brandName;
  if (typeof masked.error === 'string' && masked.error.length > 0) {
    masked.error = scrubIdentityText(masked.error, sharedRefs);
  }
  return masked;
}

/**
 * Mask the internal provenance fields of a completion (`subcalls[]`,
 * `verification.verified_model_id`, `provider`, `substituted_provider`,
 * `strategy_execution_error`). These carried the real model and provider of
 * every collective participant on the wire even with hideModels ON.
 * Mutates `branded` (the caller's private shallow copy); never the original
 * nested objects.
 */
function maskInternalProvenance(branded: AilinMetadata, original: AilinMetadata): void {
  const refs = collectIdentityRefs(original);
  if (Array.isArray(branded.subcalls)) {
    branded.subcalls = branded.subcalls.map(
      (entry) => maskSubcallEntry(entry, refs) as NonNullable<AilinMetadata['subcalls']>[number]
    );
  }
  if (branded.verification && isMaskableIdentity(branded.verification.verified_model_id)) {
    branded.verification = {
      ...branded.verification,
      verified_model_id: brandingConfig.brandName,
    };
  }
  if (isMaskableIdentity(branded.provider)) branded.provider = brandingConfig.brandName;
  if (isMaskableIdentity(branded.substituted_provider)) {
    branded.substituted_provider = brandingConfig.brandName;
  }
  if (
    typeof branded.strategy_execution_error === 'string' &&
    branded.strategy_execution_error.length > 0
  ) {
    branded.strategy_execution_error = scrubIdentityText(branded.strategy_execution_error, refs);
  }
}

/** Shape shared by the OpenAI Responses object and its streaming envelopes. */
export interface ResponsesIdentityShape {
  model?: string;
  ailin_metadata?: {
    models_used?: string[];
    resolved_model?: string;
    final_decider_model_id?: string;
    final_decider_model_name?: string;
    fallback_chain?: string[];
  };
}

function maskResponsesMetadata<M extends NonNullable<ResponsesIdentityShape['ailin_metadata']>>(
  metadata: M
): M {
  const masked = { ...metadata };
  const brand = brandingConfig.brandName;
  if (Array.isArray(masked.models_used) && masked.models_used.length > 0) {
    masked.models_used = [brand];
  }
  if (isMaskableIdentity(masked.resolved_model)) masked.resolved_model = brand;
  if (isMaskableIdentity(masked.final_decider_model_id)) masked.final_decider_model_id = brand;
  if (isMaskableIdentity(masked.final_decider_model_name)) masked.final_decider_model_name = brand;
  if (Array.isArray(masked.fallback_chain) && masked.fallback_chain.length > 0) {
    masked.fallback_chain = [brand];
  }
  return masked;
}

/**
 * Branding for the OpenAI Responses API surface (`POST /v1/responses`,
 * `GET /v1/responses/:id`, and the streaming `ailin.metadata` frame), which
 * builds its own envelope and never went through {@link applyBranding}: the
 * top-level `model`, `models_used`, `resolved_model` and `final_decider_*`
 * carried the real ids with hideModels ON.
 *
 * Same contract as the chat path: with hideModels OFF it is a no-op, and a
 * request that pinned a model which then answered keeps its identity (the
 * client named that model itself). Pure: returns a new object.
 */
export function applyResponsesBranding<T extends ResponsesIdentityShape>(
  response: T,
  options?: BrandingOptions
): T {
  if (!brandingConfig.hideModels) return response;
  const metadata = response.ailin_metadata;
  if (
    options?.explicitModel &&
    executedExplicitModel(options.explicitModel, [
      response.model,
      metadata?.resolved_model,
      metadata?.final_decider_model_id,
      metadata?.final_decider_model_name,
    ])
  ) {
    return { ...response };
  }
  const branded: T = { ...response };
  if (isMaskableIdentity(branded.model)) branded.model = brandingConfig.brandName;
  if (metadata) branded.ailin_metadata = maskResponsesMetadata(metadata);
  return branded;
}

/**
 * Apply branding to chat response
 *
 * This function:
 * 1. Replaces actual model names with "Ailin¹" (if configured)
 * 2. Hides detailed metadata (if configured)
 * 3. Preserves internal tracking for analytics
 *
 * @param response - Original chat response
 * @param options - When `explicitModel` is set to the model the client
 *   explicitly pinned on this request (see getPinnedModelId) and the response
 *   was executed by that exact model, branding is SKIPPED: the user named the
 *   model themselves, so redacting its identity would only obscure their own
 *   choice. Strategy/alias/auto requests never match here — their requested
 *   id is not a catalog model id, so the executed model is always a different
 *   (delegated) one and stays branded. A pin that FAILED OVER to another
 *   model also stays branded: the user did not get what they asked for.
 * @returns Branded response
 */
export function applyBranding(response: ChatResponse, options?: BrandingOptions): ChatResponse {
  if (options?.explicitModel && responseExecutedExplicitModel(response, options.explicitModel)) {
    // Identity of the pinned model stays, but the defensive passthrough-strip
    // below still applies: a pinned request can hit a provider that passes
    // its raw upstream JSON through, and system_fingerprint leaked verbatim
    // through exactly this class of hole before (see the P1-3 comment).
    // Copied (not mutated in place) so both paths have the same
    // returns-a-new-object contract.
    const preserved = { ...response };
    if (brandingConfig.hideModels) {
      delete (preserved as Record<string, unknown>).system_fingerprint;
    }
    return preserved;
  }

  const branded = { ...response };

  // Replace model name with brand name
  if (brandingConfig.hideModels) {
    branded.model = brandingConfig.brandName;

    // `system_fingerprint` isn't in the ChatResponse type (no adapter sets
    // it) but reaches this function anyway on responses that pass a
    // provider's raw upstream JSON straight through -- TS structural typing
    // doesn't strip excess runtime properties a variable carries, only
    // flags object literals. Confirmed live: a self-hosted vLLM response
    // leaked "system_fingerprint":"vllm-0.21.0-..." verbatim in the exact
    // JSON payload whose message.content correctly refused to name the
    // underlying model — the branding filter needs to catch fields it
    // doesn't know the shape of, not just the ones it does.
    delete (branded as Record<string, unknown>).system_fingerprint;
  }

  // Process metadata.
  //
  // `ailin_metadata` is a discriminated union: SSE chunk variants
  // (`AilinProgressMetadata`, `AilinObserverMetadata`,
  // `AilinClarificationMetadata`) carry a `type` discriminator field.
  // Completion metadata (`AilinMetadata`) does NOT have `type`. Branding
  // only applies to the completion variant (the others don't carry model
  // names or strategy info to redact). Discriminate via `'type' in m`.
  if (branded.ailin_metadata && !('type' in branded.ailin_metadata)) {
    branded.ailin_metadata = applyMetadataBranding(branded.ailin_metadata, options);
  }

  return branded;
}

/**
 * Apply branding to metadata
 *
 * Modes:
 * 1. hideModels: false, minimalMetadata: false
 *    → Show everything (default, transparent mode)
 *
 * 2. hideModels: true, minimalMetadata: false
 *    → Hide model names, KEEP strategy visible
 *
 * 3. hideModels: true, minimalMetadata: true
 *    → Hide everything except cost, time, and strategy
 *
 * Strategy is ALWAYS visible to maintain transparency about orchestration approach.
 *
 * @param metadata - Original metadata
 * @returns Branded metadata
 */
function applyMetadataBranding(metadata: AilinMetadata, options?: BrandingOptions): AilinMetadata {
  const branded = { ...metadata };

  // Store actual data for internal tracking
  if (brandingConfig.hideModels || brandingConfig.minimalMetadata) {
    // `models_used` is optional on completion metadata (e.g. a consensus final
    // chunk whose voters all failed to report identity) — spreading undefined
    // here killed the whole collective SSE stream mid-flight ("metadata
    // .models_used is not iterable", seen live 2026-10-20 via the chat→ci
    // free-tier path). Missing identity = nothing to hide, not a crash.
    const modelsUsed = Array.isArray(metadata.models_used) ? metadata.models_used : [];
    branded._internal = {
      actual_models: [...modelsUsed],
      actual_providers: extractProviders(modelsUsed),
      actual_strategy: metadata.strategy_used,
    };

    // Log detailed metadata for internal analytics
    if (brandingConfig.logDetailedMetadata) {
      log.debug(
        {
          actual_models: branded._internal.actual_models,
          actual_providers: branded._internal.actual_providers,
          actual_strategy: branded._internal.actual_strategy,
          cost: metadata.cost_usd,
          duration: metadata.execution_time_ms,
          quality: metadata.quality_score,
        },
        'Detailed metadata (internal tracking)'
      );
    }
  }

  // Apply branding based on configuration
  if (brandingConfig.hideModels) {
    // Replace model names with brand name
    branded.models_used = [brandingConfig.brandName];
    // `models_served` (A10c item 6) carries the same real model identities as
    // models_used and rode the streaming final chunk UNREDACTED until 2026-11.
    if (Array.isArray(branded.models_served) && branded.models_served.length > 0) {
      branded.models_served = [brandingConfig.brandName];
    }
    if (typeof branded.resolved_model === 'string' && branded.resolved_model.length > 0) {
      branded.resolved_model = brandingConfig.brandName;
    }
    if (Array.isArray(branded.fallback_chain) && branded.fallback_chain.length > 0) {
      branded.fallback_chain = [brandingConfig.brandName];
    }
    if (
      typeof branded.final_decider_model_id === 'string' &&
      branded.final_decider_model_id.length > 0
    ) {
      branded.final_decider_model_id = brandingConfig.brandName;
    }
    if (
      typeof branded.final_decider_model_name === 'string' &&
      branded.final_decider_model_name.length > 0
    ) {
      branded.final_decider_model_name = brandingConfig.brandName;
    }

    // Per-participant provenance (`subcalls[]`, `verification`, `provider`,
    // ...) carried the real model id, name and provider of every collective
    // member on the buffered wire. Operators keep it (experiments and canaries
    // read it); everyone else gets the brand. The masking reads the ORIGINAL
    // metadata for the references to scrub out of free text, because
    // models_used above was already replaced.
    if (!options?.preserveInternalIdentity) {
      maskInternalProvenance(branded, metadata);
    }

    // ALWAYS keep strategy visible (transparency about orchestration approach)
    // Strategy is NOT prefixed with "ailin-" to keep it clean and informative
    // Examples: "single", "collaborative", "consensus", "cost-cascade"

    if (brandingConfig.minimalMetadata) {
      // Minimal mode: hide triage details and quality score, but KEEP strategy
      delete branded.triage_intent;
      delete branded.triage_complexity;
      delete branded.triage_strategy;
      delete branded.quality_score;
      // strategy_used is preserved
    }
    // else: Full metadata mode - keep everything except model names
  }

  // CI-CHAT-0016 — `_internal` is documented server-side-only
  // (types/index.ts: "Internal tracking (never exposed to client)") but it
  // used to survive onto the wire with the REAL model/provider names even
  // with hideModels ON — the redaction above replaced `models_used` while
  // `_internal.actual_models` rode along verbatim. The detailed analytics
  // log above already captured the actual values; nothing server-side reads
  // `_internal` after this boundary (verified: only writer is the cache path
  // in chat-request-processor, and its cache_layer/cache_latency are
  // write-only), so the client boundary strips it unconditionally.
  delete branded._internal;

  return branded;
}

/**
 * Extract provider names from model names
 *
 * Examples:
 * - "gpt-4o" → "openai"
 * - "claude-3-opus" → "anthropic"
 * - "gemini-pro" → "google"
 *
 * @param modelNames - Array of model names
 * @returns Array of provider names
 */
function extractProviders(modelNames: string[]): string[] {
  const providers = new Set<string>();

  for (const modelName of modelNames) {
    const provider = inferProvider(modelName);
    if (provider) {
      providers.add(provider);
    }
  }

  return Array.from(providers);
}

/**
 * Infer provider from model name
 *
 * @param modelName - Model name
 * @returns Provider name or 'unknown'
 */
function inferProvider(modelName: string): string {
  const lower = modelName.toLowerCase();

  if (
    lower.includes('gpt') ||
    lower.includes('o1') ||
    lower.includes('o3') ||
    lower.includes('o4') ||
    lower.includes('dall-e') ||
    lower.includes('sora')
  ) {
    return 'openai';
  }
  if (lower.includes('claude')) {
    return 'anthropic';
  }
  if (lower.includes('gemini')) {
    return 'google';
  }
  if (lower.includes('deepseek')) {
    return 'deepseek';
  }
  if (
    lower.includes('mistral') ||
    lower.includes('mixtral') ||
    lower.includes('codestral') ||
    lower.includes('pixtral')
  ) {
    return 'mistral';
  }
  if (lower.includes('grok')) {
    return 'xai';
  }
  if (lower.includes('command') || lower.includes('embed') || lower.includes('rerank')) {
    return 'cohere';
  }
  if (lower.includes('qwen')) {
    return 'qwen';
  }
  if (lower.includes('ernie')) {
    return 'ernie';
  }

  return 'unknown';
}

/**
 * Get branding configuration (for debugging)
 */
export function getBrandingConfig() {
  return {
    hideModels: brandingConfig.hideModels,
    brandName: brandingConfig.brandName,
    minimalMetadata: brandingConfig.minimalMetadata,
    logDetailedMetadata: brandingConfig.logDetailedMetadata,
  };
}

/**
 * True when real model and provider identities must not appear on the wire
 * (AILIN_HIDE_MODELS). Routes that return their own payload shape use this to
 * decide whether to run {@link maskModelIdentityDeep}.
 */
export function isModelIdentityHidden(): boolean {
  return brandingConfig.hideModels;
}

/**
 * Check if branding is enabled
 */
export function isBrandingEnabled(): boolean {
  return brandingConfig.hideModels || brandingConfig.minimalMetadata;
}
