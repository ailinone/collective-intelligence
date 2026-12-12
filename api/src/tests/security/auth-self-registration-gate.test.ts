// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression guard: OPEN SELF-REGISTRATION on `POST /v1/auth/register`.
 *
 * Before this gate the route was listed in PUBLIC_ROUTES, so any visitor could
 * POST an e-mail + an 8-character password and receive a working organization,
 * a user and a signed JWT (and from there an API key with a daily request
 * allowance). There was no CAPTCHA and no e-mail verification, which also let
 * anyone squat an address before its real owner signed in through the identity
 * service (a later federated login for that address throws
 * `federated_email_collision`).
 *
 * The identity service (https://ailin.id) is the product's sign-up path. The
 * route is therefore OFF unless the operator explicitly sets
 * `AUTH_SELF_REGISTRATION_ENABLED=true` (secure by default).
 *
 * Hermetic: handlers are stubbed through the DI container and the Prisma
 * client is a proxy that FAILS THE TEST on any access, so "never touches the
 * DB" is asserted rather than assumed.
 */

import 'reflect-metadata';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { container } from 'tsyringe';

const NEW_USER_ID = '11111111-2222-3333-4444-555555555555';
const NEW_ORG_ID = '99999999-8888-7777-6666-555555555555';

const { dbTouched, getUserRolesMock } = vi.hoisted(() => ({
  dbTouched: vi.fn(),
  getUserRolesMock: vi.fn(),
}));

// Any Prisma access is recorded in `dbTouched`. The only model that answers is
// `user.findUnique` (the read-back the SUCCESS path performs after a
// registration), so the gated path can be proven to never reach it.
vi.mock('@/database/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'user') {
          return {
            findUnique: async () => {
              dbTouched('user.findUnique');
              return {
                id: '11111111-2222-3333-4444-555555555555',
                email: 'visitor@example.com',
                name: 'Visitor',
                organizationId: '99999999-8888-7777-6666-555555555555',
              };
            },
          };
        }
        dbTouched(String(prop));
        throw new Error(`prisma.${String(prop)} must not be touched while registration is gated`);
      },
    }
  ),
}));

vi.mock('@/services/rbac-service', () => ({
  getUserRoles: getUserRolesMock,
  assignRoleToUser: vi.fn(),
  ensureBaselineRole: vi.fn(),
}));

vi.mock('@/di/container', () => ({
  initializeDIContainer: vi.fn(),
  getDIContainer: vi.fn(),
}));

import { RegisterUserHandler } from '@/application/handlers/register-user.handler';
import { LoginUserHandler } from '@/application/handlers/login-user.handler';
import { RequestEmailChallengeHandler } from '@/application/handlers/request-email-challenge.handler';
import { LoginWithCodeHandler } from '@/application/handlers/login-with-code.handler';

const registerExecute = vi.fn();

function registrationSucceeds(): void {
  registerExecute.mockResolvedValue({
    success: true,
    userId: NEW_USER_ID,
    organizationId: NEW_ORG_ID,
    roles: ['viewer'],
  });
  getUserRolesMock.mockResolvedValue(['viewer']);
}

const VALID_BODY = {
  email: 'visitor@example.com',
  password: 'EightChr',
  name: 'Visitor',
};

async function buildServer(): Promise<FastifyInstance> {
  container.reset();
  container.registerInstance(RegisterUserHandler, {
    execute: registerExecute,
  } as unknown as RegisterUserHandler);
  const inert = { execute: async () => ({ success: false }) };
  container.registerInstance(LoginUserHandler, inert as unknown as LoginUserHandler);
  container.registerInstance(
    RequestEmailChallengeHandler,
    inert as unknown as RequestEmailChallengeHandler
  );
  container.registerInstance(LoginWithCodeHandler, inert as unknown as LoginWithCodeHandler);

  const server = Fastify({ logger: false });
  const { authRoutesClean } = await import('@/routes/auth/auth-routes-clean');
  await server.register(authRoutesClean);
  await server.ready();
  return server;
}

describe('POST /v1/auth/register — AUTH_SELF_REGISTRATION_ENABLED gate', () => {
  let server: FastifyInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    registrationSucceeds();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server?.close();
  });

  it('is OFF by default: 403 self_registration_disabled pointing at https://ailin.id, handler and DB untouched', async () => {
    // The test environment defaults the flag ON for fixtures; unset it to prove
    // the production default.
    vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', '');
    delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    server = await buildServer();

    const res = await server.inject({ method: 'POST', url: '/v1/auth/register', payload: VALID_BODY });

    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error.code).toBe('self_registration_disabled');
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('https://ailin.id');
    expect(body.tokens).toBeUndefined();
    expect(registerExecute).not.toHaveBeenCalled();
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it.each(['false', '0', 'no', 'TRUE1', ' '])(
    'stays closed for any value that is not exactly "true" (%j)',
    async (value) => {
      vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', value);
      server = await buildServer();

      const res = await server.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: VALID_BODY,
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('self_registration_disabled');
      expect(registerExecute).not.toHaveBeenCalled();
      expect(dbTouched).not.toHaveBeenCalled();
    }
  );

  it('rejects before any body parsing/validation work, so a malformed body cannot probe the handler', async () => {
    delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    server = await buildServer();

    const res = await server.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 123 },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('self_registration_disabled');
    expect(registerExecute).not.toHaveBeenCalled();
  });

  it('is evaluated per request, so flipping the flag takes effect without rebuilding the route', async () => {
    delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    server = await buildServer();

    const closed = await server.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: VALID_BODY,
    });
    expect(closed.statusCode).toBe(403);

    vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', 'true');
    registerExecute.mockResolvedValue({ success: false, error: 'Email already registered' });
    const open = await server.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: VALID_BODY,
    });
    expect(open.statusCode).toBe(409);
    expect(registerExecute).toHaveBeenCalledTimes(1);
  });

  it('keeps the handler fully functional when AUTH_SELF_REGISTRATION_ENABLED=true (201 with tokens)', async () => {
    vi.stubEnv('AUTH_SELF_REGISTRATION_ENABLED', 'true');
    server = await buildServer();

    const res = await server.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { ...VALID_BODY, password: 'SecureP@ssw0rd123' },
    });

    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.user.id).toBe(NEW_USER_ID);
    expect(body.tokens.accessToken).toEqual(expect.any(String));
    expect(registerExecute).toHaveBeenCalledTimes(1);
  });
});

describe('legacy registerAuthRoutes (auth-routes.ts, not mounted by index.ts) — same gate', () => {
  let server: FastifyInstance;
  const authServiceRegister = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server?.close();
  });

  it('refuses with the same stable code when the flag is off and never calls AuthService.register', async () => {
    delete process.env.AUTH_SELF_REGISTRATION_ENABLED;
    vi.doMock('@/services/auth-service', () => ({
      getAuthService: () => ({ register: authServiceRegister }),
    }));
    const { registerAuthRoutes } = await import('@/routes/auth/auth-routes');
    server = Fastify({ logger: false });
    await registerAuthRoutes(server);
    await server.ready();

    const res = await server.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'visitor@example.com', password: 'SecureP@ssw0rd123', name: 'Visitor' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('self_registration_disabled');
    expect(authServiceRegister).not.toHaveBeenCalled();
    expect(dbTouched).not.toHaveBeenCalled();
  });
});
