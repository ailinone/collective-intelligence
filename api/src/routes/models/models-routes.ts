// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Model management routes
 * GET /v1/models/list
 * GET /v1/models/:id
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
// Authentication handled by global middleware
import { ProviderRegistry } from '@/providers/provider-registry';
import { logger } from '@/utils/logger';
import { getAllCatalogModels, getModelById } from '@/services/model-catalog-service';
import { prisma } from '@/database/client';
import type { Model } from '@/types';
import {
  extractModelModalities,
  inferEndpointCompatibility,
  inferSupportedEndpoints,
  normalizeOperationEndpoint,
  type ModelOperationEndpoint,
} from '@/services/model-capability-inference';
import { Readable } from 'node:stream';
import { getAilinVirtualModelProfiles } from '@/services/ailin-virtual-model-service';
import { createSingleFlightLastGood } from '@/utils/single-flight-last-good';
import { buildModelsRouteErrorResponse } from './models-route-errors';
// Serialization + pagination core. Extracted into a dependency-light module so
// the row-shaping and pagination logic is unit-testable without the heavy
// provider-registry/DB import chain. See models-list-serialization.ts for the
// 2026-06-10 OOM background that motivated bounded-by-default responses.
import {
  AILIN_VIRTUAL_DISCOVERY_SOURCE,
  buildAilinAliasEntry,
  buildModelDto,
  buildModelsFacets,
  buildStrategyTierCompositeEntries,
  entrySupportsEndpoint,
  filterRankedEntries,
  getModelMetadata,
  hasModelsListFilters,
  resolveModelsPage,
  streamModelsResponse,
  type ModelsListFilters,
  type RankedEntry,
} from './models-list-serialization';
// CAT-001/A4: additive versioned-descriptor fields for composite
// `<family>:<tier>` targets on GET /v1/models/:id.
import { buildStrategyDescriptorById } from './strategy-descriptors';
// CAT-001/A2: the dedicated chat service identity may not bulk-export the
// catalog (?all=true / ?scope=all) on these list routes.
import { rejectCatalogBulkForChatServicePreHandler } from '@/services/chat-service-identity';
// ci#735: origin-side dedup of duplicate logical-model rows (same model id
// offered by N providers shipped N rows per page in prod).
import {
  dedupRankedEntries,
  noteCatalogDedupCollapsed,
  resolveCatalogDedupEnabled,
} from './models-dedup';

const CHAT_CAPABILITIES = new Set(['chat', 'text_generation', 'streaming']);
const OPENAI_CHAT_ENDPOINTS = new Set([
  'chat_completions',
  'chat_completions_special',
  'chat_completions_audio',
  'responses',
]);
// SOTA dynamic-discovery (2026-04-27): chat-eligibility for OpenAI models is
// determined by the fetcher-populated `metadata.endpoint` and the model's
// `capabilities` array — NOT by string-matching the model id against a
// hardcoded list of legacy completion-only families. The OpenAI fetcher
// already populates `endpoint: 'completions'` and `capabilities: ['completions',
// 'text_generation']` for legacy models (see openai-model-fetcher.ts), so the
// previous `OPENAI_COMPLETION_ONLY_HINTS` substring scan was redundant
// classification at the route layer that masked itself as discovery.
const RUNTIME_SIGNAL_LOOKBACK_HOURS = Math.max(
  1,
  Number(process.env.MODEL_RUNTIME_SIGNAL_LOOKBACK_HOURS || 48)
);
const RUNTIME_SIGNAL_CACHE_TTL_MS = Math.max(
  5_000,
  Number(process.env.MODEL_RUNTIME_SIGNAL_CACHE_TTL_MS || 60_000)
);

type RuntimeModelSignal = {
  successCount: number;
  provider404Count: number;
  policyBlockedCount: number;
};

type RuntimeSignalRow = {
  model_name: string;
  success_count: bigint | number;
  provider_404_count: bigint | number;
  policy_blocked_count: bigint | number;
};

type ModelsScope = 'runnable' | 'all' | 'discovered';

type ModelsListQuery = {
  scope?: ModelsScope;
  endpoint?: string;
  // Pagination (default path). `limit` is clamped to [1, MAX_PAGE_SIZE];
  // `offset` is clamped to >= 0. Fastify coerces the query strings to numbers
  // via the route schema, so non-integer input is rejected with 400 upstream.
  limit?: number;
  offset?: number;
  // Opt-in to the full, streamed inventory. When true, `limit`/`offset` are
  // ignored and the entire scoped+filtered result set is streamed as a JSON
  // array (memory-bounded). Default false → bounded page.
  all?: boolean;
  // Server-side search/filter params (2026-08). All optional, case-insensitive,
  // applied in-memory over the cached ranked list BEFORE pagination, so they
  // compose with limit/offset/all. When none is present the behavior is
  // byte-identical to the pre-search endpoint.
  search?: string;
  provider?: string;
  capability?: string;
  modality?: string;
};

// Last-good bound and failure handling for the runtime-signals aggregate
// (catalog load audit 2026-09-24, R10). The query scans 48 h of
// request_logs; it used to run with no single-flight (every concurrent
// request after expiry fired its own copy) and, on failure, returned a NEW
// empty Map per request, which also defeated the ranked-catalog memo below
// (keyed on the signals reference) and re-ranked the full catalog on every
// request.
const RUNTIME_SIGNAL_MAX_STALE_MS = Math.max(
  0,
  Number(process.env.MODEL_RUNTIME_SIGNAL_MAX_STALE_MS || 30 * 60_000)
);
const RUNTIME_SIGNAL_RETRY_BACKOFF_MS = Math.max(
  1_000,
  Number(process.env.MODEL_RUNTIME_SIGNAL_RETRY_BACKOFF_MS || 30_000)
);
const RUNTIME_SIGNAL_WAIT_TIMEOUT_MS = Math.max(
  100,
  Number(process.env.MODEL_RUNTIME_SIGNAL_WAIT_TIMEOUT_MS || 5_000)
);
// Stable reference: served whenever no usable signals exist. Never mutated.
const NO_RUNTIME_SIGNALS: Map<string, RuntimeModelSignal> = new Map();

