// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-33: the per-organization training-data decision. The default is NOT to train; reads fail
 * closed; every change leaves evidence in the append-only ledger; a revocation erases the tenant.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Row = Record<string, unknown> | null;
let consentRow: Row;
let sweepRows: Array<{ organization_id: string }>;
let queryFailure: Error | null;
let exportDir: string;
const statements: string[] = [];

const mockQueryRaw = vi.fn();
const mockExecuteRaw = vi.fn();
const mockTransaction = vi.fn();

function sqlOf(strings: TemplateStringsArray): string {
  return strings.join('?').replace(/\s+/g, ' ');
}

function grantedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organization_id: ORG,
    status: 'granted',
    legal_basis: 'explicit_consent',
    legal_basis_ref: 'DPA-2026-11-ACME',
    consent_version: 'terms-2026-11',
    include_content: false,
    effective_from: new Date('2026-11-01T00:00:00Z'),
    granted_by: ADMIN,
    granted_at: new Date('2026-11-01T00:00:00Z'),
    revoked_by: null,
    revoked_at: null,
    erasure_sweep_until: null,
    erasure_completed_at: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  exportDir = mkdtempSync(join(tmpdir(), 'consent-export-'));
  process.env.FEEDBACK_EXPORT_DIR = exportDir;
  process.env.FEEDBACK_HASH_PEPPER = 'test-pepper';
  consentRow = null;
  sweepRows = [];
  queryFailure = null;
  statements.length = 0;

  mockQueryRaw.mockReset().mockImplementation(async (strings: TemplateStringsArray) => {
    if (queryFailure) throw queryFailure;
    const sql = sqlOf(strings);
    if (sql.includes('erasure_sweep_until IS NOT NULL')) return sweepRows;
    if (sql.includes("WHERE status = 'granted'")) {
      return consentRow && consentRow.status === 'granted' ? [consentRow] : [];
    }
    return consentRow ? [consentRow] : [];
  });
  mockExecuteRaw.mockReset().mockImplementation(async (strings: TemplateStringsArray) => {
    statements.push(sqlOf(strings));
    return 1;
  });
  mockTransaction
    .mockReset()
    .mockImplementation(async (operations: Array<Promise<unknown>>) => Promise.all(operations));

  vi.doMock('@/database/client', () => ({
    prisma: {
      $queryRaw: mockQueryRaw,
      $executeRaw: mockExecuteRaw,
      $transaction: mockTransaction,
    },
  }));
  vi.doMock('@/utils/logger', () => ({
    logger: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
  }));
});

afterEach(() => {
  rmSync(exportDir, { recursive: true, force: true });
  delete process.env.FEEDBACK_EXPORT_DIR;
  delete process.env.TRAINING_CONSENT_CACHE_TTL_MS;
});

const GRANT = {
  organizationId: ORG,
  actorUserId: ADMIN,
  legalBasis: 'explicit_consent' as const,
  legalBasisRef: 'DPA-2026-11-ACME',
  consentVersion: 'terms-2026-11',
  includeContent: false,
};

