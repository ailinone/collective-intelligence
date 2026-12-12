// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Central API-key scope check, applied to every request authenticated with an API key.
 *
 * `ApiKey.permissions` used to be allow-by-default and consulted by a single route, so a key
 * created "read only" could still mutate anything its owner could. This hook gives the column a
 * meaning everywhere:
 *
 *  - SCOPED keys carry an explicit list of scopes, either as a JSON array (`["chat:write"]`) or as
 *    `{ "scopes": [...] }`. Deny by default: a request is admitted only if one scope covers it.
 *  - LEGACY keys carry the old boolean flags (`{ "write": false }`, `{ "admin": false }`). Their
 *    explicit denials are honoured on every route (a `write: false` key gets 403 on POST, PUT,
 *    PATCH and DELETE; an `admin: false` key gets 403 under `/v1/admin`). Anything not denied keeps
 *    the previous behaviour.
 *  - UNSCOPED keys (no permissions at all) keep the previous behaviour while
 *    `API_KEY_UNSCOPED_MODE=allow` (the default, so existing clients do not break) and are refused
 *    with `API_KEY_UNSCOPED_MODE=deny`. Every request they make is counted in
 *    `ci_api_key_unscoped_requests_total{family}` so the switch can be planned from data.
 *
 * Scope grammar: `<family>:<read|write>`, where `<family>` is the first path segment after
 * `/v1/` (`chat`, `responses`, `embeddings`, `images`, `admin`, `api-keys`, ...) and the action is
 * `read` for GET/HEAD/OPTIONS and `write` otherwise. Wildcards: `*` (everything), `<family>:*`,
 * `*:read`, `*:write`. `<family>:write` also covers reads of that family.
 *
 * `API_KEY_LEGACY_PERMISSION_DENIALS=off` stops honouring the legacy `false` flags outside the
 * route that always did (rollback only).
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import promClient from 'prom-client';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'api-key-scope-gate' });

export type ApiKeyPermissionKind =
  | { kind: 'unscoped' }
  | { kind: 'legacy_flags'; denyWrite: boolean; denyAdmin: boolean }
  | { kind: 'scoped'; scopes: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scopeList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/** How a key's `permissions` column is to be read. */
export function classifyApiKeyPermissions(permissions: unknown): ApiKeyPermissionKind {
  const fromArray = scopeList(permissions);
  if (fromArray) {
    return { kind: 'scoped', scopes: fromArray };
  }
  if (!isRecord(permissions)) {
    return { kind: 'unscoped' };
  }
  const fromObject = scopeList(permissions.scopes);
  if (fromObject) {
    return { kind: 'scoped', scopes: fromObject };
  }
  const denyWrite = permissions.write === false;
  const denyAdmin = permissions.admin === false;
  if (Object.keys(permissions).length === 0) {
    return { kind: 'unscoped' };
  }
  return { kind: 'legacy_flags', denyWrite, denyAdmin };
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function pathOf(url: string): string {
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

/** The route family a path belongs to: first segment after `/v1/` (or the top-level segment). */
export function routeFamily(url: string): string {
  const segments = pathOf(url).split('/').filter(Boolean);
  if (segments[0] === 'v1') {
    return (segments[1] ?? 'root').toLowerCase();
  }
  return (segments[0] ?? 'root').toLowerCase();
}

export function requiredScope(method: string, url: string): string {
  const action = READ_METHODS.has(method.toUpperCase()) ? 'read' : 'write';
  return `${routeFamily(url)}:${action}`;
}

/** True when one of `scopes` admits `required` (`<family>:<action>`). */
export function scopesCover(scopes: readonly string[], required: string): boolean {
  const [family, action] = required.split(':');
  for (const scope of scopes) {
    if (scope === '*' || scope === '*:*' || scope === required) return true;
    if (scope === `${family}:*` || scope === `*:${action}`) return true;
    if (action === 'read' && (scope === `${family}:write` || scope === '*:write')) return true;
  }
  return false;
}

export type UnscopedKeyMode = 'allow' | 'deny';

export function resolveUnscopedKeyMode(): UnscopedKeyMode {
  return (process.env.API_KEY_UNSCOPED_MODE ?? '').trim().toLowerCase() === 'deny'
    ? 'deny'
    : 'allow';
}

function legacyDenialsEnforced(): boolean {
  return (process.env.API_KEY_LEGACY_PERMISSION_DENIALS ?? '').trim().toLowerCase() !== 'off';
}

const unscopedTotal =
  (promClient.register.getSingleMetric('ci_api_key_unscoped_requests_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ci_api_key_unscoped_requests_total',
    help: 'Requests authenticated with an API key that carries no explicit scopes, by route family and key kind',
    labelNames: ['family', 'kind', 'outcome'],
  });

const scopeDeniedTotal =
  (promClient.register.getSingleMetric('ci_api_key_scope_denied_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ci_api_key_scope_denied_total',
    help: 'Requests refused because the API key scopes do not cover the route',
    labelNames: ['family', 'reason'],
  });

function safeInc(counter: promClient.Counter<string>, labels: Record<string, string>): void {
  try {
    counter.inc(labels);
  } catch {
    // A metrics fault must not change the authorization result.
  }
}

function deny(
  reply: FastifyReply,
  code: string,
  message: string,
  required: string
): FastifyReply {
  return reply.status(403).send({
    error: { code, message, type: 'permission_error', required_scope: required },
  });
}

/**
 * Global hook, registered after authentication. Requests not authenticated with an API key (user
 * sessions, service tokens, public routes) are not affected.
 */
export async function apiKeyScopeGate(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const apiKey = (request as ExtendedFastifyRequest).apiKey;
  if (!apiKey) {
    return;
  }

  const url = request.url || '';
  const family = routeFamily(url);
  const required = requiredScope(request.method, url);
  const permission = classifyApiKeyPermissions(apiKey.permissions);

  if (permission.kind === 'scoped') {
    if (scopesCover(permission.scopes, required)) {
      return;
    }
    safeInc(scopeDeniedTotal, { family, reason: 'not_granted' });
    log.warn(
      { apiKeyId: apiKey.id, required, method: request.method, family },
      'API key scope denied'
    );
    return deny(reply, 'api_key_scope_denied', `API key is not granted the scope ${required}`, required);
  }

  if (permission.kind === 'legacy_flags' && legacyDenialsEnforced()) {
    const isWrite = required.endsWith(':write');
    if ((permission.denyWrite && isWrite) || (permission.denyAdmin && family === 'admin')) {
      safeInc(scopeDeniedTotal, { family, reason: 'legacy_flag' });
      log.warn(
        { apiKeyId: apiKey.id, required, method: request.method, family },
        'API key permission flag denied the request'
      );
      return deny(
        reply,
        'api_key_scope_denied',
        permission.denyAdmin && family === 'admin'
          ? 'API key does not have admin permission'
          : 'API key does not have write permission',
        required
      );
    }
  }

  const mode = resolveUnscopedKeyMode();
  safeInc(unscopedTotal, {
    family,
    kind: permission.kind,
    outcome: mode === 'deny' ? 'denied' : 'allowed',
  });
  if (mode === 'deny') {
    return deny(
      reply,
      'api_key_scope_required',
      'API key has no explicit scopes; create a key with scopes for this route',
      required
    );
  }
}