function toNumber(value: bigint | number | null | undefined): number {
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return typeof value === 'number' ? value : 0;
}

function modelLookupKey(name: string): string {
  return name.trim().toLowerCase();
}

function modelRuntimeSignal(
  model: Model,
  runtimeSignals: Map<string, RuntimeModelSignal>
): RuntimeModelSignal | undefined {
  return runtimeSignals.get(modelLookupKey(model.name));
}

async function loadRuntimeSignals(): Promise<Map<string, RuntimeModelSignal>> {
  const rows = await prisma.$queryRaw<RuntimeSignalRow[]>`
    SELECT
      lower(trim(request->>'model')) AS model_name,
      COUNT(*) FILTER (WHERE status = 'success') AS success_count,
      COUNT(*) FILTER (
        WHERE status = 'error'
          AND (
            COALESCE(error_message, '') ILIKE '%OpenRouter API error: 404%'
            OR COALESCE(error_message, '') ILIKE '%No endpoints found matching your data policy%'
            OR COALESCE(error_message, '') ILIKE '%model_not_found%'
          )
      ) AS provider_404_count,
      COUNT(*) FILTER (
        WHERE status = 'error'
          AND COALESCE(error_message, '') ILIKE '%No endpoints found matching your data policy%'
      ) AS policy_blocked_count
    FROM request_logs
    WHERE endpoint = '/v1/chat/completions'
      AND created_at > NOW() - make_interval(hours => ${RUNTIME_SIGNAL_LOOKBACK_HOURS})
      AND request ? 'model'
      AND lower(trim(request->>'model')) <> 'auto'
    GROUP BY lower(trim(request->>'model'))
  `;

  const value = new Map<string, RuntimeModelSignal>();
  for (const row of rows) {
    const key = modelLookupKey(row.model_name);
    if (!key) continue;
    value.set(key, {
      successCount: toNumber(row.success_count),
      provider404Count: toNumber(row.provider_404_count),
      policyBlockedCount: toNumber(row.policy_blocked_count),
    });
  }
  return value;
}

// Single-flight, stale-while-revalidate, bounded last-good (R10). A failure
// or a slow first load never fails /v1/models: ranking just runs without
// signals (NO_RUNTIME_SIGNALS) until the aggregate is available again.
const runtimeSignalsSource = createSingleFlightLastGood<Map<string, RuntimeModelSignal>>({
  load: loadRuntimeSignals,
  fallback: NO_RUNTIME_SIGNALS,
  ttlMs: RUNTIME_SIGNAL_CACHE_TTL_MS,
  maxStaleMs: RUNTIME_SIGNAL_MAX_STALE_MS,
  retryBackoffMs: RUNTIME_SIGNAL_RETRY_BACKOFF_MS,
  waitTimeoutMs: RUNTIME_SIGNAL_WAIT_TIMEOUT_MS,
  onError: (error: unknown) => {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn(
      { error: errorMessage, retryBackoffMs: RUNTIME_SIGNAL_RETRY_BACKOFF_MS },
      'Failed to load runtime model signals; serving last-good or no signals'
    );
  },
});

function getRuntimeSignals(): Promise<Map<string, RuntimeModelSignal>> {
  return runtimeSignalsSource.get();
}

function computeCatalogRank(model: Model, signal?: RuntimeModelSignal): number {
  const successScore = Math.min(signal?.successCount ?? 0, 200) * 10;
  const reliabilityScore = Number(model.performance?.reliability ?? 0) * 100;
  const qualityScore = Number(model.performance?.quality ?? 0) * 50;
  const policyPenalty = (signal?.policyBlockedCount ?? 0) * 1000;
  const provider404Penalty = (signal?.provider404Count ?? 0) * 250;
  const noChatPenalty = model.capabilities.includes('chat') ? 0 : 100;

  return (
    successScore +
    reliabilityScore +
    qualityScore -
    policyPenalty -
    provider404Penalty -
    noChatPenalty
  );
}

function stripChatCapabilities(model: Model): Model {
  return {
    ...model,
    capabilities: model.capabilities.filter((capability) => !CHAT_CAPABILITIES.has(capability)),
  };
}

function sanitizeModelForChatEligibility(model: Model, signal?: RuntimeModelSignal): Model {
  const metadata = getModelMetadata(model);

  if (signal && signal.policyBlockedCount > 0 && signal.successCount === 0) {
    return stripChatCapabilities(model);
  }

  if (model.provider === 'openai') {
    // SOTA dynamic-discovery: classify chat eligibility from upstream-derived
    // signals only (metadata.endpoint set by the fetcher; capabilities array
    // populated from the fetcher's classification). No model-id substring
    // matching at the route layer.
    const endpointRaw = metadata?.endpoint;
    const endpoint = typeof endpointRaw === 'string' ? endpointRaw.toLowerCase() : undefined;
    const endpointDisallowsChat = endpoint ? !OPENAI_CHAT_ENDPOINTS.has(endpoint) : false;
    const completionOnlyByCapability = model.capabilities.includes('completions');

    if (endpointDisallowsChat || completionOnlyByCapability) {
      return stripChatCapabilities(model);
    }

    return model;
  }

  if (model.provider !== 'google') {
    return model;
  }

  const supportsGenerateContentRaw = metadata?.supportsGenerateContent;
  const supportsGenerateContent =
    typeof supportsGenerateContentRaw === 'boolean' ? supportsGenerateContentRaw : undefined;

  const hasComputerUseCapability = model.capabilities.includes('computer_use');
  const nameSuggestsComputerUse = model.name.toLowerCase().includes('computer-use');

  const mustDisableChatCapabilities =
    supportsGenerateContent === false ||
    ((hasComputerUseCapability || nameSuggestsComputerUse) && supportsGenerateContent !== true);

  if (!mustDisableChatCapabilities) {
    return model;
  }

  return stripChatCapabilities(model);
}

