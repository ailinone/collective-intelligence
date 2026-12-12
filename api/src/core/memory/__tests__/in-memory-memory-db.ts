// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * In-memory stand-in for the parts of Prisma the memory store uses, so the
 * isolation tests run the real SemanticMemoryStore SQL contract (parameter
 * order of the INSERT and of the vector search) without Postgres.
 *
 * The vector search honours exactly the filters the store sends: organization
 * ($1), owner ($4), trusted provenance ($5), optional type ($6) and expiry.
 * Similarity is a constant, so any row that passes the filters is a hit:
 * isolation can only come from the filters, never from embeddings.
 */

export interface MemoryRow {
  id: string;
  organizationId: string;
  userId: string | null;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  importance: number;
  accessCount: number;
  lastAccessedAt: Date;
  createdAt: Date;
  expiresAt: Date | null;
}

type Where = Record<string, unknown>;

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
    const cond = expected as Record<string, unknown>;
    if ('in' in cond) return (cond.in as unknown[]).includes(actual);
    if ('lt' in cond) return actual instanceof Date && actual < (cond.lt as Date);
    if ('gt' in cond) return actual instanceof Date && actual > (cond.gt as Date);
  }
  if (expected === null) return actual === null || actual === undefined;
  return actual === expected;
}

function matches(row: MemoryRow, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(expected as Where[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (!matchesValue((row as unknown as Record<string, unknown>)[key], expected)) return false;
  }
  return true;
}

export function createInMemoryMemoryDb() {
  const rows: MemoryRow[] = [];
  const organizationSettings = new Map<string, unknown>();

  const prisma = {
    $executeRawUnsafe: async (sql: string, ...p: unknown[]) => {
      if (!sql.includes('INSERT INTO semantic_memories')) return 0;
      rows.push({
        id: p[0] as string,
        organizationId: p[1] as string,
        userId: (p[2] as string | null) ?? null,
        type: p[3] as string,
        content: p[4] as string,
        metadata: JSON.parse(p[6] as string) as Record<string, unknown>,
        importance: p[7] as number,
        accessCount: p[8] as number,
        lastAccessedAt: p[9] as Date,
        expiresAt: (p[10] as Date | null) ?? null,
        createdAt: p[11] as Date,
      });
      return 1;
    },
    $queryRawUnsafe: async (sql: string, ...p: unknown[]) => {
      const [org, , , owner, provenance] = p as [string, number, string, string, string[]];
      // A filter applies only if the SQL actually carries it, as in Postgres.
      const byOrg = sql.includes('organization_id = $1');
      const byOwner = sql.includes('user_id = $4::uuid');
      const byProvenance = sql.includes("metadata->>'provenance' = ANY($5::text[])");
      const typeFilter = sql.includes('type = $6') ? (p[5] as string) : undefined;
      const now = new Date();
      return rows
        .filter(
          (r) =>
            (!byOrg || r.organizationId === org) &&
            (!byOwner || r.userId === owner) &&
            (!byProvenance || provenance.includes(String(r.metadata.provenance))) &&
            (r.expiresAt === null || r.expiresAt > now) &&
            (typeFilter === undefined || r.type === typeFilter)
        )
        .map((r) => ({
          id: r.id,
          organization_id: r.organizationId,
          user_id: r.userId,
          type: r.type,
          content: r.content,
          metadata: r.metadata,
          importance: r.importance,
          access_count: r.accessCount,
          last_accessed_at: r.lastAccessedAt,
          created_at: r.createdAt,
          expires_at: r.expiresAt,
          similarity: 0.95,
        }));
    },
    semanticMemory: {
      updateMany: async () => ({ count: 0 }),
      findMany: async (args: {
        where?: Where;
        orderBy?: { createdAt?: 'asc' | 'desc' };
        take?: number;
        skip?: number;
      }) => {
        let out = rows.filter((r) => matches(r, args.where));
        if (args.orderBy?.createdAt) {
          const dir = args.orderBy.createdAt === 'desc' ? -1 : 1;
          out = [...out].sort((a, b) => dir * (a.createdAt.getTime() - b.createdAt.getTime()));
        }
        const start = args.skip ?? 0;
        return out.slice(start, args.take === undefined ? undefined : start + args.take);
      },
      deleteMany: async (args: { where?: Where }) => {
        let count = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], args.where)) {
            rows.splice(i, 1);
            count++;
          }
        }
        return { count };
      },
    },
    organization: {
      findUnique: async (args: { where: { id: string } }) =>
        organizationSettings.has(args.where.id)
          ? { settings: organizationSettings.get(args.where.id) }
          : { settings: {} },
    },
  };

  return { prisma, rows, organizationSettings };
}
