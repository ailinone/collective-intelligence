// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Content capture policy (R1-39).
 *
 * The content plane of the Systems trace (`trace_payloads`: the input, each participant's output,
 * the final answer) used to be built and sent for every tenant unless an operator switched it off
 * globally. It now leaves this process only for an organization that opted in
 * (content_capture_policy.capture = 'on', with a legal basis) and never for an API key in zero
 * data retention (api_key_content_policy). The default is off, and so is every read failure.
 *
 * The global kill switch SYSTEMS_TRACE_CONTENT still wins: when it is off nothing is captured.
 * `CONTENT_CAPTURE_POLICY=global` is the rollback to the previous behaviour (the kill switch
 * alone decides, for every tenant).
 *
 * Decisions are cached for CACHE_TTL_MS per organization and per key, so a batch of request log
 * entries costs at most two queries.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { isContentCaptureEnabled } from '../systems-trace';

const log = logger.child({ component: 'content-capture-policy' });

const CACHE_TTL_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function contentCapturePolicyMode(env: NodeJS.ProcessEnv): 'per_tenant' | 'global' {
  return env.CONTENT_CAPTURE_POLICY?.trim().toLowerCase() === 'global' ? 'global' : 'per_tenant';
}

export interface CaptureSubject {
  organizationId?: string | null;
  apiKeyId?: string | null;
  /**
   * The caller cannot tell which key made the request (the collective streaming path). Content
   * is then captured only when the organization has no zero-data-retention key at all.
   */
  apiKeyUnknown?: boolean;
}

const orgCache = new Map<string, { at: number; on: boolean; hasZdrKey: boolean }>();
const zdrCache = new Map<string, { at: number; zdr: boolean }>();

/** Test hook: forget cached decisions. */
export function resetContentCapturePolicyCache(): void {
  orgCache.clear();
  zdrCache.clear();
}

function fresh<T extends { at: number }>(entry: T | undefined, now: number): entry is T {
  return entry !== undefined && now - entry.at < CACHE_TTL_MS;
}

async function loadOrganizations(ids: string[], now: number): Promise<void> {
  if (ids.length === 0) return;
  try {
    const rows = await prisma.$queryRaw<Array<{ organization_id: string; capture: string }>>`
      SELECT "organization_id"::text AS "organization_id", "capture"
        FROM "content_capture_policy"
       WHERE "organization_id" = ANY(${ids}::uuid[])`;
    const zdrRows = await prisma.$queryRaw<Array<{ organization_id: string }>>`
      SELECT DISTINCT k."organization_id"::text AS "organization_id"
        FROM "api_key_content_policy" p
        JOIN "api_keys" k ON k."id" = p."api_key_id"
       WHERE p."zero_data_retention" AND k."organization_id" = ANY(${ids}::uuid[])`;
    const on = new Set(rows.filter((r) => r.capture === 'on').map((r) => r.organization_id.toLowerCase()));
    const withZdr = new Set(zdrRows.map((r) => r.organization_id.toLowerCase()));
    for (const id of ids) orgCache.set(id, { at: now, on: on.has(id), hasZdrKey: withZdr.has(id) });
  } catch (error) {
    // Fail closed, and do not cache the failure: the next batch asks again.
    log.warn({ error: error instanceof Error ? error.message : String(error) }, 'content capture policy unreadable; capture off');
    for (const id of ids) orgCache.delete(id);
    throw error;
  }
}

async function loadKeys(ids: string[], now: number): Promise<void> {
  if (ids.length === 0) return;
  const rows = await prisma.$queryRaw<Array<{ api_key_id: string; zero_data_retention: boolean }>>`
    SELECT "api_key_id"::text AS "api_key_id", "zero_data_retention"
      FROM "api_key_content_policy"
     WHERE "api_key_id" = ANY(${ids}::uuid[])`;
  const zdr = new Set(rows.filter((r) => r.zero_data_retention).map((r) => r.api_key_id.toLowerCase()));
  for (const id of ids) zdrCache.set(id, { at: now, zdr: zdr.has(id) });
}

const norm = (value: string | null | undefined): string | null =>
  typeof value === 'string' && UUID.test(value.trim()) ? value.trim().toLowerCase() : null;

/**
 * For each subject, whether its content may be captured. Never throws: an unreadable policy is
 * "not allowed" for every subject of the batch.
 */
export async function contentCaptureDecisions(
  subjects: readonly CaptureSubject[],
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now()
): Promise<boolean[]> {
  if (!isContentCaptureEnabled(env)) return subjects.map(() => false);
  if (contentCapturePolicyMode(env) === 'global') return subjects.map(() => true);

  const orgs = subjects.map((s) => norm(s.organizationId));
  const keys = subjects.map((s) => norm(s.apiKeyId));
  const missingOrgs = [...new Set(orgs.filter((id): id is string => id !== null && !fresh(orgCache.get(id), now)))];
  const missingKeys = [...new Set(keys.filter((id): id is string => id !== null && !fresh(zdrCache.get(id), now)))];
  try {
    await loadOrganizations(missingOrgs, now);
    await loadKeys(missingKeys, now);
  } catch (error) {
    log.warn({ error: error instanceof Error ? error.message : String(error) }, 'content capture policy unreadable; capture off for this batch');
    return subjects.map(() => false);
  }
  return subjects.map((subject, i) => {
    const org = orgs[i];
    const policy = org ? orgCache.get(org) : undefined;
    if (!policy || policy.on !== true) return false;
    if (subject.apiKeyUnknown && policy.hasZdrKey) return false;
    const key = keys[i];
    // A subject with a key the policy could not classify is not captured.
    if (key && zdrCache.get(key)?.zdr !== false) return false;
    return true;
  });
}
