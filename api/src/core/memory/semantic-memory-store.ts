// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Semantic Memory Store
 *
 * Provides persistent semantic memory for the Collective Intelligence system.
 * Uses embeddings to store and retrieve contextually relevant information.
 *
 * Features:
 * - Vector similarity search for semantic retrieval
 * - Organization-scoped memory isolation
 * - Memory types: episodic (conversations), semantic (knowledge), procedural (patterns)
 * - Automatic memory consolidation and cleanup
 * - Redis cache for hot memories, PostgreSQL for persistence
 *
 * Architecture:
 * - Embeddings generated via provider adapters (OpenAI, Cohere, etc.)
 * - Vectors stored in PostgreSQL with pgvector extension
 * - Similarity search using cosine distance
 */

import { prisma } from '@/database/client';
import type { SemanticMemory } from '@/generated/prisma/index.js';
import { logger } from '@/utils/logger';
import { getRedisClient } from '@/cache/redis-client';
import { nanoid } from 'nanoid';
import type { EmbeddingRequest } from '@/types';
import { isCacheEnabled } from '@/cache/cache-runtime-state';
import { getErrorMessage } from '@/utils/type-guards';
import { isValidMemoryUserId } from './memory-user-id';
import {
  MEMORY_ITEM_MAX_CHARS,
  TRUSTED_MEMORY_PROVENANCE,
  effectiveTtlDays,
  prepareMemoryContent,
  sanitizeMemoryItem,
} from './memory-content-policy';
import { recordMemoryPurged } from './memory-metrics';

const log = logger.child({ component: 'semantic-memory-store' });

/**
 * TM-07 (memory poisoning): memory content is user-derived free text that is
 * re-injected into future prompts as delimited data. Sanitize at the write AND
 * read points so poisoned rows — including legacy rows written before this
 * guard — can never carry structural prompt injection; secrets are redacted on
 * write (memory-content-policy.ts).
 */
function sanitizeMemoryContent(content: unknown): string {
  return sanitizeMemoryItem(content, MEMORY_ITEM_MAX_CHARS);
}

/**
 * Convert Prisma SemanticMemory to MemoryEntry
 * Handles type conversion safely without using 'as unknown as'
 */
/**
 * Safely convert Prisma JsonValue to Record<string, unknown>
 * Uses type guards to ensure type safety without unsafe casts
 */
function safeJsonValueToRecord(value: unknown): Record<string, unknown> {
  if (!value) {
    return {};
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    // Type guard: verify all values are valid
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = val;
    }
    return result;
  }

  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return safeJsonValueToRecord(parsed as Record<string, unknown>);
      }
    } catch {
      // Invalid JSON, return empty object
    }
  }

  return {};
}

function mapPrismaToMemoryEntry(prismaMemory: SemanticMemory, embedding?: number[]): MemoryEntry {
  // Safely extract metadata - Prisma returns JsonValue which could be various types
  const metadata = safeJsonValueToRecord(prismaMemory.metadata);

  return {
    id: prismaMemory.id,
    organizationId: prismaMemory.organizationId,
    userId: prismaMemory.userId ?? undefined,
    type: prismaMemory.type as MemoryType,
    content: sanitizeMemoryContent(prismaMemory.content),
    embedding,
    metadata,
    importance: prismaMemory.importance,
    accessCount: prismaMemory.accessCount,
    lastAccessedAt: prismaMemory.lastAccessedAt,
    createdAt: prismaMemory.createdAt,
    expiresAt: prismaMemory.expiresAt ?? undefined,
  };
}

/**
 * Memory types for categorization
 */
export type MemoryType = 'episodic' | 'semantic' | 'procedural';

/**
 * Memory entry structure
 */
export interface MemoryEntry {
  id: string;
  organizationId: string;
  userId?: string;
  type: MemoryType;
  content: string;
  embedding?: number[];
  metadata: Record<string, unknown>;
  importance: number; // 0-1, higher = more important
  accessCount: number;
  lastAccessedAt: Date;
  createdAt: Date;
  expiresAt?: Date;
}

