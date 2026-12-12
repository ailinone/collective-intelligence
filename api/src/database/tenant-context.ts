// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tenant context for Postgres row-level security (R1-38).
 *
 * Migration 20261128210000_tenant_row_level_security puts a `tenant_isolation` policy on the
 * tenant data tables: a row is visible to a non-owner role only when its organization_id equals
 * the transaction's `app.organization_id`, or when the transaction set `app.rls_bypass = 'on'`.
 * This module is how application code sets those values: `SET LOCAL` semantics through
 * `set_config(..., true)`, inside the same transaction as the queries, so a pooled connection
 * never carries one request's tenant into the next.
 *
 * DB_TENANT_CONTEXT (default off) gates it. Off, both helpers run the callback on the plain
 * client with no transaction and no setting, exactly as before; this is the state as long as the
 * application connects as the table owner (app_user), which row-level security does not bind.
 * On, they open the transaction and set the context; it must be on before the application
 * connects as ci_app (prisma/manual/r1-38-least-privilege.sql), or every tenant query returns
 * no rows.
 */

import type { PrismaClient } from '@/generated/prisma/index.js';
import { narrowAs } from '@/utils/type-guards';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tenantContextMode(env: NodeJS.ProcessEnv): 'off' | 'on' {
  return env.DB_TENANT_CONTEXT?.trim().toLowerCase() === 'on' ? 'on' : 'off';
}

/** The interactive-transaction client Prisma hands to `$transaction(async (tx) => ...)`. */
type TenantTransaction = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];
type TransactionalClient = Pick<PrismaClient, '$transaction'>;

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

/**
 * Run `fn` with the queries bound to `organizationId`. Throws TenantContextError for an id that
 * is not a UUID (a malformed id must never widen the scope).
 */
export async function withTenant<T>(
  client: TransactionalClient,
  organizationId: string,
  fn: (tx: TenantTransaction) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env
): Promise<T> {
  if (typeof organizationId !== 'string' || !UUID.test(organizationId.trim())) {
    throw new TenantContextError('tenant context needs an organization UUID');
  }
  if (tenantContextMode(env) === 'off') return fn(narrowAs<TenantTransaction>(client));
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.organization_id', ${organizationId.trim().toLowerCase()}, true)`;
    return fn(tx);
  });
}

/**
 * Run `fn` across tenants (jobs, platform administration). Use only where the code is meant to
 * see every organization; it is the explicit, greppable exception to the tenant filter.
 */
export async function withSystemContext<T>(
  client: TransactionalClient,
  fn: (tx: TenantTransaction) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env
): Promise<T> {
  if (tenantContextMode(env) === 'off') return fn(narrowAs<TenantTransaction>(client));
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.rls_bypass', 'on', true)`;
    return fn(tx);
  });
}
