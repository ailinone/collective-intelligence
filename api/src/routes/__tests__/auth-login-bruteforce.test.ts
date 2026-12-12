// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Brute-force and enumeration guards on the auth routes that production
 * registers (authRoutesClean).
 *
 * Covers: per-challenge and per-account lockout on e-mail code login
 * (including an e-mail sent in the `challengeId` field), challenge id format
 * validation, per-account lockout on password login, organization login mode
 * enforcement, uniform responses for existing and unknown accounts, IP route
 * limiting that a rotating `x-api-key` header cannot bypass, and the invariant
 * that every public /v1/auth/* route declares a rate limiter.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';

interface ChallengeRow {
  id: string;
  email: string;
  organizationId: string | null;
  codeHash: string;
  status: string;
  expiresAt: Date;
  lastSentAt: Date | null;
  attemptCount: number;
  verifiedAt: Date | null;
  metadata: unknown;
  createdAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  organizationId: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

const db = vi.hoisted(() => ({
  challenges: [] as ChallengeRow[],
  users: [] as UserRow[],
  orgAuthMode: new Map<string, string>(),
  sentCodes: [] as Array<{ email: string; code: string }>,
}));

function matchesWhere(row: ChallengeRow, where: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(where)) {
    const value = row[key as keyof ChallengeRow];
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const gt = (condition as { gt?: Date }).gt;
      if (gt && !(value instanceof Date && value > gt)) return false;
    } else if (value !== condition) {
      return false;
    }
  }
  return true;
}

vi.mock('@/database/client', () => {
  const authLoginChallenge = {
    findUnique: async ({ where }: { where: { id: string } }) =>
      db.challenges.find((c) => c.id === where.id) ?? null,
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      [...db.challenges]
        .filter((c) => matchesWhere(c, where))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    count: async ({ where }: { where: Record<string, unknown> }) =>
      db.challenges.filter((c) => matchesWhere(c, where)).length,
    create: async ({ data }: { data: Partial<ChallengeRow> }) => {
      const row: ChallengeRow = {
        id: randomUUID(),
        email: String(data.email),
        organizationId: data.organizationId ?? null,
        codeHash: String(data.codeHash),
        status: data.status ?? 'pending',
        expiresAt: data.expiresAt ?? new Date(Date.now() + 600_000),
        lastSentAt: data.lastSentAt ?? null,
        attemptCount: 0,
        verifiedAt: null,
        metadata: data.metadata ?? {},
        createdAt: new Date(),
      };
      db.challenges.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<ChallengeRow> }) => {
      const row = db.challenges.find((c) => c.id === where.id);
      if (!row) throw new Error('not found');
      Object.assign(row, data);
      return row;
    },
  };
  const user = {
    findUnique: async ({ where }: { where: { email?: string; id?: string } }) =>
      db.users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) ?? null,
    update: async ({ where }: { where: { id: string } }) =>
      db.users.find((u) => u.id === where.id) ?? null,
  };
  const prisma = {
    authLoginChallenge,
    user,
    $executeRaw: async () => 0,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({ authLoginChallenge, user, $executeRaw: async () => 0 }),
  };
  return { prisma, Prisma: {} };
});

vi.mock('@/services/rbac-service', () => ({
  getUserRoles: async () => ['member'],
  assignRoleToUser: async () => [],
  ensureBaselineRole: async () => [],
}));

vi.mock('@/services/organization-settings-service', () => ({
  organizationSettingsService: {
    getSettings: async (organizationId: string) => {
      const mode = db.orgAuthMode.get(organizationId);
      return mode ? { auth: { defaultMode: mode, allowPasswordFallback: false } } : {};
    },
  },
}));

vi.mock('@/services/email-service', () => ({
  getEmailService: () => ({
    sendLoginCode: async (email: string, code: string) => {
      db.sentCodes.push({ email, code });
    },
  }),
}));

vi.mock('@/di/container', () => ({
  initializeDIContainer: vi.fn(),
  getDIContainer: vi.fn(),
}));

import Fastify, { type FastifyInstance } from 'fastify';
import { container } from 'tsyringe';
import { UserEntity } from '@/domain/entities/user.entity';
import { RegisterUserHandler } from '@/application/handlers/register-user.handler';
import { tokenBucketManager } from '@/core/resilience/token-bucket-limiter';
import type { Email } from '@/domain/value-objects/email';
import type { IUserRepository } from '@/domain/repositories/iuser-repository';
import {
  AuthAttemptGuard,
  InMemoryAuthAttemptStore,
  setAuthAttemptGuardForTesting,
} from '@/services/auth-attempt-guard';

const ORG_ID = '0b9f8e1a-2c3d-4e5f-8a7b-1c2d3e4f5a6b';
const SSO_ORG_ID = '1c2d3e4f-5a6b-4c7d-9e8f-0a1b2c3d4e5f';
const VICTIM = 'victim@example.com';
const SSO_USER = 'sso-user@example.com';
const PASSWORD = 'Correct-Horse-9!';
const MAX_FAILURES = 5;

async function seedUser(email: string, organizationId: string): Promise<void> {
  db.users.push({
    id: randomUUID(),
    email,
    name: 'Test User',
    role: 'member',
    status: 'active',
    organizationId,
    passwordHash: await bcrypt.hash(PASSWORD, 4),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

const userRepository: Pick<IUserRepository, 'findByEmail'> = {
  findByEmail: async (email: Email) => {
    const row = db.users.find((u) => u.email === email.getValue());
    return row ? UserEntity.reconstitute(row) : null;
  },
};

function registerDependencies(): void {
  container.reset();
  container.register('IUserRepository', { useValue: userRepository });
  // Registration is out of scope here; the route resolves it at boot only.
  container.registerInstance(RegisterUserHandler, {
    execute: async () => ({ success: false }),
  } as unknown as RegisterUserHandler);
}

async function buildServer(): Promise<FastifyInstance> {
  registerDependencies();
  const server = Fastify({ logger: false });
  const { authRoutesClean } = await import('@/routes/auth/auth-routes-clean');
  await server.register(authRoutesClean);
  await server.ready();
  return server;
}

let ipCounter = 0;
function freshIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter % 250}`;
}

async function requestChallenge(server: FastifyInstance, email: string) {
  const res = await server.inject({
    method: 'POST',
    url: '/v1/auth/email-challenge',
    remoteAddress: freshIp(),
    payload: { email },
  });
  return res;
}

async function loginWithCode(
  server: FastifyInstance,
  challengeId: string,
  code: string,
  url = '/v1/auth/login'
) {
  return server.inject({
    method: 'POST',
    url,
    remoteAddress: freshIp(),
    payload: { challengeId, code },
  });
}

function wrongCode(correct: string, i: number): string {
  const candidate = String(100000 + ((Number(correct) - 100000 + 1 + i) % 900000));
  return candidate === correct ? '999999' : candidate;
}

describe('auth brute-force guards (authRoutesClean)', () => {
  let server: FastifyInstance;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    db.challenges.length = 0;
    db.users.length = 0;
    db.sentCodes.length = 0;
    db.orgAuthMode.clear();
    db.orgAuthMode.set(SSO_ORG_ID, 'sso');
    tokenBucketManager.clearAll();
    process.env.AUTH_ACCOUNT_MAX_FAILURES = String(MAX_FAILURES);
    delete process.env.AUTH_EMAIL_CODE_ALLOW_EMAIL_IDENTIFIER;
    setAuthAttemptGuardForTesting(new AuthAttemptGuard(new InMemoryAuthAttemptStore()));
    await seedUser(VICTIM, ORG_ID);
    await seedUser(SSO_USER, SSO_ORG_ID);
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
    setAuthAttemptGuardForTesting(null);
    process.env = { ...savedEnv };
  });

  describe('e-mail code', () => {
    it('rejects an e-mail in the challengeId field with 400, even with the correct code', async () => {
      const challenge = await requestChallenge(server, VICTIM);
      expect(challenge.statusCode).toBe(200);
      const sent = db.sentCodes.at(-1);
      expect(sent?.email).toBe(VICTIM);

      for (const url of ['/v1/auth/login', '/v1/auth/login-with-code']) {
        const res = await loginWithCode(server, VICTIM, sent!.code, url);
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).tokens).toBeUndefined();
      }
      // The pending challenge was never consumed through the uncounted path.
      expect(db.challenges[0].status).toBe('pending');
    });

    it('rejects a challengeId outside the issued format with 400', async () => {
      for (const challengeId of ['chlg_abcdefghijklmnopqrstuvwx', 'x', '1 OR 1=1']) {
        const res = await loginWithCode(server, challengeId, '123456', '/v1/auth/login-with-code');
        expect(res.statusCode).toBe(400);
      }
    });

    it('locks after N wrong codes: attempt N+1 with the correct code is refused', async () => {
      const challengeRes = await requestChallenge(server, VICTIM);
      const { challengeId } = JSON.parse(challengeRes.body) as { challengeId: string };
      const correct = db.sentCodes.at(-1)!.code;

      for (let i = 0; i < MAX_FAILURES; i++) {
        const res = await loginWithCode(server, challengeId, wrongCode(correct, i));
        expect(res.statusCode).toBe(401);
      }

      const res = await loginWithCode(server, challengeId, correct);
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).tokens).toBeUndefined();
      expect(JSON.parse(res.body).message).toMatch(/too many failed attempts/i);
    });

    it('locks the account across challenges, so a fresh challenge does not reset the count', async () => {
      const ids: string[] = [];
      // Simulates time passing between challenges: DB cooldown and the
      // per-account challenge limiter are not what this case exercises.
      const letTimePass = () => {
        db.challenges.forEach((c) => (c.createdAt = new Date(Date.now() - 120_000)));
        tokenBucketManager.clearAll();
      };
      for (let i = 0; i < MAX_FAILURES; i++) {
        letTimePass();
        const res = await requestChallenge(server, VICTIM);
        const { challengeId } = JSON.parse(res.body) as { challengeId: string };
        ids.push(challengeId);
        const correct = db.sentCodes.at(-1)!.code;
        const fail = await loginWithCode(server, challengeId, wrongCode(correct, 0));
        expect(fail.statusCode).toBe(401);
      }

      letTimePass();
      const res = await requestChallenge(server, VICTIM);
      const { challengeId } = JSON.parse(res.body) as { challengeId: string };
      const correct = db.sentCodes.at(-1)!.code;
      const attempt = await loginWithCode(server, challengeId, correct);
      expect(attempt.statusCode).toBe(401);
      expect(JSON.parse(attempt.body).tokens).toBeUndefined();
    });

    it('legacy e-mail identifier (flag on) is counted: N+1 attempt with correct code is refused', async () => {
      process.env.AUTH_EMAIL_CODE_ALLOW_EMAIL_IDENTIFIER = 'true';
      await server.close();
      server = await buildServer();

      await requestChallenge(server, VICTIM);
      const correct = db.sentCodes.at(-1)!.code;

      for (let i = 0; i < MAX_FAILURES; i++) {
        const res = await loginWithCode(server, VICTIM, wrongCode(correct, i));
        expect(res.statusCode).toBe(401);
      }
      expect(db.challenges[0].attemptCount).toBe(MAX_FAILURES);

      const res = await loginWithCode(server, VICTIM, correct);
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).tokens).toBeUndefined();
    });

    it('a correct code still signs in when under the limit', async () => {
      const challengeRes = await requestChallenge(server, VICTIM);
      const { challengeId } = JSON.parse(challengeRes.body) as { challengeId: string };
      const correct = db.sentCodes.at(-1)!.code;
      await loginWithCode(server, challengeId, wrongCode(correct, 0));

      const res = await loginWithCode(server, challengeId, correct);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).tokens.accessToken).toEqual(expect.any(String));
    });

    it('an organization in sso mode does not authenticate by code', async () => {
      const challengeRes = await requestChallenge(server, SSO_USER);
      const { challengeId } = JSON.parse(challengeRes.body) as { challengeId: string };
      const res = await loginWithCode(server, challengeId, db.sentCodes.at(-1)!.code);
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).tokens).toBeUndefined();
    });

    it('challenge responses for existing and unknown accounts have the same shape', async () => {
      const known = JSON.parse((await requestChallenge(server, VICTIM)).body);
      const unknown = JSON.parse((await requestChallenge(server, 'nobody@example.com')).body);
      expect(Object.keys(unknown).sort()).toEqual(Object.keys(known).sort());
      expect(unknown.challengeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(known.challengeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(unknown.message).toBe(known.message);

      const knownFail = await loginWithCode(server, known.challengeId, '000000');
      const unknownFail = await loginWithCode(server, unknown.challengeId, '000000');
      expect(unknownFail.statusCode).toBe(knownFail.statusCode);
      expect(JSON.parse(unknownFail.body)).toEqual(JSON.parse(knownFail.body));
    });
  });

  describe('password', () => {
    async function passwordLogin(email: string, password: string) {
      return server.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress: freshIp(),
        payload: { email, password },
      });
    }

    it('locks after N wrong passwords: attempt N+1 with the correct password is refused', async () => {
      for (let i = 0; i < MAX_FAILURES - 1; i++) {
        expect((await passwordLogin(VICTIM, `wrong-${i}`)).statusCode).toBe(401);
      }
      expect((await passwordLogin(VICTIM, 'wrong-last')).statusCode).toBe(429);

      const res = await passwordLogin(VICTIM, PASSWORD);
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBeDefined();
      expect(JSON.parse(res.body).tokens).toBeUndefined();
    });

    it('a correct password signs in and clears the failure count', async () => {
      await passwordLogin(VICTIM, 'wrong');
      const ok = await passwordLogin(VICTIM, PASSWORD);
      expect(ok.statusCode).toBe(200);
      for (let i = 0; i < MAX_FAILURES - 1; i++) {
        expect((await passwordLogin(VICTIM, `wrong-${i}`)).statusCode).toBe(401);
      }
    });

    it('unknown and existing accounts get identical failures and lock identically', async () => {
      const known = await passwordLogin(VICTIM, 'wrong');
      const unknown = await passwordLogin('ghost@example.com', 'wrong');
      expect(unknown.statusCode).toBe(known.statusCode);
      expect(JSON.parse(unknown.body)).toEqual(JSON.parse(known.body));

      for (let i = 0; i < MAX_FAILURES - 1; i++) {
        await passwordLogin('ghost@example.com', 'wrong');
      }
      expect((await passwordLogin('ghost@example.com', 'wrong')).statusCode).toBe(429);
    });

    it('a suspended account is not revealed before the password is proven', async () => {
      db.users.find((u) => u.email === VICTIM)!.status = 'suspended';
      const res = await passwordLogin(VICTIM, 'wrong');
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body).error).toBe('Invalid email or password');
    });

    it('an organization in sso mode does not authenticate by password', async () => {
      const res = await passwordLogin(SSO_USER, PASSWORD);
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).tokens).toBeUndefined();
    });
  });

  describe('route limiter', () => {
    it('limits by client IP; a rotating x-api-key header does not open a new bucket', async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 25; i++) {
        const res = await server.inject({
          method: 'POST',
          url: '/v1/auth/login',
          remoteAddress: '203.0.113.7',
          headers: { 'x-api-key': `random-${i}` },
          payload: { challengeId: randomUUID(), code: '123456' },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses).toContain(429);
    });

    it('every public /v1/auth route declares a route rate limiter', async () => {
      const routes: Array<{ url: string; method: string | string[]; preHandler: unknown }> = [];
      registerDependencies();
      const probe = Fastify({ logger: false });
      probe.addHook('onRoute', (route) => {
        routes.push({ url: route.url, method: route.method, preHandler: route.preHandler });
      });
      const { authRoutesClean } = await import('@/routes/auth/auth-routes-clean');
      const { authenticate } = await import('@/middleware/auth-middleware');
      await probe.register(authRoutesClean);
      await probe.ready();

      const publicAuthRoutes = routes.filter((r) => {
        const handlers = Array.isArray(r.preHandler) ? r.preHandler : [r.preHandler];
        return r.url.startsWith('/v1/auth/') && !handlers.includes(authenticate);
      });
      expect(publicAuthRoutes.length).toBeGreaterThanOrEqual(6);
      for (const route of publicAuthRoutes) {
        const handlers = Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler];
        const names = handlers.map((h) => (typeof h === 'function' ? h.name : ''));
        expect(names, `${String(route.method)} ${route.url}`).toContain('routeRateLimit');
      }
      await probe.close();
    });
  });
});