/**
 * Memory search result
 */
export interface MemorySearchResult {
  entry: MemoryEntry;
  similarity: number; // 0-1, cosine similarity
  relevanceScore: number; // Combined score considering importance and recency
}

/**
 * Memory store options
 */
export interface MemoryStoreOptions {
  embeddingModel?: string;
  embeddingDimensions?: number;
  maxMemoriesPerOrg?: number;
  defaultTTLDays?: number;
  cacheEnabled?: boolean;
}

/**
 * Default configuration
 * Note: embeddingModel is optional - if not specified, will be selected dynamically
 * from available embedding-capable models at runtime
 */
const DEFAULT_OPTIONS: MemoryStoreOptions = {
  embeddingDimensions: 1536,
  // 10M memories/org (was 10k). The cap only bites at consolidate() (reflection
  // job trims the excess by lowest importance) — recall stays fast regardless
  // because search is pgvector similarity-ordered, not a table scan. Override
  // via SEMANTIC_MEMORY_MAX_PER_ORG or the constructor option.
  maxMemoriesPerOrg: Number(process.env.SEMANTIC_MEMORY_MAX_PER_ORG) || 10_000_000,
  // TTL defaults to MEMORY_RETENTION_DAYS (memory-content-policy.ts).
  cacheEnabled: true,
};

/**
 * Semantic Memory Store
 */
export class SemanticMemoryStore {
  private options: MemoryStoreOptions;
  private embeddingCache: Map<string, number[]> = new Map();
  /** Embedder circuit: timestamp until which provider embedding calls are skipped. */
  private embedderCooldownUntil = 0;

  constructor(options: Partial<MemoryStoreOptions> = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  /**
   * Store a new memory entry
   */
  async store(params: {
    organizationId: string;
    userId?: string;
    type: MemoryType;
    content: string;
    metadata?: Record<string, unknown>;
    importance?: number;
    ttlDays?: number;
  }): Promise<MemoryEntry> {
    const { organizationId, userId, type, content, metadata = {}, importance = 0.5 } = params;

    // Every memory belongs to one end user; a row without an owner could only
    // ever be shared across the organization.
    if (!isValidMemoryUserId(userId)) {
      throw new Error('Memory requires an owning end user');
    }

    const id = `mem_${nanoid(24)}`;
    const now = new Date();
    // Never beyond the retention window (MEMORY_RETENTION_DAYS).
    const ttlDays = effectiveTtlDays(params.ttlDays ?? this.options.defaultTTLDays);
    const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);

    log.debug({ id, organizationId, type }, 'Storing new memory');

    // TM-07: redact secrets and sanitize BEFORE embedding/persisting so
    // poisoned or sensitive content never reaches the DB (or a prompt) intact.
    const safeContent = prepareMemoryContent(content);
    if (!safeContent) {
      throw new Error('Memory content is empty after redaction');
    }

    // Generate embedding for the content
    const embedding = await this.generateEmbedding(safeContent);

    // Store in database using raw SQL for pgvector
    // Note: embedding is stored separately due to pgvector type
    // Convert metadata to JSON string for Prisma
    const metadataJson = metadata ? JSON.stringify(metadata) : '{}';

    await prisma.$executeRawUnsafe(
      `INSERT INTO semantic_memories 
       (id, organization_id, user_id, type, content, embedding, metadata, importance, access_count, last_accessed_at, expires_at, created_at)
       VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6::vector, $7::jsonb, $8, $9, $10, $11, $12)`,
      id,
      organizationId,
      userId,
      type,
      safeContent,
      `[${embedding.join(',')}]`,
      metadataJson,
      importance,
      0,
      now,
      expiresAt,
      now
    );

    const memory: MemoryEntry = {
      id,
      organizationId,
      userId,
      type,
      content: safeContent,
      embedding,
      metadata,
      importance,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      expiresAt,
    };

    // Cache in Redis for fast access
    if (this.options.cacheEnabled && isCacheEnabled()) {
      await this.cacheMemory(memory);
    }

    log.info({ id, organizationId, type }, 'Memory stored successfully');

    return memory;
  }

