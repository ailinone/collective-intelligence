// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BYOK provider credentials per organization (R4-08): store, rotate, revoke, list and open.
 *
 * Off unless `BYOK_KEK_PROVIDER` names a key-encryption provider. Once on:
 *   - PUT seals the credential under a fresh data key (envelope encryption, see
 *     envelope-cipher.ts) and makes it the organization's only active version for the provider;
 *     the previous version is superseded in the same transaction;
 *   - DELETE revokes the active version; the platform key serves that provider again;
 *   - resolution for a request returns the tenant's credential, the platform's ("no BYOK for this
 *     provider"), or `unavailable` when a credential exists but cannot be opened (KEK down, blob
 *     tampered or copied from another tenant). Unavailable fails closed for that provider: the
 *     request never silently falls back to the platform key the tenant opted out of.
 *
 * The credential is never logged, never returned by any route and never put on a span or metric;
 * logs name the organization, provider, credential id and version only. Opened credentials are
 * cached in process for `BYOK_CACHE_TTL_MS` (default 60 s); a rotation or revocation clears this
 * process's cache at once and other replicas within that TTL.
 */

import { randomUUID } from 'node:crypto';
import promClient from 'prom-client';
import { logger } from '@/utils/logger';
import { redactForEgress } from '@/utils/secret-redaction';
import { credentialFingerprint, openCredential, sealCredential } from './envelope-cipher';
import {
  KekUnavailableError,
  readKekProviderSetting,
  resolveKekProvider,
  type KekProvider,
} from './kek-provider';
import { postgresCredentialStore, type CredentialStore, type CredentialSummary } from './credential-store';

const log = logger.child({ service: 'byok-credentials' });

/** Providers whose adapter takes a plain API key and can be instantiated per tenant. */
export const BYOK_SUPPORTED_PROVIDERS: readonly string[] = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'mistral',
  'xai',
  'cohere',
];

export class ByokError extends Error {
  constructor(
    readonly code: 'byok_disabled' | 'byok_unavailable' | 'provider_not_supported' | 'invalid_credential',
    message: string
  ) {
    super(message);
    this.name = 'ByokError';
  }
}

type CredentialResolution =
  | { kind: 'platform' }
  | { kind: 'tenant'; secret: string; credentialId: string; version: number }
  | { kind: 'unavailable' };

const resolutions =
  (promClient.register.getSingleMetric('ci_byok_credential_resolution_total') as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_byok_credential_resolution_total',
    help: 'BYOK credential resolution for a provider call: platform key, tenant key, or unavailable (fails closed)',
    labelNames: ['provider', 'outcome'],
  });

function countResolution(provider: string, outcome: CredentialResolution['kind']): void {
  try {
    resolutions.inc({ provider, outcome });
  } catch {
    // Metrics must never affect the request path.
  }
}

const CREDENTIAL_SHAPE = /^[\x21-\x7e]{8,512}$/;
const OPEN_FAILURE_AUDIT_INTERVAL_MS = 60_000;
const MAX_CACHE_ENTRIES = 1_000;

function isByokEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readKekProviderSetting(env) !== 'off';
}

function cacheTtlMs(env: NodeJS.ProcessEnv): number {
  const raw = Number((env.BYOK_CACHE_TTL_MS ?? '').trim());
  return Number.isFinite(raw) && raw >= 0 && raw <= 600_000 ? raw : 60_000;
}

export class ByokCredentialService {
  private readonly cache = new Map<string, { value: CredentialResolution; expiresAt: number }>();
  private readonly lastOpenFailureAudit = new Map<string, number>();

  constructor(
    private readonly store: CredentialStore = postgresCredentialStore,
    private readonly kekResolver: (env: NodeJS.ProcessEnv) => KekProvider | null = resolveKekProvider,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = Date.now
  ) {}

  private kek(): KekProvider {
    let kek: KekProvider | null;
    try {
      kek = this.kekResolver(this.env);
    } catch (e) {
      log.error({ reason: e instanceof KekUnavailableError ? e.message : 'kek_error' }, 'BYOK key-encryption provider unavailable');
      throw new ByokError('byok_unavailable', 'The key-encryption service is not available.');
    }
    if (!kek) throw new ByokError('byok_disabled', 'Bring-your-own-key is not enabled on this deployment.');
    return kek;
  }