function normalizeModelIdParam(rawId: string): string {
  if (!rawId.includes('%')) {
    return rawId;
  }

  try {
    return decodeURIComponent(rawId);
  } catch {
    return rawId;
  }
}

// Shared querystring schema for both /v1/models and /v1/models/list. Fastify
// coerces query strings to the declared types (so non-integer limit/offset is
// rejected with 400) and, because additionalProperties is false, unknown query
// params are rejected. `limit`/`offset`/`all` are the pagination controls.
const MODELS_LIST_QUERYSTRING_SCHEMA = {
  type: 'object',
  properties: {
    scope: {
      type: 'string',
      enum: ['runnable', 'all', 'discovered'],
      description:
        'runnable=only providers with registered adapters (default; current ratio ≈ 99.99% of catalog after 2026-05-06 closure batch); all/discovered=full discovered inventory including providers without runtime adapters',
    },
    endpoint: {
      type: 'string',
      description:
        'Optional endpoint compatibility filter. Canonical: chat_completions, responses, completions, embeddings, images, videos, audio_speech, audio_transcriptions, realtime. Aliases accepted (e.g. chat, tts, stt).',
    },
    limit: {
      type: 'integer',
      description: 'Max rows per page. Default 100, clamped to [1, 1000]. Ignored when all=true.',
    },
    offset: {
      type: 'integer',
      description:
        '0-based row offset into the scoped+endpoint-filtered result set. Default 0, clamped to >= 0. Ignored when all=true.',
    },
    all: {
      type: 'boolean',
      description:
        'Opt-in to the FULL inventory, streamed as a JSON array so peak memory stays bounded regardless of catalog size. Ignores limit/offset. Default false → bounded page. Prefer paging via limit/offset; only set all=true when you genuinely need every row.',
    },
    search: {
      type: 'string',
      description:
        'Case-insensitive server-side search over id/name/displayName. Whitespace-separated tokens are combined with AND; each token matches by substring (which covers id prefixes). Example: ?search=qwen3 next. When present, the response also includes a `facets` object with provider/capability counts over the filtered result.',
    },
    provider: {
      type: 'string',
      description:
        'Exact (case-insensitive) provider filter — matches the row `provider` or `originProvider` field.',
    },
    capability: {
      type: 'string',
      description:
        'Filter to models whose `capabilities` array contains this value (e.g. chat, function_calling).',
    },
    modality: {
      type: 'string',
      description:
        'Filter to models whose `modalities` (input or output) contain this value (e.g. text, image).',
    },
  },
  additionalProperties: false,
} as const;

// Shared 200 response schema. NOTE: Fastify's response serializer DROPS any
// property absent from this schema, so `pagination` and `counts.matched` MUST
// be declared here or they vanish from the bounded-page response. (The
// `?all=true` stream path sends a raw Readable and bypasses this serializer.)
const MODELS_LIST_RESPONSE_200_SCHEMA = {
  description: 'List of models with count + pagination metadata',
  type: 'object',
  properties: {
    object: { type: 'string' },
    scope: { type: 'string' },
    endpointFilter: { type: ['string', 'null'] },
    counts: {
      type: 'object',
      description:
        'Cardinality at each filter stage so callers can see the runnable-vs-catalog gap without a second request. catalog≥runnable≥scoped≥matched≥returned.',
      properties: {
        catalog: { type: 'number', description: 'Total active rows in DB catalog' },
        runnable: { type: 'number', description: 'Models whose provider has a registered adapter' },
        scoped: {
          type: 'number',
          description: 'After applying scope filter (runnable/all/discovered)',
        },
        matched: {
          type: 'number',
          description:
            'After applying optional endpoint + search/provider/capability/modality filters (full filtered result set being paged)',
        },
        returned: {
          type: 'number',
          description:
            'Rows in THIS page (length of data array, INCLUDING the additive ailin-* alias rows)',
        },
        aliases: {
          type: 'number',
          description:
            'Additive first-party ailin-* virtual alias rows prepended to data. NOT included in catalog/runnable/scoped/matched, and exempt from limit/offset.',
        },
        strategyComposites: {
          type: 'number',
          description:
            'Additive <strategy>:<tier> composite rows (e.g. consensus:large) prepended to data, right after the ailin-* aliases. Same treatment as aliases: NOT included in catalog/runnable/scoped/matched, and exempt from limit/offset.',
        },
        dedupCollapsed: {
          type: 'number',
          description:
            'Duplicate logical-model rows removed by the origin-side dedup pass (ci#735). 0 while MODELS_CATALOG_DEDUP is off. matched/total are post-dedup when the flag is on.',
        },
      },
      required: ['catalog', 'runnable', 'scoped', 'matched', 'returned'],
    },
    pagination: {
      type: 'object',
      description:
        'Bounded-page metadata. Page through the full result set by following nextOffset until hasMore is false. (Absent from the ?all=true streamed response.)',
      properties: {
        limit: { type: 'number', description: 'Effective page size after clamping to [1, 1000]' },
        offset: { type: 'number', description: 'Effective 0-based offset after clamping to >= 0' },
        total: {
          type: 'number',
          description: 'Total rows matching scope+endpoint+search filters (== counts.matched)',
        },
        returned: {
          type: 'number',
          description:
            'Rows in this page (== counts.returned == data.length, INCLUDING additive ailin-* alias rows)',
        },
        hasMore: { type: 'boolean', description: 'True when more rows exist beyond this page' },
        nextOffset: {
          type: ['number', 'null'],
          description: 'offset+limit when hasMore, else null',
        },
      },
      required: ['limit', 'offset', 'total', 'returned', 'hasMore', 'nextOffset'],
    },
    facets: {
      type: 'object',
      description:
        'Present only when ?search= is given: provider/capability counts computed over the FILTERED result set (top 12 by count), so clients can render drill-down facets.',
      properties: {
        providers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              count: { type: 'number' },
            },
            required: ['name', 'count'],
          },
        },
        capabilities: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              count: { type: 'number' },
            },
            required: ['name', 'count'],
          },
        },
      },
    },
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          displayName: { type: 'string' },
          provider: { type: 'string' },
          originProvider: { type: 'string' },
          executionProvider: { type: 'string' },
          resolvedProvider: { type: ['string', 'null'] },
          runnable: { type: 'boolean' },
          fallbackChain: { type: 'array', items: { type: 'string' } },
          operability: { type: 'string', enum: ['operational', 'non_operational'] },
          nonOperationalReasons: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          discoverySource: { type: ['string', 'null'] },
          discoveryTimestamp: { type: ['string', 'null'], format: 'date-time' },
          inventoryClass: {
            type: 'string',
            enum: [
              'compliant-dynamic-discovery',
              'compliant-deployment-discovery',
              'compliant-machine-readable-official-catalog',
              // Phase 6 Fix 7 (2026-04-30): pinnedFallback-by-design —
              // `pinnedFallback.reason: 'no-list-endpoint'` providers
              // (perplexity, recraft, runwayml, bfl, inworld, v0, xiaomi-mimo).
              // Compliant because the operator-curated list IS the inventory
              // contract.
              'pinnedFallback-by-design',
              'non-compliant-hardcoded-inventory',
              'non-compliant-no-machine-readable-discovery',
              'non-compliant-runtime-not-materialized',
              'not-applicable-non-model-surface',
              'self-hosted-runtime-dependent',
              'unclassified',
            ],
          },
          contextWindow: { type: 'number' },
          maxOutputTokens: { type: 'number' },
          capabilities: { type: 'array', items: { type: 'string' } },
          modalities: { type: 'array', items: { type: 'string' } },
          endpoints: { type: 'array', items: { type: 'string' } },
          endpointCompatibility: {
            type: 'object',
            additionalProperties: {
              type: 'string',
              enum: ['explicit', 'inferred'],
            },
          },
          pricing: {
            type: 'object',
            properties: {
              inputCostPer1M: { type: 'number' },
              outputCostPer1M: { type: 'number' },
              currency: { type: 'string' },
            },
          },
          performance: { type: 'object' },
          status: { type: 'string' },
          alsoOfferedBy: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Other providers offering this same logical model (ci#735 origin-side dedup). Present only when this row survived dedup as its group representative AND at least one other provider was collapsed into it; absent for singleton rows.',
          },
        },
      },
    },
  },
} as const;