describe('default and fail-closed reads', () => {
  it('treats an organization with no row as not allowing training', async () => {
    const { getTrainingConsent, getTrainingEligibility } =
      await import('../training-consent-service');
    expect((await getTrainingConsent(ORG)).status).toBe('revoked');
    expect((await getTrainingEligibility(ORG)).granted).toBe(false);
  });

  it('answers not granted for a missing or malformed organization id, without a query', async () => {
    const { getTrainingEligibility } = await import('../training-consent-service');
    expect((await getTrainingEligibility(undefined)).granted).toBe(false);
    expect((await getTrainingEligibility('not-a-uuid')).granted).toBe(false);
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  it('answers not granted when the decision cannot be read, and does not cache that answer', async () => {
    const { getTrainingEligibility } = await import('../training-consent-service');
    queryFailure = new Error('connection refused');
    expect((await getTrainingEligibility(ORG)).granted).toBe(false);
    queryFailure = null;
    consentRow = grantedRow();
    expect((await getTrainingEligibility(ORG)).granted).toBe(true);
  });

  it('reports granted with the content flag and version, and caches for the TTL', async () => {
    const { getTrainingEligibility, clearTrainingConsentCache } =
      await import('../training-consent-service');
    consentRow = grantedRow({ include_content: true });
    expect(await getTrainingEligibility(ORG)).toMatchObject({
      granted: true,
      includeContent: true,
      consentVersion: 'terms-2026-11',
    });
    consentRow = null;
    expect((await getTrainingEligibility(ORG)).granted).toBe(true); // still cached
    clearTrainingConsentCache(ORG);
    expect((await getTrainingEligibility(ORG)).granted).toBe(false);
  });

  it('a granted row without its evidence is not a grant', async () => {
    const { getTrainingEligibility, listGrantedConsents } =
      await import('../training-consent-service');
    consentRow = grantedRow({ consent_version: null });
    expect((await getTrainingEligibility(ORG)).granted).toBe(false);
    expect((await listGrantedConsents()).size).toBe(0);
  });

  it('lists the organizations that granted, keyed by id', async () => {
    const { listGrantedConsents } = await import('../training-consent-service');
    consentRow = grantedRow({ include_content: true });
    const granted = await listGrantedConsents();
    expect(granted.get(ORG)).toMatchObject({
      includeContent: true,
      consentVersion: 'terms-2026-11',
      legalBasis: 'explicit_consent',
    });
  });
});

describe('grant', () => {
  it('writes the state and the ledger entry in one transaction', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    consentRow = null;
    await grantTrainingConsent(GRANT);

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('INSERT INTO training_data_consent (');
    expect(statements[0]).toContain('effective_from');
    expect(statements[1]).toContain('INSERT INTO training_data_consent_events');
    expect(statements[1]).toContain("'granted'");
  });

  it('records the legal basis and the document that supports it', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    await grantTrainingConsent(GRANT);
    const eventCall = mockExecuteRaw.mock.calls.find((call) =>
      sqlOf(call[0] as TemplateStringsArray).includes('training_data_consent_events')
    ) as unknown[];
    const values = eventCall.slice(1);
    expect(values).toContain('explicit_consent');
    expect(values).toContain('DPA-2026-11-ACME');
    expect(values).toContain('terms-2026-11');
  });

  it('refuses an unknown legal basis and an empty reference', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    await expect(
      grantTrainingConsent({ ...GRANT, legalBasis: 'legitimate_interest' as never })
    ).rejects.toThrow(/legalBasis/);
    await expect(grantTrainingConsent({ ...GRANT, legalBasisRef: '  ' })).rejects.toThrow(
      /required/
    );
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('refuses a malformed organization id', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    await expect(grantTrainingConsent({ ...GRANT, organizationId: "x'; DROP" })).rejects.toThrow(
      /UUID/
    );
  });

  it('refuses to grant without the export pepper (no tenant key, no way to erase)', async () => {
    delete process.env.FEEDBACK_HASH_PEPPER;
    const { grantTrainingConsent } = await import('../training-consent-service');
    await expect(grantTrainingConsent(GRANT)).rejects.toThrow(/PEPPER/);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('repeating an identical grant changes nothing (effective_from is not moved)', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    consentRow = grantedRow();
    await grantTrainingConsent(GRANT);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('changing the terms writes a new grant', async () => {
    const { grantTrainingConsent } = await import('../training-consent-service');
    consentRow = grantedRow();
    await grantTrainingConsent({ ...GRANT, includeContent: true });
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('revoke and erase', () => {
  it('has nothing to do for an organization that never granted', async () => {
    const { revokeTrainingConsent } = await import('../training-consent-service');
    const result = await revokeTrainingConsent({
      organizationId: ORG,
      actorUserId: ADMIN,
      erase: true,
    });
    expect(result.changed).toBe(false);
    expect(result.erasure).toBeNull();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it('revokes, records it, and erases what was exported', async () => {
    const { revokeTrainingConsent } = await import('../training-consent-service');
    const { tenantKeyFor } = await import('@/core/training-data/tenant-key');
    const key = tenantKeyFor(ORG, 'test-pepper');
    const file = join(exportDir, 'feedback-outcomes-2026-11-28.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({ tenant_key: key, n: 1 })}\n${JSON.stringify({ tenant_key: 'other', n: 2 })}\n`
    );
    consentRow = grantedRow();

    const result = await revokeTrainingConsent({
      organizationId: ORG,
      actorUserId: ADMIN,
      erase: true,
    });

    expect(result.changed).toBe(true);
    expect(result.erasure?.rowsRemoved).toBe(1);
    expect(readFileSync(file, 'utf8')).not.toContain(key);
    const sql = statements.join('\n');
    expect(sql).toContain("SET status = 'revoked'");
    expect(sql).toContain("'revoked'");
    expect(sql).toContain("'erasure_completed'");
  });

  it('with erase=false stops the export but leaves the exported rows', async () => {
    const { revokeTrainingConsent } = await import('../training-consent-service');
    const { tenantKeyFor } = await import('@/core/training-data/tenant-key');
    const key = tenantKeyFor(ORG, 'test-pepper');
    const file = join(exportDir, 'feedback-outcomes-2026-11-28.jsonl');
    writeFileSync(file, `${JSON.stringify({ tenant_key: key })}\n`);
    consentRow = grantedRow();

    const result = await revokeTrainingConsent({
      organizationId: ORG,
      actorUserId: ADMIN,
      erase: false,
    });

    expect(result.erasure).toBeNull();
    expect(readFileSync(file, 'utf8')).toContain(key);
    expect(statements.join('\n')).not.toContain("'erasure_completed'");
  });

  it('invalidates the cached decision at once', async () => {
    const { getTrainingEligibility, revokeTrainingConsent } =
      await import('../training-consent-service');
    consentRow = grantedRow();
    expect((await getTrainingEligibility(ORG)).granted).toBe(true);
    await revokeTrainingConsent({ organizationId: ORG, actorUserId: ADMIN, erase: false });
    consentRow = grantedRow({ status: 'revoked', revoked_at: new Date() });
    expect((await getTrainingEligibility(ORG)).granted).toBe(false);
  });

  it('lists the organizations whose erasure is still being swept', async () => {
    const { listErasureSweeps } = await import('../training-consent-service');
    sweepRows = [{ organization_id: ORG }];
    expect(await listErasureSweeps()).toEqual([ORG]);
  });
});