  private assertProvider(provider: string): void {
    if (!BYOK_SUPPORTED_PROVIDERS.includes(provider)) {
      throw new ByokError('provider_not_supported', `Provider '${provider}' does not accept an organization credential.`);
    }
  }

  private forget(organizationId: string, provider: string): void {
    this.cache.delete(`${organizationId}:${provider}`);
  }

  async put(
    organizationId: string,
    provider: string,
    secret: string,
    actor: string | null,
    requestId: string | null
  ): Promise<{ id: string; version: number; fingerprint: string; rotated: boolean }> {
    this.assertProvider(provider);
    if (typeof secret !== 'string' || !CREDENTIAL_SHAPE.test(secret)) {
      throw new ByokError('invalid_credential', 'The credential must be 8 to 512 printable characters without spaces.');
    }
    const kek = this.kek();
    const fingerprint = credentialFingerprint(secret);
    const result = await this.store.rotate(
      organizationId,
      provider,
      actor,
      requestId,
      async (id, version) => ({
        sealed: await sealCredential(secret, { organizationId, provider, credentialId: id, version }, kek),
        fingerprint,
      }),
      randomUUID()
    );
    this.forget(organizationId, provider);
    log.info(
      { organizationId, provider, credentialId: result.id, version: result.version, rotated: !!result.previousId },
      'BYOK credential stored'
    );
    return { id: result.id, version: result.version, fingerprint, rotated: !!result.previousId };
  }

  async revoke(organizationId: string, provider: string, actor: string | null, requestId: string | null): Promise<boolean> {
    this.assertProvider(provider);
    const id = await this.store.revoke(organizationId, provider, actor, requestId);
    this.forget(organizationId, provider);
    if (id) log.info({ organizationId, provider, credentialId: id }, 'BYOK credential revoked');
    return id !== null;
  }

  async list(organizationId: string): Promise<CredentialSummary[]> {
    return this.store.list(organizationId);
  }

  /** Which credential a call to `provider` for `organizationId` must use. Never throws. */
  async resolve(organizationId: string | undefined, provider: string): Promise<CredentialResolution> {
    if (!organizationId || !isByokEnabled(this.env) || !BYOK_SUPPORTED_PROVIDERS.includes(provider)) {
      return { kind: 'platform' };
    }
    const key = `${organizationId}:${provider}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      countResolution(provider, cached.value.kind);
      return cached.value;
    }
    const value = await this.load(organizationId, provider);
    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(key, { value, expiresAt: this.now() + cacheTtlMs(this.env) });
    countResolution(provider, value.kind);
    return value;
  }

  private async load(organizationId: string, provider: string): Promise<CredentialResolution> {
    let stored;
    try {
      stored = await this.store.findActive(organizationId, provider);
    } catch (e) {
      log.error({ organizationId, provider, err: redactForEgress(String(e)) }, 'BYOK credential lookup failed');
      return { kind: 'unavailable' };
    }
    if (!stored) return { kind: 'platform' };
    try {
      const secret = await openCredential(
        stored,
        { organizationId, provider, credentialId: stored.id, version: stored.version },
        this.kek()
      );
      return { kind: 'tenant', secret, credentialId: stored.id, version: stored.version };
    } catch (e) {
      await this.auditOpenFailure(organizationId, provider, stored.id, e);
      return { kind: 'unavailable' };
    }
  }

  private async auditOpenFailure(organizationId: string, provider: string, credentialId: string, e: unknown): Promise<void> {
    const key = `${organizationId}:${provider}`;
    const last = this.lastOpenFailureAudit.get(key) ?? 0;
    log.error(
      { organizationId, provider, credentialId, reason: e instanceof Error ? e.name : 'unknown' },
      'BYOK credential could not be opened; the provider fails closed for this organization'
    );
    if (this.now() - last < OPEN_FAILURE_AUDIT_INTERVAL_MS) return;
    this.lastOpenFailureAudit.set(key, this.now());
    await this.store.recordEvent(organizationId, credentialId, provider, 'open_failed', null, null).catch(() => undefined);
  }
}

export const byokCredentialService = new ByokCredentialService();