// ── Ranked-catalog computation cache ─────────────────────────────────────────
// The operability resolution + rank + O(n log n) sort over the FULL catalog
// (~64k models) used to run from scratch on EVERY /v1/models request — including
// each page of a paginated walk over identical data. The inputs only change when
// the catalog cache (6-min TTL) or the runtime-signals cache (60s TTL) refreshes,
// and both return the SAME object reference within their TTL — so reference
// identity is an exact, zero-cost invalidation signal. Keyed by scope+endpoint
// (a small enum product, ~30 combinations max).
interface RankedComputation {
  modelsRef: unknown;
  signalsRef: unknown;
  matchedEntries: RankedEntry[];
  scopedCount: number;
  runnableCount: number;
}
const rankedComputationCache = new Map<string, RankedComputation>();
const RANKED_CACHE_MAX_KEYS = 64;

/**
 * Register model routes
 */
export async function registerModelRoutes(
  server: FastifyInstance,
  _providerRegistry: ProviderRegistry
): Promise<void> {
  /**
   * GET /v1/models (alias for /v1/models/list for OpenAI compatibility)
   * GET /v1/models/list
   * List all available models from all providers
   */
  const listModelsHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    // The querystring is validated by the route schema; the explicit type
    // lives here as a cast instead of on the handler signature on purpose:
    // a strictly-typed handler parameter derails fastify's RouteGeneric
    // inference the moment a preHandler joins the registration (TS2769 on
    // the server.get calls below).
    const query = request.query as ModelsListQuery;
    const requestLog = logger.child({
      endpoint: '/v1/models/list',
    });

    try {
      requestLog.debug('Fetching all models');

      const models = await getAllCatalogModels();

      // SOTA POLICY (2026-04-27): /v1/models reflects ONLY the runtime
      // materialized inventory. We do NOT fall back to a static catalog when
      // the DB is cold — emptiness is information, and a hardcoded fallback
      // would lie about what is actually reachable. Instead we kick the
      // central discovery service in the background and respond with an
      // empty list + a warn log. Subsequent requests after discovery completes
      // will surface the real, dynamically-discovered inventory.
      //
      // Discovery has built-in in-flight coalescing, so concurrent triggers
      // from many cold-start requests collapse into a single pass.
      if (models.length === 0) {
        requestLog.warn(
          'Model catalog empty at request time — triggering background discovery; ' +
            'response is empty until discovery completes (no static fallback by SOTA policy).'
        );
        void (async () => {
          try {
            const { getCentralModelDiscoveryService } =
              await import('@/services/central-model-discovery-service');
            const discovery = await getCentralModelDiscoveryService();
            await discovery.discoverAllModels();
          } catch (err) {
            requestLog.error(
              { error: err instanceof Error ? err.message : String(err) },
              'Background discovery trigger failed'
            );
          }
        })();
      }

      const runtimeSignals = await getRuntimeSignals();
      const requestedScope = query.scope ?? 'runnable';
      const scope: ModelsScope =
        requestedScope === 'all' || requestedScope === 'discovered' ? requestedScope : 'runnable';
      const endpointFilterRaw = query.endpoint;
      const endpointFilter =
        typeof endpointFilterRaw === 'string' && endpointFilterRaw.trim().length > 0
          ? normalizeOperationEndpoint(endpointFilterRaw)
          : undefined;

      if (
        typeof endpointFilterRaw === 'string' &&
        endpointFilterRaw.trim().length > 0 &&
        !endpointFilter
      ) {
        return reply.status(400).send({
          error: {
            code: 'invalid_endpoint_filter',
            message:
              'Unsupported endpoint filter. Use one of: chat_completions, responses, completions, embeddings, images, videos, audio_speech, audio_transcriptions, realtime.',
          },
        });
      }

      // ── Cached ranked computation ─────────────────────────────────────────
      // Reference-identity check against BOTH inputs: a hit means neither the
      // catalog nor the runtime signals refreshed since this (scope, endpoint)
      // combination was last computed, so the derived result is byte-identical.
      const rankedCacheKey = `${scope}|${endpointFilter ?? '*'}`;
      const cachedComputation = rankedComputationCache.get(rankedCacheKey);
      let computation: RankedComputation;

      if (
        cachedComputation &&
        cachedComputation.modelsRef === models &&
        cachedComputation.signalsRef === runtimeSignals
      ) {
        computation = cachedComputation;
        requestLog.debug({ scope, endpointFilter }, 'Ranked catalog served from cache');
      } else {
        const modelsWithOperability = models.map((model) => ({
          model,
          operability: _providerRegistry.getModelOperability(model),
        }));

        const scopedModels =
          scope === 'runnable'
            ? modelsWithOperability.filter((entry) => entry.operability.runnable)
            : modelsWithOperability;

        if (scope === 'runnable' && scopedModels.length !== modelsWithOperability.length) {
          requestLog.info(
            {
              scope,
              totalModels: modelsWithOperability.length,
              runnableModels: scopedModels.length,
              filteredOut: modelsWithOperability.length - scopedModels.length,
            },
            'Filtered catalog models to runnable providers'
          );
        }

        requestLog.info({ modelCount: scopedModels.length, scope }, 'Models fetched successfully');

        const ranked = scopedModels
          .map(({ model: rawModel, operability }) => {
            const signal = modelRuntimeSignal(rawModel, runtimeSignals);
            const model = sanitizeModelForChatEligibility(rawModel, signal);
            const rank = computeCatalogRank(model, signal);
            return { model, operability, rank };
          })
          .sort((a, b) => {
            if (b.rank !== a.rank) return b.rank - a.rank;
            return a.model.name.localeCompare(b.model.name);
          });

        // Apply the optional endpoint filter on the LIGHTWEIGHT ranked entries
        // (a string-array membership check) BEFORE building any row DTOs, so the
        // pagination window and the streamed array both operate on the final,
        // filtered result set. Building the full ~64k-row DTO array here is
        // exactly what overran the heap; we now build DTOs only for the rows we
        // actually emit (one page, or one-at-a-time while streaming).
        const matched: RankedEntry[] =
          endpointFilter !== undefined
            ? ranked.filter((entry) =>
                entrySupportsEndpoint(entry, endpointFilter as ModelOperationEndpoint)
              )
            : ranked;

        if (endpointFilter !== undefined) {
          requestLog.info(
            {
              endpointFilter,
              beforeCount: ranked.length,
              afterCount: matched.length,
            },
            'Applied endpoint compatibility filter'
          );
        }

        computation = {
          modelsRef: models,
          signalsRef: runtimeSignals,
          matchedEntries: matched,
          scopedCount: scopedModels.length,
          runnableCount: modelsWithOperability.filter((entry) => entry.operability.runnable).length,
        };
        rankedComputationCache.set(rankedCacheKey, computation);
        while (rankedComputationCache.size > RANKED_CACHE_MAX_KEYS) {
          const oldest = rankedComputationCache.keys().next().value;
          if (oldest === undefined) break;
          rankedComputationCache.delete(oldest);
        }
      }

      const matchedEntries = computation.matchedEntries;

      // ── Server-side search/filters (2026-08) ──────────────────────────────
      // Applied per-request IN MEMORY over the cached ranked list. The
      // rankedComputationCache key stays `scope|endpoint` (the BASE ranked
      // list): a regex-free lowercase+includes pass over ~105k entries costs
      // well under 50ms, so caching per-search keys would buy nothing and
      // evict the hot base entries. Filtering runs BEFORE resolveModelsPage so
      // pagination.total, counts.matched and facets all describe the same
      // post-filter set. When no filter param is present the ORIGINAL array
      // reference flows through untouched — byte-identical legacy behavior.
      const modelsListFilters: ModelsListFilters = {
        search: query.search,
        provider: query.provider,
        capability: query.capability,
        modality: query.modality,
      };
      const searchActive = hasModelsListFilters(modelsListFilters);
      const filteredEntries = searchActive
        ? filterRankedEntries(matchedEntries, modelsListFilters)
        : matchedEntries;
      if (searchActive) {
        requestLog.info(
          {
            filters: modelsListFilters,
            beforeCount: matchedEntries.length,
            afterCount: filteredEntries.length,
          },
          'Applied server-side search filters'
        );
      }
      // ── Origin-side dedup (ci#735, MODELS_CATALOG_DEDUP) ─────────────────
      // The DB catalog is provider-scoped (uid = MD5(provider ':' model_id)),
      // so one logical model offered by N providers is N ranked rows; the chat
      // frontend dedupes as a palliative (chat#111) while pagination.total
      // overstated. When the flag is on, collapse to one row per equivalence
      // group AFTER ranking+filters (the surviving row is the group's
      // best-ranked representative) so counts.matched, facets and
      // pagination.total all describe the post-dedup set. Flag off = the
      // original array reference flows through, byte-identical legacy path.
      let catalogEntries = filteredEntries;
      let dedupCollapsed = 0;
      let alsoOfferedBy: ReadonlyMap<RankedEntry, readonly string[]> | undefined;
      if (resolveCatalogDedupEnabled()) {
        const deduped = dedupRankedEntries(filteredEntries);
        catalogEntries = deduped.entries;
        alsoOfferedBy = deduped.alsoOfferedBy;
        dedupCollapsed = deduped.collapsedRows;
        if (dedupCollapsed > 0) {
          noteCatalogDedupCollapsed(dedupCollapsed, 'page');
          requestLog.info(
            {
              beforeCount: filteredEntries.length,
              afterCount: catalogEntries.length,
              collapsedRows: dedupCollapsed,
            },
            'Applied origin-side catalog dedup'
          );
        }
      }

      const facets =
        typeof query.search === 'string' && query.search.trim().length > 0
          ? buildModelsFacets(catalogEntries)
          : undefined;

      // ── Ailin first-party virtual aliases (flagship surface) ─────────────
      // ailin-auto/best/fast/… are request-time orchestration aliases (no DB
      // catalog row; resolved server-side in normalizeChatRequest, so listing
      // them is safe — selecting one just works). They are deliberately NOT
      // gated by AILIN_HIDE_MODELS: that flag masks raw *provider* model names
      // in chat responses, while these aliases ARE the brand's own first-party
      // presets and must always be visible. Semantics are strictly ADDITIVE:
      // prepended first in `data`, never counted in the DB-derived
      // counts.catalog/runnable/scoped/matched (surfaced separately in
      // counts.aliases), and never consuming page slots — limit/offset apply
      // to the DB result set only, so existing pagination walks are unaffected.
      const baseAliasEntries = getAilinVirtualModelProfiles()
        .map((profile) => buildAilinAliasEntry(profile))
        .filter(
          (entry) =>
            endpointFilter === undefined ||
            entrySupportsEndpoint(entry, endpointFilter as ModelOperationEndpoint)
        );
      // Search filters apply to alias rows too — searching "qwen" must not
      // surface ailin-auto at the top of every page.
      const ailinAliasEntries = searchActive
        ? filterRankedEntries(baseAliasEntries, modelsListFilters)
        : baseAliasEntries;
      requestLog.debug(
        { aliasCount: ailinAliasEntries.length, endpointFilter },
        `Exposed ${AILIN_VIRTUAL_DISCOVERY_SOURCE} model aliases`
      );

      // ── `<strategy>:<tier>` composite rows (e.g. `consensus:large`) ───────
      // Same additive treatment as the legacy ailin-* aliases above (see
      // models-list-serialization.ts for the full background): these are
      // real, executionReady selectable targets resolved identically by
      // normalizeChatRequest, but were never listed as rows here, making them
      // impossible to select from chat's UI (ModelSelector.svelte resets any
      // id absent from this response). Listed with the SAME provider id and
      // buildModelDto serializer as the legacy aliases so chat's existing
      // provider-keyed capability gating picks them up with zero chat-side
      // changes.
      const baseStrategyTierEntries = buildStrategyTierCompositeEntries().filter(
        (entry) =>
          endpointFilter === undefined ||
          entrySupportsEndpoint(entry, endpointFilter as ModelOperationEndpoint)
      );
      const strategyTierEntries = searchActive
        ? filterRankedEntries(baseStrategyTierEntries, modelsListFilters)
        : baseStrategyTierEntries;
      requestLog.debug(
        { strategyTierCount: strategyTierEntries.length, endpointFilter },
        'Exposed <strategy>:<tier> composite model rows'
      );

      // Expose count metadata so callers can see the runnable-vs-catalog
      // gap WITHOUT a second request to scope=all. Historically the gap
      // was severe (~5k runnable vs 64k catalog) which left users
      // confused about why "the catalog is so small". After the
      // 2026-05-06 closure batch (soft-fail registration + dedicated
      // factory bindings + alibaba/aws-bedrock catalog rows + env_file
      // fixes) the runnable count climbed to ~64,840 / 64,849 (99.99%).
      // The `counts` field stays in the response so any future
      // regression in adapter registration is immediately visible.
      const runnableCount = computation.runnableCount;
      const scopedCount = computation.scopedCount;
      const catalogTotal = models.length;
      const matchedTotal = catalogEntries.length;
      // Operator visibility: when runnable/catalog ratio is very low,
      // surface it. Indicates many providers lack registered adapters
      // (likely missing API keys / plugin not loaded).
      if (catalogTotal > 0 && runnableCount / catalogTotal < 0.2) {
        requestLog.warn(
          {
            catalog: catalogTotal,
            runnable: runnableCount,
            scoped: scopedCount,
            matched: matchedTotal,
            ratio: (runnableCount / catalogTotal).toFixed(3),
          },
          'Low runnable/catalog ratio — many providers may lack registered adapters'
        );
      }

      // ── Full-inventory opt-in: stream the whole matched set ──────────────
      // `?all=true` bypasses pagination and STREAMS the JSON array, serializing
      // one row at a time so peak memory stays bounded regardless of catalog
      // size. This is the memory-safe successor to the old default that
      // buffered all ~64k rows into a single ~53MB string and crash-looped the
      // container (2026-06-10 OOM / exit 139). Stream sends bypass Fastify's
      // response-schema serializer, so the shape here is authoritative.
      if (query.all === true) {
        const counts = {
          catalog: catalogTotal,
          runnable: runnableCount,
          scoped: scopedCount,
          matched: matchedTotal,
          returned: matchedTotal + ailinAliasEntries.length + strategyTierEntries.length,
          aliases: ailinAliasEntries.length,
          strategyComposites: strategyTierEntries.length,
        };
        requestLog.info({ ...counts, streamed: true }, 'Streaming full model inventory (all=true)');
        const head = {
          object: 'list',
          scope,
          endpointFilter: endpointFilter ?? null,
          streamed: true,
          counts,
          ...(facets ? { facets } : {}),
        };
        reply.header('content-type', 'application/json; charset=utf-8');
        // Alias rows stream FIRST, then strategy:tier composites, then the
        // DB-derived matched set — without copying the (potentially ~64k-entry)
        // array; a generator keeps the stream lazy so peak memory stays O(1 row).
        const aliasFirstEntries = (function* (): Generator<RankedEntry> {
          yield* ailinAliasEntries;
          yield* strategyTierEntries;
          yield* catalogEntries;
        })();
        if (dedupCollapsed > 0) noteCatalogDedupCollapsed(dedupCollapsed, 'stream');
        return reply.send(
          Readable.from(streamModelsResponse(head, aliasFirstEntries, alsoOfferedBy), {
            objectMode: false,
          })
        );
      }

      // ── Default: bounded page ────────────────────────────────────────────
      // resolveModelsPage clamps limit to [1, MAX_PAGE_SIZE] and offset to >= 0,
      // then slices the matched set. Only THIS page's rows are turned into DTOs
      // and serialized, so peak memory is O(page) not O(catalog).
      const page = resolveModelsPage(catalogEntries, {
        limit: query.limit,
        offset: query.offset,
      });
      const data = [
        ...ailinAliasEntries.map((entry) => buildModelDto(entry)),
        ...strategyTierEntries.map((entry) => buildModelDto(entry)),
        ...page.pageEntries.map((entry) => buildModelDto(entry, alsoOfferedBy?.get(entry))),
      ];

      const counts = {
        catalog: catalogTotal, // total rows in DB
        runnable: runnableCount, // pass operability gate
        scoped: scopedCount, // after scope filter
        matched: matchedTotal, // after endpoint filter (full result set)
        returned: data.length, // rows in THIS response (page + additive aliases + composites)
        aliases: ailinAliasEntries.length, // additive alias rows, not in the counts above
        strategyComposites: strategyTierEntries.length, // additive <strategy>:<tier> rows, not in the counts above
        dedupCollapsed, // rows removed by the origin-side dedup pass (0 when MODELS_CATALOG_DEDUP is off) — ci#735
      };

      return reply.send({
        object: 'list',
        scope,
        endpointFilter: endpointFilter ?? null,
        counts,
        ...(facets ? { facets } : {}),
        pagination: {
          limit: page.limit,
          offset: page.offset,
          total: page.total,
          returned: data.length,
          hasMore: page.hasMore,
          nextOffset: page.nextOffset,
        },
        data,
      });
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const response = buildModelsRouteErrorResponse(error, 'Failed to list models');
      // The internal message is logged only; the client gets a fixed body.
      requestLog.error(
        { error: errorMessage, statusCode: response.statusCode, requestId: request.id },
        'Failed to fetch models'
      );

      if (response.retryAfterSeconds !== undefined) {
        reply.header('Retry-After', String(response.retryAfterSeconds));
      }
      return reply.status(response.statusCode).send(response.body);
    }
  };

  // Register /v1/models (OpenAI-compatible endpoint)
  server.get(
    '/v1/models',
    {
      schema: {
        tags: ['Models'],
        security: [],
        description:
          'List available models (OpenAI-compatible endpoint).\n\n' +
          'PAGINATED BY DEFAULT: returns a bounded page (default 100 rows, `?limit=` up to 1000, `?offset=` to page). The `pagination` field carries `total`/`hasMore`/`nextOffset` — follow `nextOffset` until `hasMore` is false to enumerate everything. Use `?all=true` to stream the entire inventory as one JSON array (memory-bounded, but large). This replaced the old buffer-everything behavior that serialized ~64k rows into a single ~53MB string and OOM-crashed the container (2026-06-10).\n\n' +
          'NOTE: by default `scope=runnable` — only models whose execution provider has a registered adapter at runtime are returned. The `counts` field exposes catalog/runnable/scoped/matched/returned so callers can confirm the runnable-vs-catalog gap without a second request. Use `?scope=all` to include catalog rows whose adapters are not currently registered (e.g. providers with missing keys or proprietary-schema providers in inventory-only mode).\n\n' +
          'FIRST-PARTY ALIASES: the ailin-* virtual model aliases (ailin-auto, ailin-best, ailin-fast, ailin-economy, ailin-consensus, ailin-voice, ailin-stt, ailin-realtime) are always listed FIRST in `data` (discoverySource="ailin-virtual"). They are additive: counted separately in `counts.aliases`, never in catalog/runnable/scoped/matched, and exempt from limit/offset — pagination windows over the DB-derived result set are unchanged.\n\n' +
          'STRATEGY:TIER COMPOSITES: real, executionReady `<strategy>:<tier>` targets (e.g. `consensus:large`) per pricing-tiers.ts — resolved by normalizeChatRequest identically to the ailin-* aliases above, reasoning_effort included — are listed right after the aliases (also discoverySource="ailin-virtual", provider="ailin-virtual"). Same additive treatment: counted separately in `counts.strategyComposites`, never in catalog/runnable/scoped/matched, and exempt from limit/offset.',
        querystring: MODELS_LIST_QUERYSTRING_SCHEMA,
        response: {
          200: MODELS_LIST_RESPONSE_200_SCHEMA,
        },
      },
      // CAT-001/A2: 403 (catalog_bulk_forbidden) when the dedicated chat
      // service identity asks for ?all=true / ?scope=all. Every other
      // identity — including anonymous — passes through untouched.
      preHandler: rejectCatalogBulkForChatServicePreHandler,
      // Authentication handled by global middleware
    },
    listModelsHandler
  );

  // Register /v1/models/list (explicit endpoint)
  server.get(
    '/v1/models/list',
    {
      schema: {
        tags: ['Models'],
        security: [],
        description:
          'List available models from all providers.\n\n' +
          'PAGINATED BY DEFAULT: returns a bounded page (default 100 rows, `?limit=` up to 1000, `?offset=` to page). Follow `pagination.nextOffset` until `pagination.hasMore` is false to enumerate everything, or use `?all=true` to stream the full inventory as one JSON array (memory-bounded). This replaced the old buffer-everything behavior that OOM-crashed the container (2026-06-10).\n\n' +
          'NOTE: by default `scope=runnable` — only models whose execution provider has a registered adapter at runtime are returned. The `counts` field exposes catalog/runnable/scoped/matched/returned. Use `?scope=all` to include catalog rows whose adapters are not currently registered (e.g. providers with missing keys or proprietary-schema providers in inventory-only mode).\n\n' +
          'FIRST-PARTY ALIASES: the ailin-* virtual model aliases (ailin-auto, ailin-best, ailin-fast, ailin-economy, ailin-consensus, ailin-voice, ailin-stt, ailin-realtime) are always listed FIRST in `data` (discoverySource="ailin-virtual"). They are additive: counted separately in `counts.aliases`, never in catalog/runnable/scoped/matched, and exempt from limit/offset — pagination windows over the DB-derived result set are unchanged.\n\n' +
          'STRATEGY:TIER COMPOSITES: real, executionReady `<strategy>:<tier>` targets (e.g. `consensus:large`) per pricing-tiers.ts — resolved by normalizeChatRequest identically to the ailin-* aliases above, reasoning_effort included — are listed right after the aliases (also discoverySource="ailin-virtual", provider="ailin-virtual"). Same additive treatment: counted separately in `counts.strategyComposites`, never in catalog/runnable/scoped/matched, and exempt from limit/offset.',
        querystring: MODELS_LIST_QUERYSTRING_SCHEMA,
        response: {
          200: MODELS_LIST_RESPONSE_200_SCHEMA,
        },
      },
      // Same A2 guard as /v1/models above (both share listModelsHandler).
      preHandler: rejectCatalogBulkForChatServicePreHandler,
      // Authentication handled by global middleware
    },
    listModelsHandler
  );

  /**
   * GET /v1/models/:id
   * Get specific model details
   */
  server.get<{ Params: { id: string } }>(
    '/v1/models/:id',
    {
      schema: {
        tags: ['Models'],
        security: [],
        description: 'Get specific model details',
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', description: 'Model ID' },
          },
        },
        response: {
          200: {
            description: 'Model details',
            type: 'object',
            additionalProperties: true,
          },
          404: {
            description: 'Model not found',
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
                required: ['code', 'message'],
                additionalProperties: false,
              },
            },
            required: ['error'],
            additionalProperties: false,
          },
        },
      },
      // Authentication handled by global middleware
    },
    async (request, reply) => {
      const { id: rawId } = request.params;
      const normalizedId = normalizeModelIdParam(rawId);
      const requestLog = logger.child({
        endpoint: '/v1/models/:id',
        modelId: normalizedId,
        rawModelId: rawId,
      });

      try {
        requestLog.debug('Fetching model details');

        // First-party ailin-* aliases (ailin-auto, …) have no DB catalog row —
        // they resolve server-side at request time (normalizeChatRequest) —
        // so serve the same DTO the list endpoints emit for them.
        const aliasProfile = getAilinVirtualModelProfiles().find(
          (profile) => profile.id === normalizedId.trim().toLowerCase()
        );
        if (aliasProfile) {
          requestLog.info({ aliasId: aliasProfile.id }, 'Ailin virtual model alias fetched');
          return reply.send(buildModelDto(buildAilinAliasEntry(aliasProfile)));
        }

        // Same treatment for `<strategy>:<tier>` composites (e.g.
        // `consensus:large`) — no DB catalog row, resolved server-side at
        // request time, so a client that selected one from the list endpoint
        // (see the parallel synthesis path above) can still fetch its details.
        const lookupId = normalizedId.trim().toLowerCase();
        const strategyTierEntry = buildStrategyTierCompositeEntries().find(
          (entry) => entry.model.id === lookupId
        );
        if (strategyTierEntry) {
          requestLog.info({ compositeId: lookupId }, 'Strategy:tier composite model fetched');
          const dto = buildModelDto(strategyTierEntry);
          // CAT-001/A4 (ADDITIVE — backward compat is pinned by test): the
          // resolve endpoint is the versioned target descriptor for composite
          // ids. Existing fields are untouched; the descriptor contract rides
          // ALONGSIDE them (catalogVersion + the same fields the strategy
          // catalog emits), so pre-contract clients keep reading the row they
          // always read and contract-aware clients (chat) get the versioned
          // fields. A1's contract tests consume THIS shape.
          const descriptor = buildStrategyDescriptorById(lookupId);
          return reply.send({
            ...dto,
            ...(descriptor ?? {}),
          });
        }

        let result = await getModelById(normalizedId);
        if (!result && normalizedId !== rawId) {
          result = await getModelById(rawId);
        }

        if (!result) {
          requestLog.warn('Model not found');
          return reply.status(404).send({
            error: {
              code: 'model_not_found',
              message: `Model with ID '${normalizedId}' not found`,
            },
          });
        }

        requestLog.info({ modelName: result.name }, 'Model fetched successfully');

        const runtimeSignals = await getRuntimeSignals();
        const sanitized = sanitizeModelForChatEligibility(
          result,
          modelRuntimeSignal(result, runtimeSignals)
        );
        const metadata = getModelMetadata(sanitized);
        const operability = _providerRegistry.getModelOperability(sanitized);
        const modalities = extractModelModalities(metadata);
        const modalityList = Array.from(new Set([...modalities.input, ...modalities.output]));
        const endpointCompatibility = inferEndpointCompatibility(sanitized.capabilities, metadata);
        const endpoints = inferSupportedEndpoints(sanitized.capabilities, metadata);

        return reply.send({
          ...sanitized,
          runnable: operability.runnable,
          originProvider: operability.originProvider,
          executionProvider: operability.executionProvider,
          resolvedProvider: operability.resolvedProvider,
          fallbackChain: operability.fallbackChain,
          operability: operability.runnable ? 'operational' : 'non_operational',
          nonOperationalReasons: operability.nonOperationalReasons,
          warnings: operability.warnings,
          modalities: modalityList,
          endpoints,
          endpointCompatibility,
          pricing: {
            inputCostPer1M: sanitized.inputCostPer1k * 1000,
            outputCostPer1M: sanitized.outputCostPer1k * 1000,
            currency: 'USD',
          },
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const response = buildModelsRouteErrorResponse(error, 'Failed to fetch model');
        // The internal message is logged only; the client gets a fixed body.
        requestLog.error(
          { error: errorMessage, statusCode: response.statusCode, requestId: request.id },
          'Failed to fetch model'
        );

        if (response.retryAfterSeconds !== undefined) {
          reply.header('Retry-After', String(response.retryAfterSeconds));
        }
        return reply.status(response.statusCode).send(response.body);
      }
    }
  );
}
