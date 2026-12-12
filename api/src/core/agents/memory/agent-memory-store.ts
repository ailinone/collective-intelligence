// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent memory with scope and provenance (R3-12).
 *
 * Three scopes, each fail-closed:
 *  - `user`: one end user of the organization. Written and read only with a valid user id (a
 *    UUID); a search without one returns no user memory at all, never the organization's.
 *  - `org`: the whole organization.
 *  - `agent`: one agent definition of the organization.
 * Every query filters by organization id first; a malformed organization id answers nothing.
 *
 * Provenance: every row records its source (client_api, end_user, tool_result, model_output)
 * and where it came from (run, step, tool call, or the API call). Only trusted sources (the
 * client API and the end user) are returned by `searchAgentMemory`, so a memory written from a
 * tool result or a model answer (the usual carrier of an injected instruction) is never put
 * in front of a model.
 *
 * Content is redacted (secrets and personal identifiers) before storage and bounded. Rows expire
 * after AGENT_MEMORY_RETENTION_DAYS and are purged by tenant, scope, owner, run or id.
 */

import { prisma } from '@/database/client';
import { withSystemContext, withTenant } from '@/database/tenant-context';
import { redactSensitive } from '@/utils/secret-redaction';
import { isValidMemoryUserId } from '@/core/memory/memory-user-id';

type AgentMemoryScope = 'user' | 'org' | 'agent';
type AgentMemorySource = 'client_api' | 'end_user' | 'tool_result' | 'model_output';

const TRUSTED_SOURCES: ReadonlySet<AgentMemorySource> = new Set(['client_api', 'end_user']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const AGENT_MEMORY_MAX_CHARS = 2_000;
const SEARCH_MAX_ITEMS = 10;

/** `AGENT_MEMORY` (default on): `off` stops reading and writing agent memory. */
export function isAgentMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_MEMORY?.trim().toLowerCase() !== 'off';
}

/** `AGENT_MEMORY_RETENTION_DAYS` (default 90, 1..3650). */
function agentMemoryRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_MEMORY_RETENTION_DAYS?.trim() ?? '';
  const parsed = Number(raw);
  return raw !== '' && Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 3650) : 90;
}

interface AgentMemoryOwner {
  organizationId: string;
  scope: AgentMemoryScope;
  userId?: string | null;
  agentId?: string | null;
}

interface AgentMemoryProvenance {
  runId?: string;
  stepIndex?: number;
  toolCallId?: string;
  /** Principal that wrote it through the API. */
  writtenBy?: string;
}

export interface AgentMemoryRecord {
  id: string;
  scope: AgentMemoryScope;
  userId: string | null;
  agentId: string | null;
  content: string;
  source: AgentMemorySource;
  trusted: boolean;
  provenance: AgentMemoryProvenance;
  createdAt: Date;
  expiresAt: Date;
}

export class AgentMemoryScopeError extends Error {
  readonly statusCode = 400;
  readonly code = 'invalid_memory_scope';
  constructor(message: string) {
    super(message);
    this.name = 'AgentMemoryScopeError';
  }
}

/** The owner columns of a scope, or an error: a scope never falls back to a wider one. */
function ownerColumns(owner: AgentMemoryOwner): { userId: string | null; agentId: string | null } {
  if (!UUID.test(owner.organizationId)) throw new AgentMemoryScopeError('memory needs an organization');
  if (owner.scope === 'user') {
    if (!isValidMemoryUserId(owner.userId)) throw new AgentMemoryScopeError('user memory needs an identified end user');
    return { userId: owner.userId, agentId: null };
  }
  if (owner.scope === 'agent') {
    if (!owner.agentId || !AGENT_ID.test(owner.agentId)) throw new AgentMemoryScopeError('agent memory needs an agent id');
    return { userId: null, agentId: owner.agentId };
  }
  return { userId: null, agentId: null };
}

interface MemoryRow {
  id: string;
  scope: AgentMemoryScope;
  user_id: string | null;
  agent_id: string | null;
  content: string;
  source: AgentMemorySource;
  trusted: boolean;
  provenance: unknown;
  created_at: Date;
  expires_at: Date;
}

