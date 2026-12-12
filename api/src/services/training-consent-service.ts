// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Training-data consent (R0-33).
 *
 * Data of a customer organization enters a training file only if the organization decided so,
 * explicitly and on the record. The default is NOT to train: no row, or a revoked row, means
 * nothing of the organization is exported. Reads fail closed: when the decision cannot be read,
 * the answer is "not granted".
 *
 * Tables (migration 20261128000000_training_data_consent) are accessed with raw SQL, as the
 * wallet tables are, so the code does not depend on a regenerated client.
 *
 * Semantics worth knowing:
 *  - a grant is not retroactive: `effective_from` is the moment of the grant, and the export only
 *    takes data created at or after it;
 *  - changing the terms of a grant (basis, reference, version, content flag) starts a new period:
 *    `effective_from` moves to now. Repeating an identical grant changes nothing;
 *  - revoking stops the export at once. With `erase` it also removes what was already exported
 *    (see erasure.ts) and keeps re-running that removal for `ERASURE_SWEEP_HOURS`, to catch an
 *    export that was running at the moment of the revocation.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { eraseTenantFromExportDir, type ErasureResult } from '@/core/training-data/erasure';
import { resolveExportDir } from '@/core/training-data/export-dir';
import { feedbackPepper, tenantKeyFor } from '@/core/training-data/tenant-key';

const log = logger.child({ component: 'training-consent' });

export const TRAINING_LEGAL_BASES = ['explicit_consent', 'contract'] as const;
export type TrainingLegalBasis = (typeof TRAINING_LEGAL_BASES)[number];

export const ERASURE_SWEEP_HOURS = 36;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TrainingConsent {
  organizationId: string;
  status: 'granted' | 'revoked';
  legalBasis: TrainingLegalBasis | null;
  legalBasisRef: string | null;
  consentVersion: string | null;
  includeContent: boolean;
  effectiveFrom: Date | null;
  grantedBy: string | null;
  grantedAt: Date | null;
  revokedBy: string | null;
  revokedAt: Date | null;
  erasureSweepUntil: Date | null;
  erasureCompletedAt: Date | null;
}

interface ConsentRow {
  organization_id: string;
  status: string;
  legal_basis: string | null;
  legal_basis_ref: string | null;
  consent_version: string | null;
  include_content: boolean;
  effective_from: Date | null;
  granted_by: string | null;
  granted_at: Date | null;
  revoked_by: string | null;
  revoked_at: Date | null;
  erasure_sweep_until: Date | null;
  erasure_completed_at: Date | null;
}

const NOT_GRANTED = (organizationId: string): TrainingConsent => ({
  organizationId,
  status: 'revoked',
  legalBasis: null,
  legalBasisRef: null,
  consentVersion: null,
  includeContent: false,
  effectiveFrom: null,
  grantedBy: null,
  grantedAt: null,
  revokedBy: null,
  revokedAt: null,
  erasureSweepUntil: null,
  erasureCompletedAt: null,
});

function fromRow(row: ConsentRow): TrainingConsent {
  return {
    organizationId: row.organization_id,
    status: row.status === 'granted' ? 'granted' : 'revoked',
    legalBasis: (row.legal_basis as TrainingLegalBasis | null) ?? null,
    legalBasisRef: row.legal_basis_ref,
    consentVersion: row.consent_version,
    includeContent: row.include_content === true,
    effectiveFrom: row.effective_from,
    grantedBy: row.granted_by,
    grantedAt: row.granted_at,
    revokedBy: row.revoked_by,
    revokedAt: row.revoked_at,
    erasureSweepUntil: row.erasure_sweep_until,
    erasureCompletedAt: row.erasure_completed_at,
  };
}