  /**
   * Search for relevant memories using semantic similarity
   */
  async search(params: {
    organizationId: string;
    query: string;
    type?: MemoryType;
    userId?: string;
    limit?: number;
    minSimilarity?: number;
  }): Promise<MemorySearchResult[]> {
    const { organizationId, query, type, userId, limit = 10, minSimilarity = 0.7 } = params;

    // S0-09: memories are owned by one user. Without a valid user id there is
    // no partition to search, so return nothing rather than the whole org.
    if (!isValidMemoryUserId(userId)) {
      log.debug({ organizationId, type }, 'Memory search skipped: no valid user scope');
      return [];
    }

    log.debug({ organizationId, type, limit }, 'Searching memories');

    // Generate embedding for query
    const queryEmbedding = await this.generateEmbedding(query);

    // Search using cosine similarity
    // Note: This uses raw SQL for pgvector operations
    const results = await this.vectorSearch(
      organizationId,
      queryEmbedding,
      type,
      userId,
      limit,
      minSimilarity
    );

    // Update access counts for returned memories
    await this.updateAccessCounts(results.map((r) => r.entry.id));

    log.info({ organizationId, resultCount: results.length, type }, 'Memory search completed');

    return results;
  }

  /**
   * Get memory by ID
   */
  async get(id: string, organizationId: string): Promise<MemoryEntry | null> {
    // Try cache first
    if (this.options.cacheEnabled && isCacheEnabled()) {
      const cached = await this.getCachedMemory(id);
      if (cached && cached.organizationId === organizationId) {
        return cached;
      }
    }

    const memory = await prisma.semanticMemory.findFirst({
      where: { id, organizationId },
    });

    if (!memory) {
      return null;
    }

    // Update access count
    await this.updateAccessCounts([id]);

    // Convert Prisma type to MemoryEntry type safely
    // Note: We don't have the embedding here as it's stored separately
    // If embedding is needed, we'd need to fetch it separately or include it in the query
    return mapPrismaToMemoryEntry(memory);
  }

  /**
   * Update memory importance based on usage patterns
   */
  async updateImportance(id: string, newImportance: number): Promise<void> {
    await prisma.semanticMemory.update({
      where: { id },
      data: { importance: Math.max(0, Math.min(1, newImportance)) },
    });

    // Invalidate cache
    if (this.options.cacheEnabled && isCacheEnabled()) {
      await this.invalidateCache(id);
    }
  }

  /**
   * Delete a memory
   */
  async delete(id: string, organizationId: string): Promise<boolean> {
    const result = await prisma.semanticMemory.deleteMany({
      where: { id, organizationId },
    });

    if (result.count > 0) {
      if (this.options.cacheEnabled) {
        await this.invalidateCache(id);
      }
      log.info({ id }, 'Memory deleted');
      return true;
    }

    return false;
  }

  /**
   * One end user's memories, newest first (right of access). Never another
   * user's rows; nothing without a valid owner.
   */
  async listForSubject(params: {
    organizationId: string;
    userId: string;
    limit?: number;
    offset?: number;
  }): Promise<MemoryEntry[]> {
    const { organizationId, userId } = params;
    if (!organizationId || !isValidMemoryUserId(userId)) return [];
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);
    const rows = await prisma.semanticMemory.findMany({
      where: {
        organizationId,
        userId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    });
    return rows.map((row) => mapPrismaToMemoryEntry(row));
  }

  /** Delete one memory of one end user. False when it is not theirs or absent. */
  async deleteForSubject(id: string, organizationId: string, userId: string): Promise<boolean> {
    if (!organizationId || !isValidMemoryUserId(userId)) return false;
    const result = await prisma.semanticMemory.deleteMany({
      where: { id, organizationId, userId },
    });
    if (result.count > 0) {
      await this.invalidateCache(id);
      recordMemoryPurged('user_request', result.count);
      return true;
    }
    return false;
  }

