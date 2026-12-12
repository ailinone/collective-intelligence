// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Catalog `streamUsage` (2026-11, audit P0 billing): the schema field and
 * Rule 7, the docs-verified seed rows, and the plumbing from a catalog row to
 * the hub adapter's metadata on BOTH construction paths (dedicated factory
 * via buildHubConfig, generic hub via CatalogProviderPlugin). Without the
 * plumbing the field is documentation only and chatCompletionStream never
 * sends `stream_options.include_usage`.
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { resolveAdapterFactory } from '../adapter-factory-registry';
import { createCatalogProviderPlugin } from '../catalog-provider-plugin';
import { registerDefaultAdapterFactories } from '../default-adapter-factories';
import { ProviderCatalogEntrySchema } from '../provider-catalog.schema';
import type { ProviderCatalogEntry, ProviderStreamUsageMode } from '../provider-catalog.types';
import { PROVIDER_CATALOG } from '../providers.catalog';

/**
 * Classes whose chat streaming goes through the OpenAI-compatible hub.
 * Matches `isOpenAICompatibleEntry()` in provider-catalog.types.ts — `gateway`
 * belongs here too (e.g. vercel-ai-gateway, heliconeai): confirmed 2026-11-06
 * while picking batch 5 candidates, this set had drifted narrower than that
 * function's real definition since batch 1.
 */
const HUB_CLASSES = new Set([
  'oai-compat-pure',
  'oai-compat-quirks',
  'self-hosted-oai-compat',
  'gateway',
]);

/** Rows reviewed against provider docs on 2026-11-06. */
const SEEDED: Array<[string, ProviderStreamUsageMode]> = [
  ['groq', 'include_usage'],
  ['togetherai', 'include_usage'],
  ['deepinfra', 'include_usage'],
  ['vllm', 'include_usage'],
  ['lm-studio', 'include_usage'],
  ['ollama', 'include_usage'],
  ['fireworks-ai', 'native'],
  ['cerebras', 'native'],
  ['sambanova', 'native'],
  ['novita', 'include_usage'],
  ['huggingface', 'include_usage'],
  ['gemini-openai', 'include_usage'],
  ['xinference', 'include_usage'],
  ['local-llama', 'include_usage'],
  ['ollama-cloud', 'include_usage'],
  ['friendli', 'include_usage'],
  ['baseten', 'include_usage'],
  ['featherless-ai', 'native'],
  ['moonshot', 'include_usage'],
  ['moonshot-cn', 'include_usage'],
  ['minimax', 'include_usage'],
  ['minimax-cn', 'include_usage'],
  ['alibaba', 'include_usage'],
  ['alibaba-cn', 'include_usage'],
  ['zai', 'native'],
  ['volcano', 'include_usage'],
  ['hyperbolic', 'include_usage'],
  ['nscale', 'include_usage'],
  ['nebius', 'include_usage'],
  ['scaleway', 'include_usage'],
  ['chutes', 'native'],
  ['routeway', 'include_usage'],
  ['cometapi', 'include_usage'],
  ['aiml', 'include_usage'],
  ['azure-openai', 'include_usage'],
  ['databricks', 'unsupported'],
  ['inception', 'include_usage'],
  ['qianfan', 'include_usage'],
  ['poe', 'include_usage'],
  ['aihubmix', 'include_usage'],
  ['sakana-ai', 'include_usage'],
  ['venice', 'include_usage'],
  ['rekaai', 'native'],
  ['wandb', 'native'],
  ['stepfun', 'native'],
  ['stepfun-cn', 'native'],
  ['gmi', 'native'],
  ['orqai', 'include_usage'],
  ['heliconeai', 'include_usage'],
  ['digitalocean', 'include_usage'],
  ['requesty', 'include_usage'],
  ['nanogpt', 'include_usage'],
  ['inworld', 'native'],
  ['atlascloud', 'native'],
  ['relace', 'native'],
  // Rows reviewed against provider docs on 2026-11-08 (gap-fill past PR
  // #1088's batches 1-5).
  ['perplexity', 'include_usage'],
  ['writer', 'include_usage'],
  ['empiriolabs', 'include_usage'],
  ['trustedrouter', 'include_usage'],
  ['zenmux', 'include_usage'],
  ['sarvam', 'include_usage'],
  ['io-intelligence', 'include_usage'],
  ['merge', 'native'],
  ['wafer', 'native'],
  ['kilo-gateway', 'native'],
  ['apertis', 'unsupported'],
  ['fastrouter', 'unsupported'],
  ['edenai', 'unsupported'],
  ['llama', 'unsupported'],
  ['longcat', 'unsupported'],
  ['near-ai', 'unsupported'],
  ['vultr', 'unsupported'],
  ['tinfoil', 'unsupported'],
];