function assertUuid(value: string, what: string): void {
  if (!UUID.test(value)) throw new Error(`${what} must be a UUID`);
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export async function getTrainingConsent(organizationId: string): Promise<TrainingConsent> {
  assertUuid(organizationId, 'organizationId');
  const rows = await prisma.$queryRaw<ConsentRow[]>`
    SELECT organization_id::text AS organization_id, status, legal_basis, legal_basis_ref,
           consent_version, include_content, effective_from, granted_by::text AS granted_by,
           granted_at, revoked_by::text AS revoked_by, revoked_at, erasure_sweep_until,
           erasure_completed_at
    FROM training_data_consent
    WHERE organization_id = ${organizationId}::uuid
  `;
  return rows[0] ? fromRow(rows[0]) : NOT_GRANTED(organizationId);
}

export interface GrantedConsent {
  organizationId: string;
  includeContent: boolean;
  effectiveFrom: Date;
  consentVersion: string;
  legalBasis: string;
}

/** Every organization that currently allows training, keyed by organization id. */
export async function listGrantedConsents(): Promise<Map<string, GrantedConsent>> {
  const rows = await prisma.$queryRaw<
    Array<{
      organization_id: string;
      include_content: boolean;
      effective_from: Date | null;
      consent_version: string | null;
      legal_basis: string | null;
    }>
  >`
    SELECT organization_id::text AS organization_id, include_content, effective_from,
           consent_version, legal_basis
    FROM training_data_consent
    WHERE status = 'granted'
  `;
  const granted = new Map<string, GrantedConsent>();
  for (const row of rows) {
    // A granted row without its evidence is not a grant (the table constraint forbids it too).
    if (!row.effective_from || !row.consent_version || !row.legal_basis) continue;
    granted.set(row.organization_id, {
      organizationId: row.organization_id,
      includeContent: row.include_content === true,
      effectiveFrom: row.effective_from,
      consentVersion: row.consent_version,
      legalBasis: row.legal_basis,
    });
  }
  return granted;
}

// ─── Cached point read for the request path ─────────────────────────────────

export interface TrainingEligibility {
  granted: boolean;
  includeContent: boolean;
  consentVersion: string | null;
  legalBasis: string | null;
}

const DENIED: TrainingEligibility = {
  granted: false,
  includeContent: false,
  consentVersion: null,
  legalBasis: null,
};

const cache = new Map<string, { value: TrainingEligibility; expiresAt: number }>();

function cacheTtlMs(): number {
  const parsed = Number(process.env.TRAINING_CONSENT_CACHE_TTL_MS ?? 15_000);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 15_000;
}

export function clearTrainingConsentCache(organizationId?: string): void {
  if (organizationId) cache.delete(organizationId);
  else cache.clear();
}

/**
 * Whether data of this organization may be captured for training now. Cached for a few seconds;
 * any failure to read the decision answers "not granted".
 */
export async function getTrainingEligibility(
  organizationId: string | undefined
): Promise<TrainingEligibility> {
  if (!organizationId || !UUID.test(organizationId)) return DENIED;
  const hit = cache.get(organizationId);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  let value: TrainingEligibility;
  try {
    const consent = await getTrainingConsent(organizationId);
    value =
      consent.status === 'granted' && consent.effectiveFrom && consent.consentVersion
        ? {
            granted: true,
            includeContent: consent.includeContent,
            consentVersion: consent.consentVersion,
            legalBasis: consent.legalBasis,
          }
        : DENIED;
  } catch (error) {
    log.warn({ error: String(error) }, 'Training consent unreadable — treating as not granted');
    return DENIED;
  }
  cache.set(organizationId, { value, expiresAt: Date.now() + cacheTtlMs() });
  return value;
}

// ─── Writes ─────────────────────────────────────────────────────────────────

export interface GrantInput {
  organizationId: string;
  actorUserId: string | null;
  legalBasis: TrainingLegalBasis;
  legalBasisRef: string;
  consentVersion: string;
  includeContent: boolean;
}

function requireTenantKey(organizationId: string): string {
  return tenantKeyFor(organizationId, feedbackPepper());
}

export async function grantTrainingConsent(input: GrantInput): Promise<TrainingConsent> {
  assertUuid(input.organizationId, 'organizationId');
  if (input.actorUserId) assertUuid(input.actorUserId, 'actorUserId');
  if (!TRAINING_LEGAL_BASES.includes(input.legalBasis)) {
    throw new Error(`legalBasis must be one of ${TRAINING_LEGAL_BASES.join(', ')}`);
  }
  if (!input.legalBasisRef.trim() || !input.consentVersion.trim()) {
    throw new Error('legalBasisRef and consentVersion are required');
  }
  const tenantKey = requireTenantKey(input.organizationId);

  const current = await getTrainingConsent(input.organizationId);
  const unchanged =
    current.status === 'granted' &&
    current.legalBasis === input.legalBasis &&
    current.legalBasisRef === input.legalBasisRef &&
    current.consentVersion === input.consentVersion &&
    current.includeContent === input.includeContent;
  if (unchanged) return current;

  const actor = input.actorUserId;
  await prisma.$transaction([
    prisma.$executeRaw`
      INSERT INTO training_data_consent (
        organization_id, status, legal_basis, legal_basis_ref, consent_version, include_content,
        effective_from, granted_by, granted_at, revoked_by, revoked_at, erasure_sweep_until,
        erasure_completed_at, updated_at
      ) VALUES (
        ${input.organizationId}::uuid, 'granted', ${input.legalBasis}, ${input.legalBasisRef},
        ${input.consentVersion}, ${input.includeContent}, NOW(), ${actor}::uuid, NOW(), NULL, NULL,
        NULL, NULL, NOW()
      )
      ON CONFLICT (organization_id) DO UPDATE SET
        status = 'granted',
        legal_basis = EXCLUDED.legal_basis,
        legal_basis_ref = EXCLUDED.legal_basis_ref,
        consent_version = EXCLUDED.consent_version,
        include_content = EXCLUDED.include_content,
        effective_from = NOW(),
        granted_by = EXCLUDED.granted_by,
        granted_at = NOW(),
        revoked_by = NULL,
        revoked_at = NULL,
        erasure_sweep_until = NULL,
        erasure_completed_at = NULL,
        updated_at = NOW()
    `,
    prisma.$executeRaw`
      INSERT INTO training_data_consent_events (
        organization_id, tenant_key, event_type, legal_basis, legal_basis_ref, consent_version,
        include_content, actor_user_id, detail
      ) VALUES (
        ${input.organizationId}::uuid, ${tenantKey}, 'granted', ${input.legalBasis},
        ${input.legalBasisRef}, ${input.consentVersion}, ${input.includeContent}, ${actor}::uuid,
        ${JSON.stringify({ replaces: current.status === 'granted' ? 'previous_grant' : null })}::jsonb
      )
    `,
  ]);
  clearTrainingConsentCache(input.organizationId);
  return getTrainingConsent(input.organizationId);
}

export interface RevokeInput {
  organizationId: string;
  actorUserId: string | null;
  /** Also remove what was already exported (default true). */
  erase: boolean;
}

export interface RevokeResult {
  consent: TrainingConsent;
  /** False when there was nothing to revoke (never granted, or already revoked and erased). */
  changed: boolean;
  erasure: TenantErasureResult | null;
}

export async function revokeTrainingConsent(input: RevokeInput): Promise<RevokeResult> {
  assertUuid(input.organizationId, 'organizationId');
  if (input.actorUserId) assertUuid(input.actorUserId, 'actorUserId');
  const tenantKey = requireTenantKey(input.organizationId);

  const current = await getTrainingConsent(input.organizationId);
  const hadRow = current.status === 'granted' || current.revokedAt !== null;
  if (!hadRow) {
    return { consent: current, changed: false, erasure: null };
  }

  const actor = input.actorUserId;
  if (current.status === 'granted') {
    await prisma.$transaction([
      prisma.$executeRaw`
        UPDATE training_data_consent
        SET status = 'revoked',
            revoked_by = ${actor}::uuid,
            revoked_at = NOW(),
            erasure_sweep_until = CASE WHEN ${input.erase}::boolean
              THEN NOW() + (${ERASURE_SWEEP_HOURS}::int * INTERVAL '1 hour') ELSE NULL END,
            erasure_completed_at = NULL,
            updated_at = NOW()
        WHERE organization_id = ${input.organizationId}::uuid
      `,
      prisma.$executeRaw`
        INSERT INTO training_data_consent_events (
          organization_id, tenant_key, event_type, legal_basis, legal_basis_ref, consent_version,
          include_content, actor_user_id, detail
        ) VALUES (
          ${input.organizationId}::uuid, ${tenantKey}, 'revoked', ${current.legalBasis},
          ${current.legalBasisRef}, ${current.consentVersion}, ${current.includeContent},
          ${actor}::uuid, ${JSON.stringify({ erase: input.erase })}::jsonb
        )
      `,
    ]);
  } else if (input.erase) {
    // Already revoked: an erasure requested now (it was not before) restarts the sweep.
    await prisma.$executeRaw`
      UPDATE training_data_consent
      SET erasure_sweep_until = NOW() + (${ERASURE_SWEEP_HOURS}::int * INTERVAL '1 hour'),
          erasure_completed_at = NULL,
          updated_at = NOW()
      WHERE organization_id = ${input.organizationId}::uuid
    `;
  }
  clearTrainingConsentCache(input.organizationId);

  const erasure = input.erase
    ? await eraseTenantTrainingData(input.organizationId, input.actorUserId)
    : null;
  return {
    consent: await getTrainingConsent(input.organizationId),
    changed: current.status === 'granted' || input.erase,
    erasure,
  };
}

// ─── Erasure ────────────────────────────────────────────────────────────────

export interface TenantErasureResult extends ErasureResult {
  /** Rows removed from training_trace_v2. */
  tracesRemoved: number;
}

/**
 * Remove every training row of the tenant: from the export files and from training_trace_v2. The
 * result is recorded in the append-only ledger. Safe to repeat.
 */
export async function eraseTenantTrainingData(
  organizationId: string,
  actorUserId: string | null = null
): Promise<TenantErasureResult> {
  assertUuid(organizationId, 'organizationId');
  const tenantKey = requireTenantKey(organizationId);

  const files = eraseTenantFromExportDir(resolveExportDir(), tenantKey);
  const traces = await prisma.$executeRaw`
    DELETE FROM training_trace_v2 WHERE organization_id = ${organizationId}::uuid
  `;
  const result: TenantErasureResult = { ...files, tracesRemoved: Number(traces) };

  await prisma.$transaction([
    prisma.$executeRaw`
      UPDATE training_data_consent
      SET erasure_completed_at = NOW(), updated_at = NOW()
      WHERE organization_id = ${organizationId}::uuid
    `,
    prisma.$executeRaw`
      INSERT INTO training_data_consent_events (
        organization_id, tenant_key, event_type, actor_user_id, detail
      ) VALUES (
        ${organizationId}::uuid, ${tenantKey}, 'erasure_completed', ${actorUserId}::uuid,
        ${JSON.stringify(result)}::jsonb
      )
    `,
  ]);
  return result;
}

/**
 * Organizations whose erasure is still being swept: revoked, erasure requested, and either not
 * completed yet or inside the sweep window. The export job calls this after it has written its
 * files, so rows written by an export that was already running at the revocation are removed.
 */
export async function listErasureSweeps(): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ organization_id: string }>>`
    SELECT organization_id::text AS organization_id
    FROM training_data_consent
    WHERE status = 'revoked'
      AND erasure_sweep_until IS NOT NULL
      AND (erasure_completed_at IS NULL OR erasure_sweep_until > NOW())
  `;
  return rows.map((r) => r.organization_id);
}
