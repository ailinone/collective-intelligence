// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The `authenticate` decorator used by routes that call `server.authenticate` (collective
 * intelligence and the CI dashboard).
 *
 * A bearer JWT is verified by `AuthService.verifyToken`, the same verifier the global gate uses:
 * issuer, audience and algorithm are pinned, the token must be an access token (`token_use`), and
 * the user and organization must exist and be active. The plugin-level `request.jwtVerify()` that
 * used to run here checked only the signature, so a refresh token (or a token for another audience
 * signed with the same secret) was accepted as an access token on these routes.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import type { JWTPayload } from '@/services/auth-service';
import { looksLikeApiKey } from '@/utils/api-key-format';
import { getHeaderString } from '@/utils/type-guards';

export interface AuthenticateDecoratorDeps {
  verifyToken(token: string): Promise<JWTPayload | null>;
  verifyApiKey(apiKey: string): Promise<JWTPayload | null>;
}

function hasUpstreamIdentity(request: FastifyRequest): boolean {
  const extendedRequest = request as ExtendedFastifyRequest;
  if (
    typeof extendedRequest.userId === 'string' &&
    extendedRequest.userId.length > 0 &&
    typeof extendedRequest.organizationId === 'string' &&
    extendedRequest.organizationId.length > 0
  ) {
    return true;
  }

  const user = request.user as { userId?: unknown; organizationId?: unknown } | undefined;
  if (
    user &&
    typeof user === 'object' &&
    typeof user.userId === 'string' &&
    user.userId.length > 0 &&
    typeof user.organizationId === 'string' &&
    user.organizationId.length > 0
  ) {
    extendedRequest.userId = user.userId;
    extendedRequest.organizationId = user.organizationId;
    return true;
  }

  return false;
}

function attachPrincipal(request: FastifyRequest, payload: JWTPayload): void {
  const extendedRequest = request as ExtendedFastifyRequest;
  (request as { user: unknown }).user = { ...payload, organizationId: payload.organizationId };
  extendedRequest.userId = payload.userId;
  extendedRequest.organizationId = payload.organizationId;
}

function unauthorized(reply: FastifyReply, message: string): FastifyReply {
  reply.code(401).send({ error: 'Unauthorized', message });
  return reply;
}

export function createAuthenticateDecorator(loadDeps: () => Promise<AuthenticateDecoratorDeps>) {
  return async function authenticate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply | void> {
    // Respect upstream authentication context (api-key-auth middleware).
    // Re-authenticating here can override tenant identity and cause cross-tenant cache pollution.
    if (hasUpstreamIdentity(request)) {
      return;
    }

    const rawAuthorization = getHeaderString(request.headers, 'authorization');
    const apiKeyHeader = getHeaderString(request.headers, 'x-api-key');
    const bearer =
      rawAuthorization && rawAuthorization.toLowerCase().startsWith('bearer ')
        ? rawAuthorization.substring(7).trim()
        : null;

    let apiKey: string | null = null;
    if (rawAuthorization && looksLikeApiKey(rawAuthorization)) {
      apiKey = rawAuthorization;
    } else if (bearer && looksLikeApiKey(bearer)) {
      apiKey = bearer;
    } else if (apiKeyHeader) {
      apiKey = apiKeyHeader;
    }

    let deps: AuthenticateDecoratorDeps;
    try {
      deps = await loadDeps();
    } catch (error) {
      request.log.error({ error }, 'Authentication failed: verifier unavailable');
      return unauthorized(reply, 'Authentication failed');
    }

    if (!apiKey && bearer) {
      let payload: JWTPayload | null;
      try {
        payload = await deps.verifyToken(bearer);
      } catch (error) {
        request.log.error({ error }, 'Authentication failed while verifying token');
        return unauthorized(reply, 'Authentication failed');
      }
      if (!payload || !payload.organizationId) {
        request.log.warn('Authentication failed: invalid access token');
        return unauthorized(reply, 'Invalid or missing authentication credentials');
      }
      attachPrincipal(request, payload);
      return;
    }

    if (!apiKey) {
      request.log.warn('Authentication failed: credentials missing');
      return unauthorized(reply, 'Invalid or missing authentication credentials');
    }

    try {
      const payload = await deps.verifyApiKey(apiKey);
      if (!payload) {
        request.log.warn('Authentication failed: invalid API key');
        return unauthorized(reply, 'Invalid API key');
      }
      attachPrincipal(request, payload);
      return;
    } catch (apiKeyError) {
      request.log.error({ apiKeyError }, 'Authentication failed while processing API key');
      return unauthorized(reply, 'Authentication failed');
    }
  };
}
