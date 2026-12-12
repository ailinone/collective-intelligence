// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Storage of BYOK credentials (R4-08): raw SQL over `organization_provider_credentials` and
 * `organization_provider_credential_events`.
 *
 * Every statement runs inside a transaction that first sets `app.organization_id`, so the rows are
 * filtered by the tenant policy when the application connects as ci_app (and, while it does not,
 * every query also filters by organization explicitly). Rotation takes a per-(organization,
 * provider) advisory lock, so two concurrent rotations cannot both become version N.
 */

import { prisma } from '@/database/client';
import type { SealedCredential } from './envelope-cipher';

type CredentialStatus = 'active' | 'superseded' | 'revoked';
type CredentialAction = 'created' | 'rotated' | 'revoked' | 'open_failed';

export interface StoredCredential extends SealedCredential {
  id: string;
  organizationId: string;
  provider: string;
  version: number;
  status: CredentialStatus;
  fingerprint: string;
}

/** What an administrator may see. No ciphertext, no wrapped key, no credential. */
export interface CredentialSummary {
  id: string;
  provider: string;
  version: number;
  status: CredentialStatus;
  fingerprint: string;
  kekProvider: string;
  createdBy: string | null;
  createdAt: Date;
  supersededAt: Date | null;
  revokedAt: Date | null;
}

interface NewCredential {
  sealed: SealedCredential;
  fingerprint: string;
}

export interface CredentialStore {
  /** Seals the next version (via `build`) and makes it the only active one. */
  rotate(
    organizationId: string,
    provider: string,
    actor: string | null,
    requestId: string | null,
    build: (id: string, version: number) => Promise<NewCredential>,
    newId: string
  ): Promise<{ id: string; version: number; previousId: string | null }>;
  findActive(organizationId: string, provider: string): Promise<StoredCredential | null>;
  list(organizationId: string): Promise<CredentialSummary[]>;
  revoke(organizationId: string, provider: string, actor: string | null, requestId: string | null): Promise<string | null>;
  recordEvent(
    organizationId: string,
    credentialId: string | null,
    provider: string,
    action: CredentialAction,
    actor: string | null,
    requestId: string | null
  ): Promise<void>;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function inTenant<T>(organizationId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.organization_id', ${organizationId.toLowerCase()}, true)`;
    return fn(tx);
  });
}

interface CredentialRow {
  id: string;
  organization_id: string;
  provider: string;
  version: number;
  status: CredentialStatus;
  ciphertext: Buffer;
  iv: Buffer;
  auth_tag: Buffer;
  wrapped_dek: Buffer;
  kek_provider: SealedCredential['kekProvider'];
  kek_key_id: string;
  fingerprint: string;
}

async function insertEvent(
  tx: Tx,
  organizationId: string,
  credentialId: string | null,
  provider: string,
  action: CredentialAction,
  actor: string | null,
  requestId: string | null
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO organization_provider_credential_events
      (organization_id, credential_id, provider, action, actor_user_id, request_id)
    VALUES (${organizationId}::uuid, ${credentialId}::uuid, ${provider}, ${action}, ${actor}, ${requestId})`;
}

export const postgresCredentialStore: CredentialStore = {
  async rotate(organizationId, provider, actor, requestId, build, newId) {
    return inTenant(organizationId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`byok:${organizationId}:${provider}`}))`;
      const [top] = await tx.$queryRaw<Array<{ version: number | null }>>`
        SELECT MAX(version)::int AS version FROM organization_provider_credentials
         WHERE organization_id = ${organizationId}::uuid AND provider = ${provider}`;
      const version = (top?.version ?? 0) + 1;
      const fresh = await build(newId, version);
      const previous = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE organization_provider_credentials SET status = 'superseded', superseded_at = NOW()
         WHERE organization_id = ${organizationId}::uuid AND provider = ${provider} AND status = 'active'
        RETURNING id::text AS id`;
      const s = fresh.sealed;
      await tx.$executeRaw`
        INSERT INTO organization_provider_credentials
          (id, organization_id, provider, version, status, ciphertext, iv, auth_tag, wrapped_dek,
           kek_provider, kek_key_id, fingerprint, created_by)
        VALUES (${newId}::uuid, ${organizationId}::uuid, ${provider}, ${version}, 'active', ${s.ciphertext},
                ${s.iv}, ${s.authTag}, ${s.wrappedDek}, ${s.kekProvider}, ${s.kekKeyId}, ${fresh.fingerprint}, ${actor})`;
      const previousId = previous[0]?.id ?? null;
      await insertEvent(tx, organizationId, newId, provider, previousId ? 'rotated' : 'created', actor, requestId);
      return { id: newId, version, previousId };
    });
  },

  async findActive(organizationId, provider) {
    const rows = await inTenant(organizationId, (tx) =>
      tx.$queryRaw<CredentialRow[]>`
        SELECT id::text AS id, organization_id::text AS organization_id, provider, version, status,
               ciphertext, iv, auth_tag, wrapped_dek, kek_provider, kek_key_id, fingerprint
          FROM organization_provider_credentials
         WHERE organization_id = ${organizationId}::uuid AND provider = ${provider} AND status = 'active'
         LIMIT 1`
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      provider: row.provider,
      version: row.version,
      status: row.status,
      fingerprint: row.fingerprint,
      ciphertext: Buffer.from(row.ciphertext),
      iv: Buffer.from(row.iv),
      authTag: Buffer.from(row.auth_tag),
      wrappedDek: Buffer.from(row.wrapped_dek),
      kekProvider: row.kek_provider,
      kekKeyId: row.kek_key_id,
    };
  },

  async list(organizationId) {
    const rows = await inTenant(organizationId, (tx) =>
      tx.$queryRaw<
        Array<{
          id: string;
          provider: string;
          version: number;
          status: CredentialStatus;
          fingerprint: string;
          kek_provider: string;
          created_by: string | null;
          created_at: Date;
          superseded_at: Date | null;
          revoked_at: Date | null;
        }>
      >`
        SELECT id::text AS id, provider, version, status, fingerprint, kek_provider, created_by,
               created_at, superseded_at, revoked_at
          FROM organization_provider_credentials
         WHERE organization_id = ${organizationId}::uuid
         ORDER BY provider ASC, version DESC`
    );
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      version: r.version,
      status: r.status,
      fingerprint: r.fingerprint,
      kekProvider: r.kek_provider,
      createdBy: r.created_by,
      createdAt: r.created_at,
      supersededAt: r.superseded_at,
      revokedAt: r.revoked_at,
    }));
  },

  async revoke(organizationId, provider, actor, requestId) {
    return inTenant(organizationId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE organization_provider_credentials
           SET status = 'revoked', revoked_at = NOW(), revoked_by = ${actor}
         WHERE organization_id = ${organizationId}::uuid AND provider = ${provider} AND status = 'active'
        RETURNING id::text AS id`;
      const id = rows[0]?.id ?? null;
      if (id) await insertEvent(tx, organizationId, id, provider, 'revoked', actor, requestId);
      return id;
    });
  },

  async recordEvent(organizationId, credentialId, provider, action, actor, requestId) {
    await inTenant(organizationId, (tx) => insertEvent(tx, organizationId, credentialId, provider, action, actor, requestId));
  },
};
