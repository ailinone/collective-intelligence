// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Route-level authorization for the training-data consent routes (R0-33): the decision belongs to
 * the organization's own administrator. Same posture as the other tenant admin routes: admin/owner
 * role AND the `org:update` permission on writes, the path organization must be the authenticated
 * one (a platform operator cannot consent on a customer's behalf), and every change is audited.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';

const { userHasPermissionMock } = vi.hoisted(() => ({
  userHasPermissionMock:
    vi.fn<(userId: string, organizationId: string, permission: string) => Promise<boolean>>(),
}));

vi.mock('@/services/rbac-service', () => ({
  userHasPermission: userHasPermissionMock,
}));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      security: {
        ...actual.config.security,
        rbac: { ...actual.config.security.rbac, superRoles: [] },
      },
    },
  };
});

let authenticatedOrgId: string | undefined = ORG_ID;
let authenticatedRoles: string[] = ['admin'];

vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    authenticate: vi.fn(async (request: FastifyRequest) => {
      const req = request as unknown as Record<string, unknown>;
      req.user = {
        userId: ADMIN_ID,
        organizationId: authenticatedOrgId,
        roles: authenticatedRoles,
      };
      req.userId = ADMIN_ID;
      req.organizationId = authenticatedOrgId;
    }),
  };
});

vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => {},
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => {},
}));
vi.mock('@/api/middleware/route-rate-limit', () => ({
  createRouteRateLimit: () => async (_req: FastifyRequest, _reply: FastifyReply) => {},
}));

const recordSecurityEventMock = vi.fn(async (_event: unknown) => {});
vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: (event: unknown) => recordSecurityEventMock(event),
}));

const getTrainingConsentMock = vi.fn();
const grantTrainingConsentMock = vi.fn();
const revokeTrainingConsentMock = vi.fn();
vi.mock('@/services/training-consent-service', () => ({
  TRAINING_LEGAL_BASES: ['explicit_consent', 'contract'],
  getTrainingConsent: (...args: unknown[]) => getTrainingConsentMock(...args),
  grantTrainingConsent: (...args: unknown[]) => grantTrainingConsentMock(...args),
  revokeTrainingConsent: (...args: unknown[]) => revokeTrainingConsentMock(...args),
}));

import { registerTrainingConsentRoutes } from '@/routes/admin/training-consent-routes';

const URL = `/v1/admin/organizations/${ORG_ID}/training-consent`;

function consent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organizationId: ORG_ID,
    status: 'granted',
    legalBasis: 'explicit_consent',
    legalBasisRef: 'DPA-2026-11-ACME',
    consentVersion: 'terms-2026-11',
    includeContent: false,
    effectiveFrom: new Date('2026-11-28T00:00:00Z'),
    grantedAt: new Date('2026-11-28T00:00:00Z'),
    revokedAt: null,
    erasureCompletedAt: null,
    ...overrides,
  };
}

const VALID_BODY = {
  legal_basis: 'explicit_consent',
  legal_basis_ref: 'DPA-2026-11-ACME',
  consent_version: 'terms-2026-11',
};

