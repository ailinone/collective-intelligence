// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Rate-limit IDENTITY comes ONLY from validated authentication.
 *
 * The IP bucket is aggressive by design (capacity ~100, refill 1 token/sec) and
 * is the anti-DoS floor for the UNAUTHENTICATED surface. It yields (is skipped)
 * once a request carries an authenticated identifier, because the per-key /
 * per-user / per-org tiers already isolate authenticated clients (smoke v3:
 * 240 requests at 1.2s pacing produced 0x 429 vs v2's 114x 429 when every
 * authenticated request also debited the shared IP bucket).
 *
 * THE DEFECT THIS FILE PINS SHUT
 * ------------------------------
 * `getIdentifiers` used to take `apiKey` / `userId` / `organizationId` from the
 * RAW `x-api-key`, `x-user-id` and `x-organization-id` request headers whenever
 * validated auth had not populated the request (every PUBLIC route, e.g.
 * `/v1/auth/login`, where auth never runs). Because "an identifier is present"
 * disabled the IP tier, a client that sent a fresh random header value on every
 * request got a fresh, full bucket every time and was never limited at all
 * (measured against a real Redis: 500/500 allowed vs ~100 of 160 for the real
 * IP tier). The same raw `x-organization-id` also let an anonymous caller
 * debit a VICTIM tenant's organization bucket.
 *
 * Contract under test:
 *   - validated api key (`request.apiKey.id`, set by the auth hook)  -> api-key
 *     tier consumed, IP tier skipped.
 *   - validated user (`request.userId` / `tenantContext.userId`)      -> user
 *     tier consumed, IP tier skipped.
 *   - NO validated identity                                          -> IP tier
 *     consumed, whatever `x-api-key` / `x-user-id` / `x-organization-id` /
 *     `?organizationId=` say; a raw header never creates or selects a bucket.
 *   - the whitelist matches the real SOCKET PEER, never the client-controlled
 *     X-Forwarded-For-derived `request.ip`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';

const mocks = vi.hoisted(() => ({
  consumeWithStatsMock: vi.fn(),
  getBucketMock: vi.fn(),
  getRetryAfterMock: vi.fn(),
  getDefaultConfigMock: vi.fn(),
  resolveEffectiveTierConfigForHotPathMock: vi.fn(),
}));

vi.mock('@/core/resilience/token-bucket-limiter', () => ({
  tokenBucketManager: {
    getBucket: mocks.getBucketMock,
    getDefaultConfig: mocks.getDefaultConfigMock,
    getRetryAfter: mocks.getRetryAfterMock,
    getAllStats: () => Promise.resolve([]),
  },
  // Passthrough stub: this file doesn't assert on the logged identifier
  // representation, only on rate-limit/bypass behavior.
  safeLogIdentifier: (_scope: string, identifier: string) => identifier,
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    }),
  },
}));

vi.mock('@/config/multi-tenancy-config', () => ({
  resolveEffectiveTierConfigForHotPath: mocks.resolveEffectiveTierConfigForHotPathMock,
}));

import {
  tokenBucketRateLimitMiddleware,
  createTokenBucketMiddleware,
} from '../token-bucket-rate-limit';

interface RequestOptions {
  headers?: Record<string, string>;
  query?: Record<string, string>;
  ip?: string;
  /** The real TCP peer. `undefined` = not provable (no socket on the request). */
  peer?: string;
  url?: string;
  /** What the (real) auth hook would have attached after validating a credential. */
  validated?: {
    apiKeyId?: string;
    userId?: string;
    organizationId?: string;
    tier?: string;
  };
}

function makeRequest(options: RequestOptions = {}): FastifyRequest {
  const request: Record<string, unknown> = {
    url: options.url ?? '/v1/chat/completions',
    method: 'POST',
    headers: options.headers ?? {},
    ip: options.ip ?? '10.0.0.5',
    query: options.query ?? {},
  };
  if (options.peer !== undefined) {
    request.raw = { socket: { remoteAddress: options.peer } };
  }
  const validated = options.validated;
  if (validated) {
    if (validated.apiKeyId) {
      request.apiKey = { id: validated.apiKeyId, name: 'k', permissions: null };
    }
    if (validated.userId) {
      request.userId = validated.userId;
    }
    if (validated.organizationId) {
      request.organizationId = validated.organizationId;
    }
    if (validated.userId && validated.organizationId) {
      request.tenantContext = {
        userId: validated.userId,
        organizationId: validated.organizationId,
        tier: validated.tier ?? 'free',
        roles: [],
      };
    }
  }
  return request as unknown as FastifyRequest;
}

