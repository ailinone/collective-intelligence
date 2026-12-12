// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Verify the provider catalog, and optionally a dump of discovered model rows.
 *
 *   npx tsx scripts/verify-provider-catalog.ts
 *   npx tsx scripts/verify-provider-catalog.ts --models models-dump.json --retired retired.json
 *
 * `--models`: JSON array of rows `{ id, providerId, inputCostPer1M, outputCostPer1M, free,
 *             capabilities, status, sunsetDate, deprecationDate }` (the `models` table,
 *             for example).
 * `--retired`: JSON object `{ "<providerId or *>": ["model-id", ...] }`, the ids the vendor
 *             has retired. The verifier knows none by itself: this list comes from the
 *             vendors' current deprecation pages and is the owner's to keep.
 *
 * Reads files, builds adapter instances with a placeholder credential and prints a
 * report. No network call is made and nothing is written. Exit code 1 when there is an
 * error-level finding. Run it with the API's environment (the adapters read the
 * configuration when they are imported: DATABASE_URL, JWT_SECRET and the rest).
 *
 * Limit of the adapter check: a hub-based adapter implements every method over
 * configurable paths, so it never reports `capability_without_adapter`; the check
 * catches dedicated adapters that declare more than they implement.
 */
import { readFileSync } from 'node:fs';
import { ProviderAdapter } from '../src/providers/base/provider-adapter';
import { PROVIDER_CATALOG } from '../src/providers/catalog/providers.catalog';
import { registerDefaultAdapterFactories } from '../src/providers/catalog/default-adapter-factories';
import { resolveAdapterFactory } from '../src/providers/catalog/adapter-factory-registry';
import { OpenAICompatibleHubAdapter } from '../src/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import {
  CAPABILITY_REQUIRED_METHOD,
  SUPPORTS_REQUIRED_METHOD,
  formatCatalogFindings,
  verifyModelRows,
  verifyProviderCatalog,
  type CatalogModelRow,
} from '../src/providers/catalog/catalog-verifier';

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

const TRACKED_METHODS = new Set([
  ...Object.values(SUPPORTS_REQUIRED_METHOD),
  ...Object.values(CAPABILITY_REQUIRED_METHOD),
]);

/** The methods an adapter instance overrides, among the ones the verifier compares. */
function implementedMethods(adapter: ProviderAdapter): ReadonlySet<string> {
  const base = ProviderAdapter.prototype as unknown as Record<string, unknown>;
  const instance = adapter as unknown as Record<string, unknown>;
  const out = new Set<string>();
  for (const method of TRACKED_METHODS) {
    if (typeof instance[method] === 'function' && instance[method] !== base[method]) out.add(method);
  }
  return out;
}

registerDefaultAdapterFactories();

const methodsByProvider = new Map<string, ReadonlySet<string> | null>();
for (const entry of PROVIDER_CATALOG) {
  try {
    const factory = resolveAdapterFactory(entry.adapterClass);
    const context = {
      entry,
      apiKey: 'placeholder-for-verification',
      baseUrl: entry.baseUrl,
      extraHeaders: entry.extraHeaders,
    };
    const adapter = factory
      ? factory(context)
      : new OpenAICompatibleHubAdapter({
          name: entry.providerId,
          providerName: entry.providerId,
          apiKey: context.apiKey,
          baseUrl: context.baseUrl,
          enabled: true,
        } as never);
    methodsByProvider.set(entry.providerId, implementedMethods(adapter));
  } catch {
    // An adapter that cannot be built without its real credentials is not judged.
    methodsByProvider.set(entry.providerId, null);
  }
}

const retiredPath = argValue('--retired');
const options = {
  now: new Date(),
  adapterMethods: (id: string) => methodsByProvider.get(id) ?? null,
  ...(retiredPath ? { retiredModelIds: readJson<Record<string, string[]>>(retiredPath) } : {}),
};

const findings = verifyProviderCatalog(PROVIDER_CATALOG, options);
const modelsPath = argValue('--models');
if (modelsPath) {
  findings.push(...verifyModelRows(readJson<CatalogModelRow[]>(modelsPath), options));
}

console.log(formatCatalogFindings(findings));
const errors = findings.filter((f) => f.severity === 'error').length;
console.log(`\n${findings.length} finding(s), ${errors} error(s).`);
process.exit(errors > 0 ? 1 : 0);