describe('training-consent routes — authz, validation and audit', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    authenticatedOrgId = ORG_ID;
    authenticatedRoles = ['admin'];
    userHasPermissionMock.mockReset().mockResolvedValue(true);
    getTrainingConsentMock.mockReset();
    grantTrainingConsentMock.mockReset().mockResolvedValue(consent());
    revokeTrainingConsentMock.mockReset();
    recordSecurityEventMock.mockClear();
    app = Fastify({ logger: false });
    await registerTrainingConsentRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('GET', () => {
    it('reads the decision; an organization that never decided is told training is not allowed', async () => {
      getTrainingConsentMock.mockResolvedValue(
        consent({ status: 'revoked', legalBasis: null, legalBasisRef: null, consentVersion: null })
      );
      const res = await app.inject({ method: 'GET', url: URL });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ organization_id: ORG_ID, training_allowed: false });
    });

    it('rejects a member who is not an admin or owner', async () => {
      authenticatedRoles = ['member'];
      const res = await app.inject({ method: 'GET', url: URL });
      expect(res.statusCode).toBe(403);
      expect(getTrainingConsentMock).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant reads', async () => {
      authenticatedOrgId = OTHER_ORG_ID;
      const res = await app.inject({ method: 'GET', url: URL });
      expect(res.statusCode).toBe(403);
      expect(getTrainingConsentMock).not.toHaveBeenCalled();
    });
  });

  describe('PUT (grant)', () => {
    it('grants with the legal basis and records an audit event', async () => {
      const res = await app.inject({ method: 'PUT', url: URL, payload: VALID_BODY });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ training_allowed: true, include_content: false });
      expect(grantTrainingConsentMock).toHaveBeenCalledWith({
        organizationId: ORG_ID,
        actorUserId: ADMIN_ID,
        legalBasis: 'explicit_consent',
        legalBasisRef: 'DPA-2026-11-ACME',
        consentVersion: 'terms-2026-11',
        includeContent: false,
      });
      expect(recordSecurityEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'training_consent.granted',
          organizationId: ORG_ID,
          userId: ADMIN_ID,
        })
      );
    });

    it('rejects an admin WITHOUT org:update with 403 and writes nothing', async () => {
      userHasPermissionMock.mockResolvedValue(false);
      const res = await app.inject({ method: 'PUT', url: URL, payload: VALID_BODY });
      expect(res.statusCode).toBe(403);
      expect(grantTrainingConsentMock).not.toHaveBeenCalled();
      expect(recordSecurityEventMock).not.toHaveBeenCalled();
    });

    it('rejects cross-tenant grants, including by a user of another organization', async () => {
      authenticatedOrgId = OTHER_ORG_ID;
      const res = await app.inject({ method: 'PUT', url: URL, payload: VALID_BODY });
      expect(res.statusCode).toBe(403);
      expect(grantTrainingConsentMock).not.toHaveBeenCalled();
    });

    it('rejects a body without the legal basis, the reference or the version', async () => {
      for (const missing of ['legal_basis', 'legal_basis_ref', 'consent_version']) {
        const body: Record<string, unknown> = { ...VALID_BODY };
        delete body[missing];
        const res = await app.inject({ method: 'PUT', url: URL, payload: body });
        expect(res.statusCode).toBe(400);
      }
      expect(grantTrainingConsentMock).not.toHaveBeenCalled();
    });

    it('rejects an unknown legal basis', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: URL,
        payload: { ...VALID_BODY, legal_basis: 'legitimate_interest' },
      });
      expect(res.statusCode).toBe(400);
      expect(grantTrainingConsentMock).not.toHaveBeenCalled();
    });

    it('strips properties the caller must not set (the effective date is the server clock)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: URL,
        payload: { ...VALID_BODY, effective_from: '2020-01-01', organization_id: OTHER_ORG_ID },
      });
      expect(res.statusCode).toBe(200);
      const [input] = grantTrainingConsentMock.mock.calls[0] as [Record<string, unknown>];
      expect(Object.keys(input).sort()).toEqual([
        'actorUserId',
        'consentVersion',
        'includeContent',
        'legalBasis',
        'legalBasisRef',
        'organizationId',
      ]);
      expect(input.organizationId).toBe(ORG_ID);
    });

    it('rejects a path that is not an organization id', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/v1/admin/organizations/not-a-uuid/training-consent',
        payload: VALID_BODY,
      });
      expect(res.statusCode).toBe(400);
    });

    it('defaults include_content to false and passes true through when asked', async () => {
      await app.inject({
        method: 'PUT',
        url: URL,
        payload: { ...VALID_BODY, include_content: true },
      });
      expect(grantTrainingConsentMock).toHaveBeenCalledWith(
        expect.objectContaining({ includeContent: true })
      );
    });
  });

  describe('DELETE (revoke)', () => {
    const revoked = (): Record<string, unknown> =>
      consent({ status: 'revoked', revokedAt: new Date('2026-11-29T00:00:00Z') });

    it('revokes and erases by default, and audits both', async () => {
      revokeTrainingConsentMock.mockResolvedValue({
        consent: revoked(),
        changed: true,
        erasure: {
          filesRewritten: 2,
          rowsRemoved: 5,
          manifestsUpdated: 1,
          filesScanned: 4,
          tracesRemoved: 3,
        },
      });
      const res = await app.inject({ method: 'DELETE', url: URL });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        training_allowed: false,
        erasure: { files_rewritten: 2, rows_removed: 5, manifests_updated: 1, traces_removed: 3 },
      });
      expect(revokeTrainingConsentMock).toHaveBeenCalledWith({
        organizationId: ORG_ID,
        actorUserId: ADMIN_ID,
        erase: true,
      });
      expect(recordSecurityEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'training_consent.revoked', organizationId: ORG_ID })
      );
    });

    it('keeps what was already exported with erase=false', async () => {
      revokeTrainingConsentMock.mockResolvedValue({
        consent: revoked(),
        changed: true,
        erasure: null,
      });
      const res = await app.inject({ method: 'DELETE', url: `${URL}?erase=false` });
      expect(res.statusCode).toBe(200);
      expect(res.json().erasure).toBeNull();
      expect(revokeTrainingConsentMock).toHaveBeenCalledWith(
        expect.objectContaining({ erase: false })
      );
    });

    it('rejects an admin without org:update and cross-tenant revocations', async () => {
      userHasPermissionMock.mockResolvedValue(false);
      expect((await app.inject({ method: 'DELETE', url: URL })).statusCode).toBe(403);
      userHasPermissionMock.mockResolvedValue(true);
      authenticatedOrgId = OTHER_ORG_ID;
      expect((await app.inject({ method: 'DELETE', url: URL })).statusCode).toBe(403);
      expect(revokeTrainingConsentMock).not.toHaveBeenCalled();
    });

    it('answers 500, with no audit of a success, when the revocation fails', async () => {
      revokeTrainingConsentMock.mockRejectedValue(new Error('database down'));
      const res = await app.inject({ method: 'DELETE', url: URL });
      expect(res.statusCode).toBe(500);
      expect(recordSecurityEventMock).not.toHaveBeenCalled();
    });
  });
});