function makeReply(): FastifyReply & {
  _sent: boolean;
  _statusCode?: number;
  _headers: Record<string, string>;
} {
  const reply = {
    _sent: false,
    _headers: {} as Record<string, string>,
    get sent() {
      return this._sent;
    },
    status(code: number) {
      this._statusCode = code;
      return this;
    },
    send() {
      this._sent = true;
      return this;
    },
    header(key: string, value: string) {
      this._headers[key] = value;
      return this;
    },
  } as FastifyReply & { _sent: boolean; _statusCode?: number; _headers: Record<string, string> };
  return reply;
}

const ALL_TIERS = {
  perApiKey: true,
  perIP: true,
  perUser: true,
  perOrganization: true,
};

beforeEach(() => {
  // vitest.ci.config.ts does not set `clearMocks` — without this, the
  // hoisted mocks accumulate call history across `it` blocks.
  vi.clearAllMocks();
  mocks.consumeWithStatsMock.mockResolvedValue({
    allowed: true,
    stats: { tokensAvailable: 100, capacity: 100, refillRate: 1 },
  });
  mocks.getBucketMock.mockReturnValue({ consumeWithStats: mocks.consumeWithStatsMock });
  mocks.getRetryAfterMock.mockResolvedValue(60_000);
  mocks.getDefaultConfigMock.mockReturnValue({ capacity: 100, refillRate: 1 });
  mocks.resolveEffectiveTierConfigForHotPathMock.mockResolvedValue(null);
});

/** `[scope, identifier]` pairs the middleware actually created/selected. */
function consumedBuckets(): Array<[string, string]> {
  return mocks.getBucketMock.mock.calls.map((c) => [String(c[0]), String(c[1])]);
}

function consumedScopes(): string[] {
  return consumedBuckets().map(([scope]) => scope);
}

