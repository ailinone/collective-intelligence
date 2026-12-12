// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Provider adapter that calls the provider with the organization's own credential (R4-08).
 *
 * The shared adapter instances hold the platform key and build their SDK clients from it, so a
 * BYOK call needs its own instance: the same adapter class, built from the same configuration with
 * the tenant's key in place of the platform key (and without the platform's key pool and OpenAI
 * organization header). Instances are cached per organization, provider and credential version,
 * so a rotation is picked up as soon as the credential resolution changes.
 */

import type { ProviderAdapter, ProviderConfig } from '@/providers/base/provider-adapter';
import { byokCredentialService, type ByokCredentialService } from './byok-credential-service';

const MAX_TENANT_ADAPTERS = 256;

type AdapterClass = new (config: ProviderConfig) => ProviderAdapter;

const tenantAdapters = new Map<string, ProviderAdapter>();

function cloneWithCredential(adapter: ProviderAdapter, secret: string): ProviderAdapter {
  const base = (adapter as unknown as { config: ProviderConfig }).config;
  const Ctor = adapter.constructor as AdapterClass;
  return new Ctor({ ...base, apiKey: secret, apiKeyPool: undefined, organization: undefined });
}

/**
 * The adapter a call for `organizationId` must use: the shared one when the organization has no
 * credential for this provider (or BYOK is off), a tenant instance when it has one, and null when
 * it has one that cannot be opened (the caller then treats the model as unavailable).
 */
export async function resolveTenantAdapter(
  adapter: ProviderAdapter,
  organizationId: string | undefined,
  service: ByokCredentialService = byokCredentialService
): Promise<ProviderAdapter | null> {
  const provider = adapter.getName();
  const resolution = await service.resolve(organizationId, provider);
  if (resolution.kind !== 'tenant') {
    // A revoked or unreadable credential must not stay reachable through a cached instance.
    const prefix = `${organizationId}:${provider}:`;
    for (const key of tenantAdapters.keys()) if (key.startsWith(prefix)) tenantAdapters.delete(key);
    return resolution.kind === 'platform' ? adapter : null;
  }
  const key = `${organizationId}:${provider}:${resolution.credentialId}:${resolution.version}`;
  let tenant = tenantAdapters.get(key);
  if (!tenant) {
    tenant = cloneWithCredential(adapter, resolution.secret);
    if (tenantAdapters.size >= MAX_TENANT_ADAPTERS) {
      tenantAdapters.delete(tenantAdapters.keys().next().value as string);
    }
    tenantAdapters.set(key, tenant);
  }
  return tenant;
}
