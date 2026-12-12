// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { Model, Provider } from '@/types';

export interface ProviderAvailabilityEntry {
  status: string;
  lastUpdated?: Date;
  reason?: string;
}

export interface DiscoveredProviderRecord {
  id: string;
  name: string;
  displayName: string | null;
  metadata: unknown;
}

export interface ProvidersListEntry {
  id: string;
  name: string;
  displayName: string;
  status: 'active' | 'inactive';
  health:
    | {
        status: 'healthy' | 'unhealthy';
        lastChecked?: string;
        reason?: string;
      }
    | undefined;
  capabilities: string[];
  modelsCount: number;
  configured: boolean;
  discovered: boolean;
  source?: string;
  executionProvider?: string;
  routedVia?: string;
}

export function buildProvidersList(params: {
  providers: Provider[];
  allModels: Model[];
  availability: Record<string, ProviderAvailabilityEntry | undefined>;
  dbProviders: DiscoveredProviderRecord[];
}): ProvidersListEntry[] {
  const { providers, allModels, availability, dbProviders } = params;

  // Group models by provider in one pass: the catalog reaches ~102k models in
  // production, and per-provider filtering cost ~19M array iterations per
  // request (0.7-2s server-side, see build-providers-list.test.ts regression).
  const modelsByProvider = new Map<string, Model[]>();
  for (const model of allModels) {
    const bucket = modelsByProvider.get(model.providerId);
    if (bucket) {
      bucket.push(model);
    } else {
      modelsByProvider.set(model.providerId, [model]);
    }
  }
  const modelsFor = (providerId: string): Model[] => modelsByProvider.get(providerId) ?? [];

  const configuredProvidersList = providers.map((provider) => {
    const providerAvailability = availability[provider.id];
    const models = modelsFor(provider.id);
    const uniqueCapabilities = Array.from(
      new Set(models.flatMap((model) => model.capabilities || []))
    );

    return {
      id: provider.id,
      name: provider.name,
      displayName: provider.displayName || provider.name,
      status: providerAvailability?.status === 'available' ? 'active' : 'inactive',
      health: providerAvailability
        ? {
            status: providerAvailability.status === 'available' ? 'healthy' : 'unhealthy',
            lastChecked: providerAvailability.lastUpdated?.toISOString(),
            reason: providerAvailability.reason,
          }
        : undefined,
      capabilities: uniqueCapabilities,
      modelsCount: models.length,
      configured: providerAvailability?.status === 'available',
      discovered: false,
    } satisfies ProvidersListEntry;
  });

  const configuredIds = new Set(configuredProvidersList.map((provider) => provider.id));
  const discoveredProvidersList = dbProviders
    .filter((provider) => !configuredIds.has(provider.id))
    .map((provider) => {
      const models = modelsFor(provider.id);
      const capabilities = Array.from(
        new Set(models.flatMap((model) => model.capabilities || []))
      );
      const metadata =
        provider.metadata &&
        typeof provider.metadata === 'object' &&
        !Array.isArray(provider.metadata)
          ? (provider.metadata as Record<string, unknown>)
          : {};

      const source =
        typeof metadata.discoveredBy === 'string'
          ? (metadata.discoveredBy as string)
          : undefined;
      const executionProvider =
        typeof metadata.executionProvider === 'string'
          ? (metadata.executionProvider as string)
          : undefined;
      const routedVia =
        typeof metadata.routedVia === 'string' ? (metadata.routedVia as string) : undefined;

      return {
        id: provider.id,
        name: provider.name,
        displayName: provider.displayName || provider.name,
        status: models.length > 0 ? 'active' : 'inactive',
        health: undefined,
        capabilities,
        modelsCount: models.length,
        configured: false,
        discovered: true,
        source,
        executionProvider,
        routedVia,
      } satisfies ProvidersListEntry;
    });

  return [...configuredProvidersList, ...discoveredProvidersList];
}