describe('IP tier yields ONLY to VALIDATED authenticated identity', () => {
  it('skips the IP tier when auth validated an API key (request.apiKey.id)', async () => {
    const request = makeRequest({
      headers: { 'x-api-key': 'ai1sk_raw_value_is_irrelevant' },
      validated: { apiKeyId: 'key-id-1', userId: 'user-1', organizationId: 'org-1' },
    });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, ALL_TIERS);

    expect(consumedScopes()).toContain('api-key');
    expect(consumedScopes()).not.toContain('ip-address');
    expect(reply._sent).toBe(false);
  });

  it('keys the api-key bucket on the validated key ID, never on the raw header secret', async () => {
    const request = makeRequest({
      headers: { 'x-api-key': 'ai1sk_super_secret_value' },
      validated: { apiKeyId: 'key-id-9', userId: 'user-9', organizationId: 'org-9' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), ALL_TIERS);

    const apiKeyBucket = consumedBuckets().find(([scope]) => scope === 'api-key');
    expect(apiKeyBucket?.[1]).toBe('key-id-9');
    expect(consumedBuckets().flat()).not.toContain('ai1sk_super_secret_value');
  });

  it('(1) a Bearer-authenticated API key gets NO api-key bucket (pre-change behaviour preserved)', async () => {
    // OpenAI-compatible clients and the chat backend's shared service key
    // authenticate with `Authorization: Bearer`; they never had this scope and
    // must not start being throttled by it (its capacity, 0.8 x tier rpm, is
    // below the per-key limiter's allowance).
    const request = makeRequest({
      headers: { authorization: 'Bearer ai1sk_via_bearer' },
      validated: { apiKeyId: 'key-id-bearer', userId: 'user-b', organizationId: 'org-b' },
    });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, ALL_TIERS);

    expect(consumedScopes()).not.toContain('api-key');
    expect(consumedBuckets().map(([, id]) => id)).not.toContain('key-id-bearer');
    // user/org handling is as before; the IP tier still yields to the validated user.
    expect(consumedBuckets()).toEqual(
      expect.arrayContaining([
        ['user', 'user-b'],
        ['organization', 'org-b'],
      ])
    );
    expect(consumedScopes()).not.toContain('ip-address');
    expect(reply._sent).toBe(false);
  });

  it('a bare `Authorization: ai1sk_...` key (no Bearer, no x-api-key) gets no api-key bucket either', async () => {
    const request = makeRequest({
      headers: { authorization: 'ai1sk_direct_authorization' },
      validated: { apiKeyId: 'key-id-direct', userId: 'user-d', organizationId: 'org-d' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), ALL_TIERS);

    expect(consumedScopes()).not.toContain('api-key');
  });

  it('a Bearer-authenticated key with a junk, non-key-shaped x-api-key header still gets no api-key bucket', async () => {
    // Auth skips a non-key-shaped x-api-key and authenticates the Bearer
    // credential, so the validated key was NOT carried by the header.
    const request = makeRequest({
      headers: { authorization: 'Bearer ai1sk_real', 'x-api-key': 'not-a-key-at-all' },
      validated: { apiKeyId: 'key-id-junk-header', userId: 'user-j', organizationId: 'org-j' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), ALL_TIERS);

    expect(consumedScopes()).not.toContain('api-key');
    expect(consumedBuckets().flat()).not.toContain('not-a-key-at-all');
  });

  it('(2) an x-api-key-authenticated request gets the api-key bucket keyed by the VALIDATED id', async () => {
    const request = makeRequest({
      headers: { 'x-api-key': 'ai1sk_header_carried_key' },
      validated: { apiKeyId: 'key-id-header', userId: 'user-h', organizationId: 'org-h' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), ALL_TIERS);

    expect(consumedBuckets()).toContainEqual(['api-key', 'key-id-header']);
    expect(consumedBuckets().flat()).not.toContain('ai1sk_header_carried_key');
    expect(consumedScopes()).not.toContain('ip-address');
  });

  it('(2b) the legacy ak_ shape carried in x-api-key is recognised the same way', async () => {
    const request = makeRequest({
      headers: { 'x-api-key': 'ak_legacy_header_key' },
      validated: { apiKeyId: 'key-id-legacy', userId: 'user-l', organizationId: 'org-l' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), ALL_TIERS);

    expect(consumedBuckets()).toContainEqual(['api-key', 'key-id-legacy']);
  });

  it('skips the IP tier when auth validated a user (JWT path: request.userId, no key)', async () => {
    const request = makeRequest({ validated: { userId: 'user_abc123' } });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, ALL_TIERS);

    expect(consumedScopes()).toContain('user');
    expect(consumedScopes()).not.toContain('ip-address');
    expect(reply._sent).toBe(false);
  });

  it('STILL consumes the IP tier when no identity was validated (anonymous traffic)', async () => {
    const request = makeRequest({ ip: '198.51.100.7' });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, {
      perApiKey: true,
      perIP: true,
      perUser: false,
      perOrganization: false,
    });

    expect(consumedBuckets()).toEqual([['ip-address', '198.51.100.7']]);
    expect(reply._sent).toBe(false);
  });

  it('STILL consumes IP tier when only an UNVALIDATED x-api-key / x-user-id header is present', async () => {
    // Regression (S0-02): a raw header used to count as "authenticated" and
    // switched the IP tier off, so a caller could dodge the IP limit by
    // sending any value. Only identity attached by the auth layer counts.
    const request = makeRequest({
      headers: { 'x-api-key': 'ak_forged', 'x-user-id': 'user_forged' },
    });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, {
      perApiKey: true,
      perIP: true,
      perUser: true,
      perOrganization: true,
    });

    expect(consumedScopes()).toEqual(['ip-address']);
  });

  it('does not 429 a validated client even when the IP bucket would have been exhausted', async () => {
    // First (api-key) tier passes; the IP tier would fail if it were reached.
    mocks.getBucketMock.mockImplementation((scope: string) => ({
      consumeWithStats: async () =>
        scope === 'ip-address'
          ? { allowed: false, stats: { tokensAvailable: 0, capacity: 100, refillRate: 1 } }
          : { allowed: true, stats: { tokensAvailable: 9, capacity: 10, refillRate: 1 } },
    }));
    const request = makeRequest({
      headers: { 'x-api-key': 'ai1sk_second_header_key' },
      validated: { apiKeyId: 'key-id-2', userId: 'u2', organizationId: 'o2' },
    });
    const reply = makeReply();

    await tokenBucketRateLimitMiddleware(request, reply, {
      perApiKey: true,
      perIP: true,
      perUser: false,
      perOrganization: false,
    });

    expect(reply._sent).toBe(false);
    expect(reply._statusCode).toBeUndefined();
    expect(consumedScopes()).toEqual(['api-key']);
  });
});

