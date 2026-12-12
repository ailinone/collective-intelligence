// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-11: the scheduled RBAC audit reports a privileged change within 24 h of it happening.
 * The source is a stub over a simulated clock; the SQL is exercised by the integration test.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn(async () => undefined) }));

import { RBAC_AUDIT_LOOKBACK_MS, auditRbacChanges, runRbacAudit, type PrivilegedGrantRow, type RbacAuditSource } from '../rbac-audit';
import { SURVEILLANCE_JOB_DEFS } from '@/jobs/learning-surveillance-jobs';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 2);

function sourceWith(grants: PrivilegedGrantRow[]): RbacAuditSource {
  return {
    privilegedGrantsSince: async (since) => grants.filter((g) => g.createdAt >= since),
    rolePermissionsSince: async () => [],
  };
}

const grant = (overrides: Partial<PrivilegedGrantRow>): PrivilegedGrantRow => ({
  userId: 'user-new',
  organizationId: 'org-1',
  role: 'admin',
  assignedBy: 'user-owner',
  assignerPrivileged: true,
  createdAt: new Date(T0),
  ...overrides,
});

describe('scheduled RBAC audit (R4-11)', () => {
  it('classifies grants: expected, unattributed, by an unprivileged assigner, and permission changes', () => {
    const findings = auditRbacChanges(
      [grant({}), grant({ assignedBy: null }), grant({ assignerPrivileged: false })],
      [{ role: 'member', permission: 'org:update', createdAt: new Date(T0) }]
    );
    expect(findings.map((f) => `${f.kind}:${f.severity}`)).toEqual([
      'privileged_grant:warning',
      'privileged_grant:warning',
      'unattributed_grant:critical',
      'privileged_grant:warning',
      'grant_by_unprivileged:critical',
      'role_permission_added:critical',
    ]);
  });

  it('the job runs every 6 h with a lookback longer than its interval', () => {
    expect(SURVEILLANCE_JOB_DEFS.find((d) => d.name === 'rbac-audit')?.pattern).toBe('11 */6 * * *');
    expect(RBAC_AUDIT_LOOKBACK_MS).toBeGreaterThan(6 * HOUR);
  });

  it('a grant made at any minute of the day is reported by a run within 24 h (simulated schedule)', async () => {
    const report = vi.fn(async () => undefined);
    for (const offsetMinutes of [0, 7, 59, 61, 359, 361, 719, 1439]) {
      const at = T0 + offsetMinutes * 60_000;
      const source = sourceWith([grant({ assignedBy: null, createdAt: new Date(at) })]);
      let detectedAt: number | null = null;
      for (let hour = 0; hour <= 48 && detectedAt === null; hour += 6) {
        const runAt = T0 + hour * HOUR + 11 * 60_000;
        if (runAt < at) continue;
        const findings = await runRbacAudit(source, new Date(runAt), report);
        if (findings.some((f) => f.kind === 'unattributed_grant')) detectedAt = runAt;
      }
      expect(detectedAt).not.toBeNull();
      expect((detectedAt as number) - at).toBeLessThanOrEqual(24 * HOUR);
    }
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'rbac_audit.unattributed_grant', severity: 'critical' }));
  });

  it('a quiet day reports nothing (positive control for the alert)', async () => {
    expect(await runRbacAudit(sourceWith([]), new Date(T0), vi.fn(async () => undefined))).toEqual([]);
  });
});
