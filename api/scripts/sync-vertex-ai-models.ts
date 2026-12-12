// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Sync Vertex AI models into the model catalog DB.
 *
 * 2026-10-20 rewrite — this script used to carry a hand-copied static model
 * list ("copiada do model-discovery-service.ts") frozen in the 2025-09
 * Gemini 2.5/veo-3/imagen-4 era. Running it re-seeded retired models (e.g.
 * gemini-2.5-flash-lite, gemini-2.0-flash-001) as ACTIVE catalog rows that
 * 404 at call time — exactly the stale-seed footgun the 2026-10-19 audit
 * flagged. The static list is gone: the VertexAIModelFetcher (live AI Studio
 * + Model Garden discovery, repo-sourced tier-table pricing from
 * api/config/c3/operator-approval, capability inference fallback) is now the
 * single source of truth, so this script can never resurrect a model the
 * upstream API no longer serves.
 *
 * Usage: npx tsx scripts/sync-vertex-ai-models.ts
 * Credentials: VERTEX_AI_API_KEY (or GOOGLE_API_KEY), optionally
 * VERTEX_AI_PROJECT_ID / VERTEX_AI_LOCATION — same env the fetcher reads.
 */

import { syncModelCatalog, type CatalogModelEntry } from '../src/services/model-catalog-service';
import { VertexAIModelFetcher } from '../src/services/model-fetchers/vertex-ai-model-fetcher';
import type { ProviderModel } from '../src/services/model-fetchers/provider-model-fetcher';

function toCatalogEntry(model: ProviderModel): CatalogModelEntry {
  return {
    name: model.name,
    displayName: model.displayName ?? model.name,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    // Fetcher prices are per-1M (repo operator-approval tier tables); the
    // catalog schema stores per-1K — same conversion the old static list
    // applied by hand (0.10/1M was written as 0.00010/1K).
    inputCostPer1K: model.pricing.inputCostPer1M / 1000,
    outputCostPer1K: model.pricing.outputCostPer1M / 1000,
    capabilities: model.capabilities,
    performance: model.performance,
    metadata: model.metadata ? { ...model.metadata } : undefined,
  };
}

async function syncVertexAIModels(): Promise<void> {
  try {
    const fetcher = new VertexAIModelFetcher();
    console.log('🔄 Descobrindo modelos via VertexAIModelFetcher (AI Studio + Model Garden)...');

    const discovered = await fetcher.getModels();

    // A live discovery returning zero models is never a valid catalog state —
    // fail loudly instead of seeding an empty provider row that would mask a
    // credentials/endpoint problem as "provider has no models".
    if (discovered.length === 0) {
      throw new Error(
        'VertexAIModelFetcher returned 0 models — check VERTEX_AI_API_KEY/GOOGLE_API_KEY ' +
          'and VERTEX_AI_PROJECT_ID/VERTEX_AI_LOCATION before syncing. Refusing to seed an empty catalog.'
      );
    }

    const models = discovered.map(toCatalogEntry);

    const catalogData = [
      {
        name: 'vertex-ai',
        displayName: 'Vertex AI (Google Cloud)',
        status: 'active' as const,
        metadata: {
          modelGarden: true,
          projectId: process.env.VERTEX_AI_PROJECT_ID ?? 'your-gcp-project',
          location: process.env.VERTEX_AI_LOCATION ?? 'us-central1',
          source: 'live-discovery-vertex-ai-model-fetcher',
          syncedAt: new Date().toISOString(),
        },
        models,
      },
    ];

    console.log('🔄 Sincronizando com banco de dados...');

    await syncModelCatalog(catalogData);

    console.log('✅ Modelos Vertex AI sincronizados com sucesso!');
    console.log(`   • Provider: vertex-ai`);
    console.log(`   • Modelos: ${models.length} (live discovery — nenhum id estático)`);
    console.log(`   • Status: active`);

    console.log('\n📋 Modelos sincronizados:');
    models.forEach((model) => {
      console.log(`   • ${model.name}: ${model.displayName}`);
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('❌ Falha na sincronização:', message);
    process.exit(1);
  }
}

syncVertexAIModels().catch(console.error);