function validEntry(overrides: Partial<ProviderCatalogEntry> = {}): ProviderCatalogEntry {
  return {
    providerId: 'test-provider',
    displayName: 'Test Provider',
    providerFamily: 'test',
    integrationClass: 'oai-compat-pure',
    integrationMode: 'discovery+execution',
    baseUrl: 'https://api.test-provider.example/v1',
    apiKeyEnvVar: 'TEST_PROVIDER_API_KEY',
    supports: { chat: true, streaming: true },
    pricingMode: 'none',
    enabledByDefault: true,
    ...overrides,
  };
}

function entryFor(providerId: string): ProviderCatalogEntry {
  const entry = PROVIDER_CATALOG.find((candidate) => candidate.providerId === providerId);
  if (!entry) throw new Error(`fixture error: ${providerId} not in PROVIDER_CATALOG`);
  return entry;
}

function metadataOf(adapter: unknown): { streamUsage?: string } | undefined {
  return (adapter as { metadata?: { streamUsage?: string } }).metadata;
}

describe('ProviderCatalogEntrySchema: streamUsage', () => {
  it.each(['include_usage', 'native', 'unsupported'] as const)('accepts %s', (mode) => {
    expect(ProviderCatalogEntrySchema.safeParse(validEntry({ streamUsage: mode })).success).toBe(
      true
    );
  });

  it('rejects values outside the closed union', () => {
    const result = ProviderCatalogEntrySchema.safeParse(
      validEntry({ streamUsage: 'always' as unknown as ProviderStreamUsageMode })
    );
    expect(result.success).toBe(false);
  });

  it('Rule 7: rejects streamUsage on a row that does not stream chat', () => {
    const noStreaming = ProviderCatalogEntrySchema.safeParse(
      validEntry({ streamUsage: 'native', supports: { chat: true } })
    );
    expect(noStreaming.success).toBe(false);
    if (!noStreaming.success) {
      expect(noStreaming.error.issues.some((issue) => issue.path.join('.') === 'streamUsage')).toBe(
        true
      );
    }

    const noChat = ProviderCatalogEntrySchema.safeParse(
      validEntry({ streamUsage: 'include_usage', supports: { embeddings: true, streaming: true } })
    );
    expect(noChat.success).toBe(false);
  });
});

describe('PROVIDER_CATALOG: streamUsage rows', () => {
  it('every row with streamUsage streams chat through an OpenAI-compatible class', () => {
    const rows = PROVIDER_CATALOG.filter((entry) => entry.streamUsage !== undefined);
    expect(rows.length).toBeGreaterThanOrEqual(SEEDED.length);
    for (const row of rows) {
      expect(row.supports?.chat, row.providerId).toBe(true);
      expect(row.supports?.streaming, row.providerId).toBe(true);
      expect(
        HUB_CLASSES.has(row.integrationClass),
        `${row.providerId}: ${row.integrationClass}`
      ).toBe(true);
    }
  });

  it.each(SEEDED)('%s is docs-verified as %s', (providerId, mode) => {
    expect(entryFor(providerId).streamUsage).toBe(mode);
  });
});

describe('streamUsage reaches the hub adapter metadata', () => {
  registerDefaultAdapterFactories();

  const dedicated = SEEDED.filter(
    ([providerId]) => entryFor(providerId).adapterClass !== undefined
  );
  const generic = SEEDED.filter(([providerId]) => entryFor(providerId).adapterClass === undefined);

  it('the seed set covers both construction paths', () => {
    expect(dedicated.length).toBeGreaterThan(0);
    expect(generic.length).toBeGreaterThan(0);
  });

  it.each(dedicated)(
    '%s: the dedicated factory (buildHubConfig) builds a hub adapter carrying streamUsage=%s',
    (providerId, mode) => {
      const entry = entryFor(providerId);
      const factory = resolveAdapterFactory(entry.adapterClass);
      expect(factory).toBeDefined();
      const adapter = factory!({ entry, apiKey: 'test-key', baseUrl: entry.baseUrl });
      expect(adapter).toBeInstanceOf(OpenAICompatibleHubAdapter);
      expect(metadataOf(adapter)?.streamUsage).toBe(mode);
    }
  );

  it.each(generic)(
    '%s: the generic CatalogProviderPlugin builds a hub adapter carrying streamUsage=%s',
    async (providerId, mode) => {
      const entry = entryFor(providerId);
      const plugin = createCatalogProviderPlugin(entry);
      await plugin.initialize({ apiKey: 'test-key', baseURL: entry.baseUrl });
      const adapter = plugin.getAdapter();
      expect(adapter).toBeInstanceOf(OpenAICompatibleHubAdapter);
      expect(metadataOf(adapter)?.streamUsage).toBe(mode);
    }
  );
});
