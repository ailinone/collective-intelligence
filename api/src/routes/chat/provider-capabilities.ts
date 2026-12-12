// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { Model, Provider } from '@/types';
import type { ProviderStatus } from '@/services/provider-availability-service';
import { logger } from '@/utils/logger';
import { ensureStringArray, getErrorMessage } from '@/utils/type-guards';

export interface ProviderModelInfo {
  id: string;
  name: string;
  capabilities: string[];
  contextWindow: number;
  inputCostPer1k: number;
  outputCostPer1k: number;
}

export interface ProviderAvailabilityInfo {
  status: string;
  reason?: string;
  missingEnv?: string[];
  lastUpdated?: string;
}

export interface ProviderCapabilitiesInfo {
  name: string;
  displayName?: string;
  status: string;
  modelCount: number;
  availability: ProviderAvailabilityInfo;
  models: ProviderModelInfo[];
}

export interface ProviderCapabilitiesPayload {
  providers: ProviderCapabilitiesInfo[];
  summary: {
    totalProviders: number;
    totalModels: number;
    capabilityCounts: Record<string, number>;
    availability: Record<string, ProviderAvailabilityInfo>;
  };
}

export interface ModelSource {
  getName(): string;
  getModels(): Promise<Model[]>;
}

export interface CapabilitiesRegistry {
  getAllProviders(): Promise<Provider[]>;
  get(name: string): ModelSource | undefined;
}

export interface FallbackModelsOptions {
  ttlMs?: number;
  maxStaleMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export interface CapabilityRoutesOptions {
  fallbackModels?: FallbackModelsOptions;
}

export type FallbackModelsResolver = (adapter: ModelSource) => Promise<Model[]>;

const FALLBACK_TTL_MS = 5 * 60 * 1000;
const FALLBACK_MAX_STALE_MS = 30 * 60 * 1000;
const FALLBACK_TIMEOUT_MS = 5_000;

const log = logger.child({ component: 'provider-capabilities' });

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Memoized adapter.getModels() for providers whose registry snapshot carries no
 * models (cartesia, palabraai, elevenlabs, deepgram and self-hosted return
 * `models: []` from getProvider() but list real models through getModels(),
 * which is live HTTP for some of them). Mirrors the registry snapshot policy:
 * fresh within the TTL, stale-while-revalidate up to max-stale, bounded waits.
 */
export function createFallbackModelsResolver(
  options: FallbackModelsOptions = {}
): FallbackModelsResolver {
  const ttlMs = options.ttlMs ?? FALLBACK_TTL_MS;
  const maxStaleMs = options.maxStaleMs ?? FALLBACK_MAX_STALE_MS;
  const timeoutMs = options.timeoutMs ?? FALLBACK_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { models: Model[]; loadedAt: number }>();
  const inflight = new Map<string, Promise<Model[]>>();

  const refresh = (adapter: ModelSource): Promise<Model[]> => {
    const name = adapter.getName();
    let pending = inflight.get(name);
    if (!pending) {
      pending = adapter
        .getModels()
        .then((models) => {
          cache.set(name, { models, loadedAt: now() });
          return models;
        })
        .finally(() => inflight.delete(name));
      inflight.set(name, pending);
    }
    return pending;
  };

  return async (adapter) => {
    const cached = cache.get(adapter.getName());
    const age = cached ? now() - cached.loadedAt : Number.POSITIVE_INFINITY;

    if (cached && age <= ttlMs) return cached.models;

    if (cached && age <= maxStaleMs) {
      refresh(adapter).catch((error: unknown) => {
        log.warn(
          { provider: adapter.getName(), error: getErrorMessage(error) },
          'Fallback model listing refresh failed'
        );
      });
      return cached.models;
    }

    return withTimeout(
      refresh(adapter),
      timeoutMs,
      `model listing timed out after ${timeoutMs}ms`
    );
  };
}

function toAvailabilityInfo(status: ProviderStatus): ProviderAvailabilityInfo {
  return {
    status: status.status,
    reason: status.reason,
    missingEnv: status.missingEnv,
    lastUpdated: status.lastUpdated.toISOString(),
  };
}

function toModelInfo(model: Model): ProviderModelInfo {
  return {
    id: model.id,
    name: model.name,
    capabilities: ensureStringArray(model.capabilities),
    contextWindow: model.contextWindow,
    inputCostPer1k: model.inputCostPer1k,
    outputCostPer1k: model.outputCostPer1k,
  };
}

export async function readProviderCapabilities(input: {
  registry: CapabilitiesRegistry;
  availabilitySnapshot: Record<string, ProviderStatus>;
  resolveFallbackModels: FallbackModelsResolver;
  log: { warn: (fields: Record<string, unknown>, message: string) => void };
}): Promise<ProviderCapabilitiesPayload> {
  const { registry, availabilitySnapshot, resolveFallbackModels } = input;

  const modelsFor = async (provider: Provider): Promise<Model[]> => {
    if (provider.models.length > 0) return provider.models;
    const adapter = registry.get(provider.name);
    return adapter ? resolveFallbackModels(adapter) : provider.models;
  };

  const snapshot = await registry.getAllProviders();
  const resolved = await Promise.all(
    snapshot.map(async (provider) => {
      try {
        return { provider, models: await modelsFor(provider) };
      } catch (error: unknown) {
        input.log.warn(
          { provider: provider.name, error: getErrorMessage(error) },
          'Failed to get provider info'
        );
        return null;
      }
    })
  );

  const providers: ProviderCapabilitiesInfo[] = [];
  const capabilityCounts: Record<string, number> = {};
  let totalModels = 0;

  for (const entry of resolved) {
    if (!entry) continue;
    const { provider, models } = entry;

    totalModels += models.length;
    for (const model of models) {
      for (const capability of model.capabilities || []) {
        capabilityCounts[capability] = (capabilityCounts[capability] || 0) + 1;
      }
    }

    const availability = availabilitySnapshot[provider.name];
    providers.push({
      name: provider.name,
      displayName: provider.displayName,
      status: provider.status,
      modelCount: models.length,
      availability: availability ? toAvailabilityInfo(availability) : { status: 'available' },
      models: models.map(toModelInfo),
    });
  }

  return {
    providers,
    summary: {
      totalProviders: providers.length,
      totalModels,
      capabilityCounts,
      availability: Object.fromEntries(
        Object.entries(availabilitySnapshot).map(([name, status]) => [
          name,
          toAvailabilityInfo(status),
        ])
      ),
    },
  };
}
