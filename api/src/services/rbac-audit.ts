// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Scheduled RBAC audit (R4-11).
 *
 * Every run reads the privileged role assignments and role permissions created since the last
 * lookback window and reports:
 *   - privileged_grant          an owner or admin role was granted (warning: expected, but seen);
 *   - unattributed_grant        a privileged role granted with no recorded assigner (critical);
 *   - grant_by_unprivileged     the assigner holds no owner or admin role in that organization
 *                               (critical: the role-change guard was bypassed or a script wrote it);
 *   - role_permission_added     a permission was attached to a role (critical: every holder of the
 *                               role gains it at once).
 * Each finding becomes a security audit event and increments `ci_rbac_audit_findings_total`; the
 * alert rules in monitoring/learning-surveillance-alerts.yml page on them. The job runs every 6 h
 * with a 7 h lookback, so a change is reported within 7 h, inside the 24 h target.
 */

import promClient from 'prom-client';
import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { recordSecurityEvent } from '@/services/security-audit-service';

const log = logger.child({ service: 'rbac-audit' });

export const PRIVILEGED_ROLES: readonly string[] = ['owner', 'admin'];
export const RBAC_AUDIT_LOOKBACK_MS = 7 * 60 * 60 * 1000;

export interface PrivilegedGrantRow {
  userId: string;
  organizationId: string;
  role: string;
  assignedBy: string | null;
  assignerPrivileged: boolean;
  createdAt: Date;
}

export interface RolePermissionRow {
  role: string;
  permission: string;
  createdAt: Date;
}

export type RbacFindingKind =
  | 'privileged_grant'
  | 'unattributed_grant'
  | 'grant_by_unprivileged'
  | 'role_permission_added';

export interface RbacFinding {
  kind: RbacFindingKind;
  severity: 'warning' | 'critical';
  organizationId?: string;
  userId?: string;
  detail: Record<string, string>;
}

/** Pure: the findings for the rows created in the window. */
export function auditRbacChanges(grants: readonly PrivilegedGrantRow[], permissions: readonly RolePermissionRow[]): RbacFinding[] {
  const findings: RbacFinding[] = [];
  for (const g of grants) {
    const detail = { role: g.role, createdAt: g.createdAt.toISOString() };
    findings.push({ kind: 'privileged_grant', severity: 'warning', organizationId: g.organizationId, userId: g.userId, detail });
    if (!g.assignedBy) {
      findings.push({ kind: 'unattributed_grant', severity: 'critical', organizationId: g.organizationId, userId: g.userId, detail });
    } else if (!g.assignerPrivileged && g.assignedBy !== g.userId) {
      findings.push({
        kind: 'grant_by_unprivileged',
        severity: 'critical',
        organizationId: g.organizationId,
        userId: g.userId,
        detail: { ...detail, assignedBy: g.assignedBy },
      });
    }
  }
  for (const p of permissions) {
    findings.push({
      kind: 'role_permission_added',
      severity: 'critical',
      detail: { role: p.role, permission: p.permission, createdAt: p.createdAt.toISOString() },
    });
  }
  return findings;
}

export interface RbacAuditSource {
  privilegedGrantsSince(since: Date): Promise<PrivilegedGrantRow[]>;
  rolePermissionsSince(since: Date): Promise<RolePermissionRow[]>;
}

export const postgresRbacAuditSource: RbacAuditSource = {
  async privilegedGrantsSince(since) {
    const rows = await prisma.$queryRaw<
      Array<{ user_id: string; organization_id: string; role: string; assigned_by: string | null; assigner_privileged: boolean; created_at: Date }>
    >`
      SELECT ur.user_id::text AS user_id, ur.organization_id::text AS organization_id, r.name AS role,
             ur.assigned_by::text AS assigned_by,
             EXISTS (
               SELECT 1 FROM user_roles a JOIN roles ar ON ar.id = a.role_id
                WHERE a.user_id = ur.assigned_by AND a.organization_id = ur.organization_id
                  AND ar.name = ANY(${[...PRIVILEGED_ROLES]}::text[])
             ) AS assigner_privileged,
             ur.created_at
        FROM user_roles ur JOIN roles r ON r.id = ur.role_id
       WHERE r.name = ANY(${[...PRIVILEGED_ROLES]}::text[]) AND ur.created_at >= ${since}
       ORDER BY ur.created_at`;
    return rows.map((r) => ({
      userId: r.user_id,
      organizationId: r.organization_id,
      role: r.role,
      assignedBy: r.assigned_by,
      assignerPrivileged: r.assigner_privileged,
      createdAt: r.created_at,
    }));
  },
  async rolePermissionsSince(since) {
    const rows = await prisma.$queryRaw<Array<{ role: string; permission: string; created_at: Date }>>`
      SELECT r.name AS role, p.name AS permission, rp.created_at
        FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.created_at >= ${since}
       ORDER BY rp.created_at`;
    return rows.map((r) => ({ role: r.role, permission: r.permission, createdAt: r.created_at }));
  },
};

const findingsTotal =
  (promClient.register.getSingleMetric('ci_rbac_audit_findings_total') as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_rbac_audit_findings_total',
    help: 'Findings of the scheduled RBAC audit, by kind and severity',
    labelNames: ['kind', 'severity'],
  });

const lastRun =
  (promClient.register.getSingleMetric('ci_rbac_audit_last_run_timestamp_seconds') as promClient.Gauge<string> | undefined) ??
  new promClient.Gauge({
    name: 'ci_rbac_audit_last_run_timestamp_seconds',
    help: 'Unix time of the last completed RBAC audit (the staleness alert reads it)',
  });

/** One audit pass. Returns the findings it reported. */
export async function runRbacAudit(
  source: RbacAuditSource = postgresRbacAuditSource,
  now: Date = new Date(),
  report: (event: Parameters<typeof recordSecurityEvent>[0]) => Promise<void> = recordSecurityEvent
): Promise<RbacFinding[]> {
  const since = new Date(now.getTime() - RBAC_AUDIT_LOOKBACK_MS);
  const findings = auditRbacChanges(await source.privilegedGrantsSince(since), await source.rolePermissionsSince(since));
  for (const f of findings) {
    findingsTotal.inc({ kind: f.kind, severity: f.severity });
    await report({
      eventType: `rbac_audit.${f.kind}`,
      severity: f.severity,
      message: `RBAC audit: ${f.kind.replace(/_/g, ' ')}`,
      organizationId: f.organizationId,
      userId: f.userId,
      metadata: f.detail,
    }).catch((e) => log.warn({ err: String(e) }, 'RBAC audit event could not be recorded'));
  }
  lastRun.set(now.getTime() / 1000);
  log.info({ findings: findings.length, since: since.toISOString() }, 'RBAC audit completed');
  return findings;
}