describe('RAW identity headers can never create or select a bucket (the bypass)', () => {
  const IP_ONLY = { perApiKey: true, perIP: true, perUser: true, perOrganization: true };

  it('x-api-key on an unauthenticated request does NOT disable the IP tier or create an api-key bucket', async () => {
    const request = makeRequest({
      url: '/v1/auth/login',
      ip: '198.51.100.20',
      headers: { 'x-api-key': 'fresh-random-value-1' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

    expect(consumedBuckets()).toEqual([['ip-address', '198.51.100.20']]);
  });

  it('(3) a FORGED, key-shaped x-api-key on a public route gets no bucket and stays on the IP tier', async () => {
    // Auth never runs on public routes, so nothing validated this value. It looks
    // exactly like a real key, which is the point: shape alone proves nothing.
    for (const forged of ['ai1sk_forged_for_login', 'ak_forged_legacy_shape']) {
      mocks.getBucketMock.mockClear();
      const request = makeRequest({
        url: '/v1/auth/login',
        ip: '198.51.100.30',
        headers: { 'x-api-key': forged },
      });

      await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

      expect(consumedBuckets()).toEqual([['ip-address', '198.51.100.30']]);
      expect(consumedBuckets().flat()).not.toContain(forged);
    }
  });

  it('a validated key id with NO x-api-key header at all (JWT-resolved apiKey, e.g. forwarded actor) gets no api-key bucket', async () => {
    const request = makeRequest({
      headers: {},
      validated: { apiKeyId: 'key-id-nohdr', userId: 'user-n', organizationId: 'org-n' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

    expect(consumedScopes()).not.toContain('api-key');
  });

  it('x-user-id on an unauthenticated request does NOT disable the IP tier or create a user bucket', async () => {
    const request = makeRequest({
      url: '/v1/auth/register',
      ip: '198.51.100.21',
      headers: { 'x-user-id': 'fresh-random-user' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

    expect(consumedBuckets()).toEqual([['ip-address', '198.51.100.21']]);
  });

  it.each([
    ['x-organization-id header', { headers: { 'x-organization-id': 'victim-org' } }],
    ['x-tenant-id header', { headers: { 'x-tenant-id': 'victim-org' } }],
    ['?organizationId= query', { query: { organizationId: 'victim-org' } }],
  ])(
    'an anonymous caller naming a VICTIM tenant via %s cannot debit that organization bucket',
    async (_label, extra) => {
      const request = makeRequest({ ip: '198.51.100.22', ...extra });

      await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

      expect(consumedBuckets()).toEqual([['ip-address', '198.51.100.22']]);
      expect(consumedBuckets().flat()).not.toContain('victim-org');
    }
  );

  it('rotating the header value on every request keeps hitting the SAME ip bucket', async () => {
    for (let i = 0; i < 50; i++) {
      await tokenBucketRateLimitMiddleware(
        makeRequest({
          url: '/v1/auth/login',
          ip: '198.51.100.23',
          headers: { 'x-api-key': `random-${i}`, 'x-user-id': `random-user-${i}` },
        }),
        makeReply(),
        IP_ONLY
      );
    }

    const identifiers = new Set(consumedBuckets().map(([scope, id]) => `${scope}:${id}`));
    expect(identifiers).toEqual(new Set(['ip-address:198.51.100.23']));
  });

  it('a request that passed auth keeps its validated identity even if the raw headers disagree', async () => {
    const request = makeRequest({
      headers: {
        'x-api-key': 'ai1sk_real_header_key',
        'x-user-id': 'someone-else',
        'x-organization-id': 'another-org',
      },
      validated: { apiKeyId: 'key-real', userId: 'user-real', organizationId: 'org-real' },
    });

    await tokenBucketRateLimitMiddleware(request, makeReply(), IP_ONLY);

    const ids = consumedBuckets().map(([, id]) => id);
    expect(ids).toEqual(expect.arrayContaining(['key-real', 'user-real', 'org-real']));
    expect(ids).not.toContain('someone-else');
    expect(ids).not.toContain('another-org');
  });
});

describe('whitelist matches the real socket peer, never the X-Forwarded-For-derived request.ip', () => {
  // `trustProxy: true` (server.ts) makes `request.ip` the LEFTMOST
  // X-Forwarded-For entry, i.e. whatever the caller typed. The default
  // whitelist contains 127.0.0.1, so `X-Forwarded-For: 127.0.0.1` used to skip
  // every limiter.
  const limiter = createTokenBucketMiddleware({
    perApiKey: true,
    perIP: true,
    perUser: true,
    perOrganization: true,
  });

  it('X-Forwarded-For: 127.0.0.1 from a public peer does NOT skip the limiter', async () => {
    const request = makeRequest({
      url: '/v1/auth/login',
      ip: '127.0.0.1', // what Fastify derives from the spoofed header
      peer: '203.0.113.50', // the real TCP peer
      headers: { 'x-forwarded-for': '127.0.0.1' },
    });

    await limiter(request, makeReply());

    expect(consumedBuckets()).toEqual([['ip-address', '127.0.0.1']]);
  });

  it.each(['::1', '::ffff:127.0.0.1', '127.0.0.1'])(
    'X-Forwarded-For: %s from a public peer does NOT skip the limiter',
    async (spoofed) => {
      const request = makeRequest({
        ip: spoofed,
        peer: '203.0.113.51',
        headers: { 'x-forwarded-for': spoofed },
      });

      await limiter(request, makeReply());

      expect(consumedScopes()).toContain('ip-address');
    }
  );

  it('a request with no provable socket peer is never whitelisted', async () => {
    const request = makeRequest({ ip: '127.0.0.1' }); // no request.raw.socket at all

    await limiter(request, makeReply());

    expect(consumedScopes()).toContain('ip-address');
  });

  it('a genuine DIRECT loopback connection stays whitelisted (local dev/probes)', async () => {
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      mocks.getBucketMock.mockClear();
      const request = makeRequest({ ip: peer, peer });

      await limiter(request, makeReply());

      expect(mocks.getBucketMock).not.toHaveBeenCalled();
    }
  });

  it('a loopback peer that carries forwarding headers is a local reverse proxy, NOT a trusted caller', async () => {
    // An nginx/WAF listening on the loopback interface would otherwise turn the
    // whitelist into "rate limiting is off for the whole internet".
    for (const headers of [
      { 'x-forwarded-for': '203.0.113.60' },
      { forwarded: 'for=203.0.113.60' },
      { 'x-real-ip': '203.0.113.60' },
    ]) {
      mocks.getBucketMock.mockClear();
      const request = makeRequest({ ip: '203.0.113.60', peer: '127.0.0.1', headers });

      await limiter(request, makeReply());

      expect(consumedBuckets()).toEqual([['ip-address', '203.0.113.60']]);
    }
  });

  it('an explicitly whitelisted non-loopback peer is matched on the SOCKET, not on request.ip', async () => {
    const custom = createTokenBucketMiddleware({
      perApiKey: true,
      perIP: true,
      perUser: false,
      perOrganization: false,
      whitelist: ['10.20.30.40'],
    });

    // Spoofed XFF naming the whitelisted address, real peer is someone else.
    mocks.getBucketMock.mockClear();
    await custom(
      makeRequest({
        ip: '10.20.30.40',
        peer: '203.0.113.70',
        headers: { 'x-forwarded-for': '10.20.30.40' },
      }),
      makeReply()
    );
    expect(consumedScopes()).toContain('ip-address');

    // Real peer is the whitelisted address.
    mocks.getBucketMock.mockClear();
    await custom(makeRequest({ ip: '10.20.30.40', peer: '10.20.30.40' }), makeReply());
    expect(mocks.getBucketMock).not.toHaveBeenCalled();
  });
});
