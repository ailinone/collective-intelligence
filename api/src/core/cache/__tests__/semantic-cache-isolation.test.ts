// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-09: the semantic cache must never serve one caller's response to another.
 *
 * Uses an in-memory stand-in for semantic_cache_entries that applies the same
 * WHERE clauses the service sends (organization_id + request_hash for the
 * exact path; organization_id + strategy_key + cosine ranking for the ANN
 * path), so these tests exercise real store -> lookup round trips rather than
 * SQL text. No real Postgres/pgvector.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SemanticCache, computeSemanticCacheKey, isSemanticCacheEligible } from '../semantic-cache';
import type { ChatRequest, ChatResponse } from '@/types';

interface Row {
  id: string;
  organization_id: string;
  request_hash: string;
  strategy_key: string;
  model: string;
  embedding: number[] | null;
  original_request: string;
  response: ChatResponse;
  hit_count: number;
  tokens_saved: number;
  cost_saved_usd: string;
  created_at: Date;
  expires_at: Date;
}

function parseVector(literal: string): number[] {
  return literal.slice(1, -1).split(',').map(Number);
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

class FakeCachePool {
  rows: Row[] = [];

  async query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    if (sql.includes('INSERT INTO semantic_cache_entries')) {
      const p = params as [
        string,
        string,
        string,
        string,
        string,
        string | null,
        string | null,
        string,
        string,
        number,
        number,
        Date,
        Date,
      ];
      this.rows.push({
        id: p[0],
        organization_id: p[1],
        request_hash: p[2],
        strategy_key: p[3],
        model: p[4],
        embedding: p[5] === null ? null : parseVector(p[5]),
        original_request: p[7],
        response: JSON.parse(p[8]) as ChatResponse,
        tokens_saved: p[9],
        cost_saved_usd: String(p[10]),
        hit_count: 0,
        created_at: p[11],
        expires_at: p[12],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('request_hash = $2')) {
      const [org, hash] = params as [string, string];
      const rows = this.rows.filter((r) => r.organization_id === org && r.request_hash === hash);
      return { rows: rows.slice(0, 1), rowCount: rows.length };
    }
    if (sql.includes('embedding <=> $1::vector')) {
      const [vec, org, partition] = params as [string, string, string];
      const query = parseVector(vec);
      const rows = this.rows
        .filter(
          (r) => r.organization_id === org && r.strategy_key === partition && r.embedding !== null
        )
        .map((r) => ({ ...r, score: cosine(query, r.embedding as number[]) }))
        .sort((a, b) => b.score - a.score);
      return { rows: rows.slice(0, 1), rowCount: rows.length };
    }
    throw new Error(`unexpected SQL in fake pool: ${sql}`);
  }
}

/** Deterministic text embedder: distinct texts give (near-)orthogonal vectors. */
const hashingEmbedder = {
  id: 'fake-hash@384',
  async embed(text: string) {
    const vector: number[] = [];
    let block = createHash('sha256').update(text).digest();
    while (vector.length < 384) {
      for (const byte of block) {
        if (vector.length < 384) vector.push(byte / 255 - 0.5);
      }
      block = createHash('sha256').update(block).digest();
    }
    return { vector };
  },
  async embedBatch() {
    return [];
  },
};

/** Worst case: every text embeds identically (similarity 1.0 for everything). */
const constantEmbedder = {
  id: 'fake-constant@384',
  async embed() {
    return { vector: new Array<number>(384).fill(0.1) };
  },
  async embedBatch() {
    return [];
  },
};

const ORG_1 = '00000000-0000-4000-8000-000000000001';
const ORG_2 = '00000000-0000-4000-8000-000000000002';
const USER_A = '00000000-0000-4000-8000-00000000000a';
const USER_B = '00000000-0000-4000-8000-00000000000b';

function response(text: string): ChatResponse {
  return {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  };
}

function chat(question: string, extra: Partial<ChatRequest> = {}): ChatRequest {
  return { model: 'auto', messages: [{ role: 'user', content: question }], ...extra };
}

describe('SemanticCache — S0-09 isolation', () => {
  let pool: FakeCachePool;

  beforeEach(() => {
    pool = new FakeCachePool();
    delete process.env.SEMANTIC_CACHE_SIMILARITY_ENABLED;
  });

  afterEach(() => {
    delete process.env.SEMANTIC_CACHE_SIMILARITY_ENABLED;
  });

  it('never serves user A’s cached response to user B of the same organization (exact path)', async () => {
    const cache = new SemanticCache({}, pool as never, hashingEmbedder as never);
    const request = chat('What is the status of my order?');

    await cache.store({ request, organizationId: ORG_1, userId: USER_A, response: response('A') });

    const forB = await cache.lookup({ request, organizationId: ORG_1, userId: USER_B });
    expect(forB).toBeNull();

    const forA = await cache.lookup({ request, organizationId: ORG_1, userId: USER_A });
    expect(forA?.isExactMatch).toBe(true);
    expect(forA?.entry.response.choices[0].message?.content).toBe('A');
  });

  it('partitions by API key and by anonymous visitor under the same user/org', async () => {
    const cache = new SemanticCache({}, pool as never, hashingEmbedder as never);
    const base = chat('Summarize our last conversation');
    const keyOne = { ...base, ailin_session_scope: { apiKeyId: 'key-1' } };
    const keyTwo = { ...base, ailin_session_scope: { apiKeyId: 'key-2' } };
    const visitorOne = {
      ...base,
      ailin_anonymous_context: { apiKeyId: 'g', visitorFingerprint: 'v1' },
    };
    const visitorTwo = {
      ...base,
      ailin_anonymous_context: { apiKeyId: 'g', visitorFingerprint: 'v2' },
    };

    await cache.store({
      request: keyOne,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('k1'),
    });
    await cache.store({
      request: visitorOne,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('v1'),
    });

    expect(
      await cache.lookup({ request: keyTwo, organizationId: ORG_1, userId: USER_A })
    ).toBeNull();
    expect(
      await cache.lookup({ request: visitorTwo, organizationId: ORG_1, userId: USER_A })
    ).toBeNull();
  });

  it('never crosses organizations, even with identical request and user (negative test)', async () => {
    const cache = new SemanticCache(
      { exactMatchOnly: false },
      pool as never,
      constantEmbedder as never
    );
    const request = chat('What is our revenue?');
    await cache.store({
      request,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('org1'),
    });

    expect(await cache.lookup({ request, organizationId: ORG_2, userId: USER_A })).toBeNull();
  });

  it('similarity path is OFF by default: a paraphrase never hits, even with identical embeddings', async () => {
    const cache = new SemanticCache({}, pool as never, constantEmbedder as never);
    await cache.store({
      request: chat('What is the capital of France?'),
      organizationId: ORG_1,
      userId: USER_A,
      response: response('Paris'),
    });
    const hit = await cache.lookup({
      request: chat('Tell me the capital city of France'),
      organizationId: ORG_1,
      userId: USER_A,
    });
    expect(hit).toBeNull();
  });

  it('SEMANTIC_CACHE_SIMILARITY_ENABLED=true turns the similarity path on (same caller, same context)', async () => {
    process.env.SEMANTIC_CACHE_SIMILARITY_ENABLED = 'true';
    const cache = new SemanticCache({}, pool as never, constantEmbedder as never);
    await cache.store({
      request: chat('What is the capital of France?'),
      organizationId: ORG_1,
      userId: USER_A,
      response: response('Paris'),
    });
    const hit = await cache.lookup({
      request: chat('Tell me the capital city of France'),
      organizationId: ORG_1,
      userId: USER_A,
    });
    expect(hit?.isExactMatch).toBe(false);
  });

  it('a long system prompt no longer makes different questions collide (no truncated embedding)', async () => {
    const cache = new SemanticCache(
      { exactMatchOnly: false },
      pool as never,
      hashingEmbedder as never
    );
    const system = { role: 'system' as const, content: 'You are a support agent. '.repeat(120) };
    const first: ChatRequest = {
      model: 'auto',
      messages: [system, { role: 'user', content: 'Cancel my subscription now' }],
    };
    const second: ChatRequest = {
      model: 'auto',
      messages: [system, { role: 'user', content: 'What is my account balance?' }],
    };
    await cache.store({
      request: first,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('cancelled'),
    });

    expect(
      await cache.lookup({ request: second, organizationId: ORG_1, userId: USER_A })
    ).toBeNull();
  });

  it('similarity only matches within the same model, tools, response format and history', async () => {
    const cache = new SemanticCache(
      { exactMatchOnly: false },
      pool as never,
      constantEmbedder as never
    );
    const stored = chat('Explain the invoice');
    await cache.store({
      request: stored,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('x'),
    });

    const variants: ChatRequest[] = [
      chat('Explain the invoice please', { model: 'other-model' }),
      chat('Explain the invoice please', { response_format: { type: 'json_object' } }),
      chat('Explain the invoice please', { temperature: 1.2 }),
      chat('Explain the invoice please', { ailin_constraints: { excludedProviders: ['openai'] } }),
      {
        model: 'auto',
        messages: [
          { role: 'user', content: 'earlier turn' },
          { role: 'assistant', content: 'earlier answer' },
          { role: 'user', content: 'Explain the invoice please' },
        ],
      },
    ];
    for (const request of variants) {
      expect(await cache.lookup({ request, organizationId: ORG_1, userId: USER_A })).toBeNull();
    }
    // Control: same partition, paraphrased question -> similarity hit.
    const control = await cache.lookup({
      request: chat('Explain the invoice please'),
      organizationId: ORG_1,
      userId: USER_A,
    });
    expect(control).not.toBeNull();
  });

  it('a precomputed key is used verbatim: later mutation of the request does not change it', async () => {
    const cache = new SemanticCache({}, pool as never, hashingEmbedder as never);
    const request = chat('Stable question');
    const key = computeSemanticCacheKey({ request, organizationId: ORG_1, userId: USER_A });
    request.strategy = 'single';
    request.messages.unshift({ role: 'system', content: 'engine-injected prompt' });

    await cache.store({
      request,
      key,
      organizationId: ORG_1,
      userId: USER_A,
      response: response('s'),
    });
    const original = chat('Stable question');
    const hit = await cache.lookup({ request: original, organizationId: ORG_1, userId: USER_A });
    expect(hit?.isExactMatch).toBe(true);
  });
});

describe('computeSemanticCacheKey', () => {
  it('uses SHA-256 for the exact key and differs per user', () => {
    const request = chat('q');
    const a = computeSemanticCacheKey({ request, organizationId: ORG_1, userId: USER_A });
    const b = computeSemanticCacheKey({ request, organizationId: ORG_1, userId: USER_B });
    expect(a.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.requestHash).not.toBe(b.requestHash);
    expect(a.partitionKey).not.toBe(b.partitionKey);
  });

  it('end users behind the same API key and owner get separate partitions (subject or raw `user`)', () => {
    const base = { ...chat('q'), ailin_session_scope: { apiKeyId: 'key-shared' } } as ChatRequest;
    const key = (extra: Partial<ChatRequest>) =>
      computeSemanticCacheKey({ request: { ...base, ...extra }, organizationId: ORG_1, userId: USER_A });

    const subjectA = key({ ailin_end_user: { subjectId: 'a'.repeat(8), source: 'end_user_field' } });
    const subjectB = key({ ailin_end_user: { subjectId: 'b'.repeat(8), source: 'end_user_field' } });
    expect(subjectA.requestHash).not.toBe(subjectB.requestHash);
    expect(subjectA.partitionKey).not.toBe(subjectB.partitionKey);

    // No subject derived (e.g. memory opted out): the raw field still partitions.
    expect(key({ user: 'alice' }).requestHash).not.toBe(key({ user: 'bob' }).requestHash);
    expect(key({ user: 'alice' }).requestHash).not.toBe(key({}).requestHash);
    expect(JSON.stringify(key({ user: 'alice' }))).not.toContain('alice');
  });

  it('does not embed a final user turn that would need truncation, nor non-text content', () => {
    const long = computeSemanticCacheKey({
      request: chat('x'.repeat(2001)),
      organizationId: ORG_1,
    });
    expect(long.embeddingText).toBeNull();

    const image = computeSemanticCacheKey({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              { type: 'image_url', image_url: { url: 'https://example.invalid/a.png' } },
            ],
          },
        ],
      },
      organizationId: ORG_1,
    });
    expect(image.embeddingText).toBeNull();
  });
});

describe('isSemanticCacheEligible', () => {
  it('rejects requests enriched by tools, tool results, RAG or web search', () => {
    expect(isSemanticCacheEligible(chat('q'))).toBe(true);
    expect(isSemanticCacheEligible(chat('q', { tool_choice: 'none' }))).toBe(true);
    expect(
      isSemanticCacheEligible(
        chat('q', { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] })
      )
    ).toBe(false);
    expect(isSemanticCacheEligible(chat('q', { tool_choice: 'auto' }))).toBe(false);
    expect(isSemanticCacheEligible(chat('q', { rag_config: { vector_store_ids: ['vs'] } }))).toBe(
      false
    );
    expect(isSemanticCacheEligible(chat('q', { webSearch: true }))).toBe(false);
    expect(
      isSemanticCacheEligible({
        model: 'auto',
        messages: [
          { role: 'user', content: 'q' },
          { role: 'tool', content: 'private tool output', tool_call_id: 't1' },
          { role: 'user', content: 'and?' },
        ],
      })
    ).toBe(false);
  });
});
