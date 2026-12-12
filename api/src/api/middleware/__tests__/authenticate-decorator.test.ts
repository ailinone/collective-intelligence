// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `server.authenticate` (collective-intelligence and CI dashboard routes) must apply the same token
 * validation as the global gate. The decorator used to call `request.jwtVerify()`, which checks the
 * signature only: a refresh token, a token for another audience or issuer signed with the same
 * secret, was accepted as an access token on those routes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const { prismaMock, getUserRolesMock } = vi.hoisted(() => ({
  prismaMock: {
    user: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn() },
  },
  getUserRolesMock: vi.fn(),
}));

vi.mock('@/database/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/database/client')>();
  return { ...actual, prisma: prismaMock };
});

vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return { ...actual, getUserRoles: getUserRolesMock };
});

vi.mock('@/services/email-service', () => ({ getEmailService: () => ({}) }));

import { config } from '@/config';
import { AuthService } from '@/services/auth-service';
import { createAuthenticateDecorator } from '@/api/middleware/authenticate-decorator';

const USER_ID = randomUUID();
const ORG_ID = randomUUID();

function localToken(
  claims: Record<string, unknown>,
  options: { issuer?: string; audience?: string } = {}
): string {
  return jwt.sign(
    {
      userId: USER_ID,
      organizationId: ORG_ID,
      email: 'member@example.com',
      roles: ['admin'],
      jti: `x_${randomUUID()}`,
      ...claims,
    },
    config.security.jwtSecret,
    {
      algorithm: config.security.jwtAlgorithms[0] as jwt.Algorithm,
      issuer: options.issuer ?? config.security.jwtIssuer,
      audience: options.audience ?? config.security.jwtAudience,
      notBefore: 0,
      expiresIn: '5m',
    }
  );
}

describe('server.authenticate decorator', () => {
  let app: FastifyInstance;
  const authService = new AuthService();

  beforeAll(async () => {
    app = Fastify();
    app.decorate(
      'authenticate',
      createAuthenticateDecorator(async () => ({
        verifyToken: (token) => authService.verifyToken(token),
        verifyApiKey: async () => null,
      }))
    );
    app.get(
      '/probe',
      { preHandler: [(app as unknown as { authenticate: never }).authenticate] },
      async (request) => ({ user: request.user })
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'member@example.com',
      status: 'active',
      organizationId: ORG_ID,
    });
    prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID, status: 'active' });
    getUserRolesMock.mockResolvedValue(['member']);
  });

  const call = (token: string) =>
    app.inject({ method: 'GET', url: '/probe', headers: { authorization: `Bearer ${token}` } });

  it('accepts an access token and takes the roles from the database', async () => {
    const res = await call(localToken({ token_use: 'access' }));

    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({
      userId: USER_ID,
      organizationId: ORG_ID,
      roles: ['member'],
    });
  });

  it('refuses a refresh token used as an access token', async () => {
    const res = await call(localToken({ token_use: 'refresh' }));

    expect(res.statusCode).toBe(401);
  });

  it('refuses a token minted for another audience', async () => {
    const res = await call(localToken({ token_use: 'access' }, { audience: 'some-other-service' }));

    expect(res.statusCode).toBe(401);
  });

  it('refuses a token from another issuer', async () => {
    const res = await call(localToken({ token_use: 'access' }, { issuer: 'someone-else' }));

    expect(res.statusCode).toBe(401);
  });

  it('refuses a token for a suspended user', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'member@example.com',
      status: 'suspended',
      organizationId: ORG_ID,
    });

    const res = await call(localToken({ token_use: 'access' }));

    expect(res.statusCode).toBe(401);
  });

  it('answers 401 without credentials', async () => {
    const res = await app.inject({ method: 'GET', url: '/probe' });

    expect(res.statusCode).toBe(401);
  });
});

describe('signature-only JWT verification is not used anywhere', () => {
  const SRC_DIR = path.resolve(__dirname, '../../..');

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (entry === 'node_modules' || entry === 'generated' || entry === '__tests__') continue;
      if (statSync(full).isDirectory()) walk(full, out);
      else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
    }
    return out;
  }

  it('no source file calls request.jwtVerify()', () => {
    const withoutComments = (source: string) =>
      source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const offenders = walk(SRC_DIR).filter((file) =>
      /\.jwtVerify\s*\(/.test(withoutComments(readFileSync(file, 'utf8')))
    );
    expect(offenders.map((file) => path.relative(SRC_DIR, file))).toEqual([]);
  });

  it('server.ts builds the decorator from the shared verifier', () => {
    const server = readFileSync(path.join(SRC_DIR, 'server.ts'), 'utf8');
    expect(server).toMatch(/server\.decorate\(\s*'authenticate',\s*createAuthenticateDecorator\(/);
  });
});