  /** Delete every memory of one end user (right of erasure). Returns the count. */
  async deleteAllForSubject(organizationId: string, userId: string): Promise<number> {
    if (!organizationId || !isValidMemoryUserId(userId)) return 0;
    const ids = await prisma.semanticMemory.findMany({
      where: { organizationId, userId },
      select: { id: true },
    });
    if (ids.length === 0) return 0;
    const result = await prisma.semanticMemory.deleteMany({
      where: { organizationId, userId },
    });
    for (const { id } of ids) {
      await this.invalidateCache(id);
    }
    recordMemoryPurged('user_request', result.count);
    log.info({ organizationId, deleted: result.count }, 'End-user memories deleted');
    return result.count;
  }

  /** Keep at most `maxEntries` rows for one end user, dropping the oldest. */
  async enforceSubjectCap(organizationId: string, userId: string, maxEntries: number): Promise<number> {
    if (!organizationId || !isValidMemoryUserId(userId) || maxEntries < 1) return 0;
    const excess = await prisma.semanticMemory.findMany({
      where: { organizationId, userId },
      orderBy: { createdAt: 'desc' },
      skip: maxEntries,
      select: { id: true },
    });
    if (excess.length === 0) return 0;
    const result = await prisma.semanticMemory.deleteMany({
      where: { id: { in: excess.map((m) => m.id) }, organizationId, userId },
    });
    for (const { id } of excess) {
      await this.invalidateCache(id);
    }
    recordMemoryPurged('over_cap', result.count);
    return result.count;
  }

  /**
   * Retention purge across all organizations: rows past their TTL, and any
   * row older than the retention window whatever its TTL (legacy rows had
   * none or a longer one).
   */
  async purgeExpired(retentionDays: number, now: Date = new Date()): Promise<{
    expired: number;
    retention: number;
  }> {
    const expired = await prisma.semanticMemory.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const retention = await prisma.semanticMemory.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    recordMemoryPurged('expired', expired.count);
    recordMemoryPurged('retention', retention.count);
    return { expired: expired.count, retention: retention.count };
  }

  /**
   * Consolidate memories (merge similar, prune old)
   */
  async consolidate(organizationId: string): Promise<{
    merged: number;
    pruned: number;
  }> {
    log.info({ organizationId }, 'Starting memory consolidation');

    let merged = 0;
    let pruned = 0;

    // Prune expired memories
    const pruneResult = await prisma.semanticMemory.deleteMany({
      where: {
        organizationId,
        expiresAt: { lt: new Date() },
      },
    });
    pruned = pruneResult.count;

    // Prune low-importance, rarely-accessed memories if over limit
    const count = await prisma.semanticMemory.count({
      where: { organizationId },
    });

    if (count > (this.options.maxMemoriesPerOrg || 10000)) {
      const excess = count - (this.options.maxMemoriesPerOrg || 10000);

      // Delete lowest importance memories
      const toDelete = await prisma.semanticMemory.findMany({
        where: { organizationId },
        orderBy: [{ importance: 'asc' }, { accessCount: 'asc' }, { lastAccessedAt: 'asc' }],
        take: excess,
        select: { id: true },
      });

      if (toDelete.length > 0) {
        await prisma.semanticMemory.deleteMany({
          where: { id: { in: toDelete.map((m) => m.id) } },
        });
        pruned += toDelete.length;
      }
    }

    log.info({ organizationId, merged, pruned }, 'Memory consolidation completed');

    return { merged, pruned };
  }