const toRecord = (row: MemoryRow): AgentMemoryRecord => ({
  id: row.id,
  scope: row.scope,
  userId: row.user_id,
  agentId: row.agent_id,
  content: row.content,
  source: row.source,
  trusted: row.trusted,
  provenance: (row.provenance ?? {}) as AgentMemoryProvenance,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export async function writeAgentMemory(input: AgentMemoryOwner & {
  content: string;
  source: AgentMemorySource;
  provenance?: AgentMemoryProvenance;
  nowMs?: number;
}): Promise<AgentMemoryRecord> {
  const { userId, agentId } = ownerColumns(input);
  const content = redactSensitive(input.content.trim()).text.slice(0, AGENT_MEMORY_MAX_CHARS);
  if (content.length === 0) throw new AgentMemoryScopeError('memory content is empty');
  const now = new Date(input.nowMs ?? Date.now());
  const expires = new Date(now.getTime() + agentMemoryRetentionDays() * 86_400_000);
  const trusted = TRUSTED_SOURCES.has(input.source);
  const rows = await withTenant(prisma, input.organizationId, (tx) => tx.$queryRaw<MemoryRow[]>`
    INSERT INTO agent_memories (organization_id, scope, user_id, agent_id, content, source, trusted, provenance, created_at, expires_at)
    VALUES (${input.organizationId}::uuid, ${input.scope}, ${userId}::uuid, ${agentId}, ${content}, ${input.source},
            ${trusted}, ${JSON.stringify(input.provenance ?? {})}::jsonb, ${now}, ${expires})
    RETURNING id::text AS id, scope, user_id::text AS user_id, agent_id, content, source, trusted, provenance, created_at, expires_at`);
  return toRecord(rows[0]);
}

/**
 * The trusted, unexpired memories a run of `agentId` for `userId` may see: the organization's,
 * the agent's (with an agent id) and the user's (only with a valid user id), newest first,
 * ranked by how many query terms they contain.
 */
export async function searchAgentMemory(input: {
  organizationId: string;
  agentId?: string | null;
  userId?: string | null;
  query?: string;
  limit?: number;
  nowMs?: number;
}): Promise<AgentMemoryRecord[]> {
  if (!UUID.test(input.organizationId ?? '')) return [];
  const userId = isValidMemoryUserId(input.userId) ? input.userId : null;
  const agentId = input.agentId && AGENT_ID.test(input.agentId) ? input.agentId : null;
  const now = new Date(input.nowMs ?? Date.now());
  const limit = Math.max(1, Math.min(input.limit ?? SEARCH_MAX_ITEMS, SEARCH_MAX_ITEMS));
  const terms = searchTerms(input.query);
  const rows = await withTenant(prisma, input.organizationId, (tx) => tx.$queryRaw<MemoryRow[]>`
    SELECT id::text AS id, scope, user_id::text AS user_id, agent_id, content, source, trusted, provenance, created_at, expires_at
      FROM agent_memories
     WHERE organization_id = ${input.organizationId}::uuid
       AND trusted = true
       AND expires_at > ${now}
       AND (scope = 'org'
            OR (scope = 'agent' AND ${agentId}::text IS NOT NULL AND agent_id = ${agentId}::text)
            OR (scope = 'user' AND ${userId}::uuid IS NOT NULL AND user_id = ${userId}::uuid))
     ORDER BY created_at DESC
     LIMIT 200`);
  return rows
    .map(toRecord)
    .map((record) => ({ record, score: terms.filter((term) => record.content.toLowerCase().includes(term)).length }))
    .filter(({ score }) => terms.length === 0 || score > 0)
    .sort((a, b) => b.score - a.score || b.record.createdAt.getTime() - a.record.createdAt.getTime())
    .slice(0, limit)
    .map(({ record }) => record);
}

function searchTerms(query: string | undefined): string[] {
  return [...new Set((query ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 3))].slice(0, 12);
}

/** Purge memories of one owner (scope and its key), optionally only those of one run or ids. */
export async function purgeAgentMemory(input: AgentMemoryOwner & { runId?: string; ids?: string[] }): Promise<number> {
  const { userId, agentId } = ownerColumns(input);
  const ids = (input.ids ?? []).filter((id) => UUID.test(id));
  if (input.ids && ids.length === 0) return 0;
  return withTenant(prisma, input.organizationId, (tx) => tx.$executeRaw`
    DELETE FROM agent_memories
     WHERE organization_id = ${input.organizationId}::uuid
       AND scope = ${input.scope}
       AND user_id IS NOT DISTINCT FROM ${userId}::uuid
       AND agent_id IS NOT DISTINCT FROM ${agentId}::text
       AND (${input.runId ?? null}::text IS NULL OR provenance->>'runId' = ${input.runId ?? null}::text)
       AND (${ids.length === 0} OR id = ANY(${ids}::uuid[]))`);
}

/** Remove every expired memory (all tenants). */
export async function purgeExpiredAgentMemories(nowMs: number = Date.now()): Promise<number> {
  return withSystemContext(prisma, (tx) => tx.$executeRaw`DELETE FROM agent_memories WHERE expires_at <= ${new Date(nowMs)}`);
}
