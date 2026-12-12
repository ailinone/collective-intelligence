// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-11 against a real Postgres: the RBAC audit queries see a privileged grant written to
 * user_roles and classify an unattributed one as critical.
 */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { postgresRbacAuditSource, runRbacAudit } from '../rbac-audit';

const PREFIX = `rbac-it-${randomUUID().slice(0, 8)}`;
const ORG = randomUUID();
const OWNER = randomUUID();
const GRANTEE = randomUUID();
let admin: Client;
let adminRoleId: string;

describe('RBAC audit SQL (R4-11, real Postgres)', () => {
  beforeAll(async () => {
    admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $2, $2, now())`, [ORG, PREFIX]);
    for (const [id, label] of [[OWNER, 'owner'], [GRANTEE, 'grantee']]) {
      await admin.query(
        `INSERT INTO users (id, email, name, password_hash, organization_id, updated_at) VALUES ($1, $2, $3, 'x', $4, now())`,
        [id, `${PREFIX}-${label}@example.invalid`, label, ORG]
      );
    }
    const role = await admin.query(
      `INSERT INTO roles (name, updated_at) VALUES ('admin', now()) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`
    );
    adminRoleId = role.rows[0].id;
    await admin.query(`INSERT INTO user_roles (user_id, organization_id, role_id, assigned_by) VALUES ($1, $2, $3, NULL)`, [
      GRANTEE,
      ORG,
      adminRoleId,
    ]);
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM user_roles WHERE organization_id = $1`, [ORG]);
    await admin.query(`DELETE FROM users WHERE organization_id = $1`, [ORG]);
    await admin.query(`DELETE FROM organizations WHERE id = $1`, [ORG]);
    await admin.end();
  });

  it('an admin role granted with no assigner is reported as critical by the next run', async () => {
    const report = vi.fn(async () => undefined);
    const findings = await runRbacAudit(postgresRbacAuditSource, new Date(Date.now() + 60_000), report);
    const mine = findings.filter((f) => f.organizationId === ORG && f.userId === GRANTEE);
    expect(mine.map((f) => f.kind).sort()).toEqual(['privileged_grant', 'unattributed_grant']);
  });

  it('a grant older than the lookback is not reported again', async () => {
    const later = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const findings = await runRbacAudit(postgresRbacAuditSource, later, vi.fn(async () => undefined));
    expect(findings.filter((f) => f.organizationId === ORG)).toEqual([]);
  });
});