  /**
   * Get memory statistics for an organization
   */
  async getStats(organizationId: string): Promise<{
    total: number;
    byType: Record<MemoryType, number>;
    avgImportance: number;
    avgAccessCount: number;
    oldestMemory: Date | null;
    newestMemory: Date | null;
  }> {
    const [total, episodic, semantic, procedural, stats] = await Promise.all([
      prisma.semanticMemory.count({ where: { organizationId } }),
      prisma.semanticMemory.count({ where: { organizationId, type: 'episodic' } }),
      prisma.semanticMemory.count({ where: { organizationId, type: 'semantic' } }),
      prisma.semanticMemory.count({ where: { organizationId, type: 'procedural' } }),
      prisma.semanticMemory.aggregate({
        where: { organizationId },
        _avg: { importance: true, accessCount: true },
        _min: { createdAt: true },
        _max: { createdAt: true },
      }),
    ]);

    return {
      total,
      byType: { episodic, semantic, procedural },
      avgImportance: stats._avg.importance || 0,
      avgAccessCount: stats._avg.accessCount || 0,
      oldestMemory: stats._min.createdAt,
      newestMemory: stats._max.createdAt,
    };
  }

  /**
   * Generate embedding for text content
   */
  private async generateEmbedding(text: string): Promise<number[]> {
    // Check cache first
    const cacheKey = this.getEmbeddingCacheKey(text);
    const cached = this.embeddingCache.get(cacheKey);
    if (cached) {
      return this.normalizeEmbeddingDimensions(cached);
    }

    // Embedder circuit (P0.8, 2026-08-18): live prod evidence showed every
    // memory-enabled request re-attempting the SAME dead embedder chain
    // (deepinfra 402 no-balance → 864ms + HALF_OPEN probe, huggingface 404
    // ~350ms ×N) on the first-token path. Quarantine-class failures do not
    // self-correct within a request budget, so open a short local circuit:
    // skip all provider work until the cooldown expires. Search then falls
    // through to the zero-vector fallback (similarity ≈ 0, no results) at
    // ~0ms instead of burning seconds.
    const now = Date.now();
    if (this.embedderCooldownUntil && now < this.embedderCooldownUntil) {
      return this.zeroEmbedding();
    }

    try {
      const { getProviderRegistry } = await import('@/providers/provider-registry.js');
      const registry = getProviderRegistry();

      // Find an embedding-capable model
      const allModels = await registry.getAllModels();
      const embeddingModel = allModels.find(
        (m) => m.capabilities?.includes('embeddings') || m.id.includes('embedding')
      );

      if (!embeddingModel) {
        throw new Error('No embedding-capable model available');
      }

      const result = await registry.findModel(embeddingModel.id);
      if (!result) {
        throw new Error('Embedding model not found in registry');
      }

      const request: EmbeddingRequest = {
        model: embeddingModel.id,
        input: text,
      };

      const response = await result.adapter.generateEmbeddings(request);
      const embedding = response.data[0]?.embedding;

      if (!embedding) {
        throw new Error('No embedding returned');
      }

      const normalizedEmbedding = this.normalizeEmbeddingDimensions(embedding);

      // Cache the embedding
      this.embeddingCache.set(cacheKey, normalizedEmbedding);

      // Limit cache size
      if (this.embeddingCache.size > 1000) {
        const firstKey = this.embeddingCache.keys().next().value;
        if (firstKey) this.embeddingCache.delete(firstKey);
      }

      return normalizedEmbedding;
    } catch (error) {
      log.error({ error: getErrorMessage(error) }, 'Failed to generate embedding');
      // Open the embedder circuit: quarantine-class failures (401/402/403/404,
      // circuit breaker, no balance) repeat identically on the next call, so
      // stop paying for them on every request. P0.8 follow-up (2026-08-18):
      // prod waterfall showed memory lookups taking 8.6-8.9s on multi-turn
      // requests — the failing chain was timeouts/network errors, which the
      // original 40x-only regex missed, so EVERY request re-paid the full
      // embedder resolution + timeout chain. Any failure now opens the
      // circuit: quarantine-class for the full window, anything else
      // (timeouts, aborts, 5xx, network) for the fallback window — a
      // transient error costs at most one retry per window instead of one
      // per request.
      const message = getErrorMessage(error);
      const quarantineClass = /HTTP 40[1244]|circuit breaker|no balance|not found|permission|unauthorized/i.test(message);
      const windowMs = quarantineClass
        ? Number(process.env.MEMORY_EMBEDDER_COOLDOWN_MS) || 60_000
        : Number(process.env.MEMORY_EMBEDDER_COOLDOWN_FALLBACK_MS) || 30_000;
      this.embedderCooldownUntil = now + windowMs;
      return this.zeroEmbedding();
    }
  }

  private zeroEmbedding(): number[] {
    return Array.from({ length: this.options.embeddingDimensions || 1536 }, (): number => 0);
  }

  /**
   * Ensure embeddings match configured pgvector dimensions.
   * Some providers/adapters return shorter vectors in deterministic test mode.
   */
  private normalizeEmbeddingDimensions(embedding: number[]): number[] {
    const targetDimensions = this.options.embeddingDimensions || 1536;

    if (embedding.length === targetDimensions) {
      return embedding;
    }

    if (embedding.length > targetDimensions) {
      log.warn(
        { from: embedding.length, to: targetDimensions },
        'Embedding dimensions exceed configured size, truncating'
      );
      return embedding.slice(0, targetDimensions);
    }

    log.warn(
      { from: embedding.length, to: targetDimensions },
      'Embedding dimensions below configured size, zero-padding'
    );
    const padding = Array.from({ length: targetDimensions - embedding.length }, (): number => 0);
    return [...embedding, ...padding];
  }

  /**
   * Perform vector similarity search
   */
  private async vectorSearch(
    organizationId: string,
    queryEmbedding: number[],
    type: MemoryType | undefined,
    userId: string,
    limit: number,
    minSimilarity: number
  ): Promise<MemorySearchResult[]> {
    // Use raw SQL for pgvector cosine similarity search
    // Note: This requires pgvector extension to be installed

    try {
      const embeddingStr = `[${queryEmbedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;

      // S0-09: strictly the requesting user's own rows; rows without an owner
      // (user_id NULL) are no longer visible to the whole organization.
      // Only rows from a trusted origin (the end user's own turns or the
      // client memory API). Rows written by older code stored model answers
      // and are never re-injected.
      const params: unknown[] = [
        organizationId,
        minSimilarity,
        embeddingStr,
        userId,
        [...TRUSTED_MEMORY_PROVENANCE],
      ];
      const conditions: string[] = [
        'organization_id = $1',
        '(expires_at IS NULL OR expires_at > NOW())',
        '1 - (embedding <=> $3::vector) >= $2',
        'user_id = $4::uuid',
        "metadata->>'provenance' = ANY($5::text[])",
      ];

      let paramIndex = 6;

      // Add type filter with parameterized query to prevent SQL injection
      if (type) {
        // Validate type is one of the allowed MemoryType values
        const allowedTypes: MemoryType[] = ['episodic', 'semantic', 'procedural'];
        if (allowedTypes.includes(type)) {
          conditions.push(`type = $${paramIndex}`);
          params.push(type);
          paramIndex++;
        }
      }

      // Add limit parameter (always use parameterized query)
      params.push(limit);
      const limitParamIndex = paramIndex;

      // Build query string with parameterized placeholders
      const query = `SELECT 
          id,
          organization_id,
          user_id,
          type,
          content,
          metadata,
          importance,
          access_count,
          last_accessed_at,
          created_at,
          expires_at,
          1 - (embedding <=> $3::vector) as similarity
        FROM semantic_memories
        WHERE ${conditions.join(' AND ')}
        ORDER BY similarity DESC
        LIMIT $${limitParamIndex}`;

      const results = await prisma.$queryRawUnsafe<
        Array<{
          id: string;
          organization_id: string;
          user_id: string | null;
          type: string;
          content: string;
          metadata: unknown;
          importance: number;
          access_count: number;
          last_accessed_at: Date;
          created_at: Date;
          expires_at: Date | null;
          similarity: number;
        }>
      >(query, ...params);

      return results.map((row) => {
        const entry: MemoryEntry = {
          id: row.id,
          organizationId: row.organization_id,
          userId: row.user_id || undefined,
          type: row.type as MemoryType,
          content: sanitizeMemoryContent(row.content),
          metadata: row.metadata as Record<string, unknown>,
          importance: row.importance,
          accessCount: row.access_count,
          lastAccessedAt: row.last_accessed_at,
          createdAt: row.created_at,
          expiresAt: row.expires_at || undefined,
        };

        // Calculate relevance score (combines similarity, importance, and recency)
        const recencyScore = this.calculateRecencyScore(entry.lastAccessedAt);
        const relevanceScore = row.similarity * 0.6 + entry.importance * 0.25 + recencyScore * 0.15;

        return {
          entry,
          similarity: row.similarity,
          relevanceScore,
        };
      });
    } catch (error) {
      log.error(
        { error: getErrorMessage(error), organizationId },
        'Vector search failed - pgvector may not be installed'
      );

      // Fallback: Return empty results
      return [];
    }
  }

  /**
   * Calculate recency score (0-1, higher = more recent)
   */
  private calculateRecencyScore(lastAccessed: Date): number {
    const now = Date.now();
    const accessTime = lastAccessed.getTime();
    const daysSinceAccess = (now - accessTime) / (24 * 60 * 60 * 1000);

    // Exponential decay: halves every 7 days
    return Math.exp(-daysSinceAccess / 7);
  }

  /**
   * Update access counts for memories
   */
  private async updateAccessCounts(ids: string[]): Promise<void> {
    if (ids.length === 0) return;

    await prisma.semanticMemory.updateMany({
      where: { id: { in: ids } },
      data: {
        accessCount: { increment: 1 },
        lastAccessedAt: new Date(),
      },
    });
  }

  /**
   * Cache memory in Redis
   */
  private async cacheMemory(memory: MemoryEntry): Promise<void> {
    try {
      const redis = getRedisClient();
      const cacheKey = `memory:${memory.id}`;
      const ttl = 3600; // 1 hour cache

      await redis.setex(cacheKey, ttl, JSON.stringify(memory));
    } catch (error) {
      log.warn({ error: getErrorMessage(error) }, 'Failed to cache memory');
    }
  }

  /**
   * Get cached memory from Redis
   */
  private async getCachedMemory(id: string): Promise<MemoryEntry | null> {
    try {
      const redis = getRedisClient();
      const cacheKey = `memory:${id}`;
      const cached = await redis.get(cacheKey);

      if (cached) {
        // JSON.parse returns `unknown` — single direct cast to MemoryEntry
        // (cache writer wrote a MemoryEntry, so the shape is guaranteed at
        // the boundary). If it ever drifts, downstream callers get a
        // typed runtime error instead of an `any`-cascade.
        return JSON.parse(cached) as MemoryEntry;
      }
    } catch (error) {
      log.warn({ error: getErrorMessage(error) }, 'Failed to get cached memory');
    }
    return null;
  }

  /**
   * Invalidate cache for a memory
   */
  private async invalidateCache(id: string): Promise<void> {
    try {
      const redis = getRedisClient();
      await redis.del(`memory:${id}`);
    } catch (error) {
      log.warn({ error: getErrorMessage(error) }, 'Failed to invalidate memory cache');
    }
  }

  /**
   * Get cache key for embedding
   */
  private getEmbeddingCacheKey(text: string): string {
    // Simple hash of the first 100 chars
    return text.substring(0, 100).replace(/\s+/g, '_');
  }
}

/**
 * Singleton instance
 */
let memoryStoreInstance: SemanticMemoryStore | null = null;

/**
 * Get memory store instance
 */
export function getSemanticMemoryStore(): SemanticMemoryStore {
  if (!memoryStoreInstance) {
    memoryStoreInstance = new SemanticMemoryStore();
  }
  return memoryStoreInstance;
}
