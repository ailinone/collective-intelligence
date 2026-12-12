// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OAuth 2.1 for organization MCP servers (R3-09): the client-credentials grant, the server-to-server
 * grant of OAuth 2.1, with the resource indicator (RFC 8707) the MCP authorization spec requires.
 *
 * The token endpoint is the one the organization configured, or the one discovered from the MCP
 * server: protected-resource metadata (RFC 9728, `/.well-known/oauth-protected-resource`) names the
 * authorization server, whose metadata (RFC 8414, `/.well-known/oauth-authorization-server`) names
 * the token endpoint. Every request goes through the egress guard, and in production every
 * endpoint must be https. Tokens are cached in process until 30 s before they expire; the client
 * secret lives only sealed (envelope encryption) in the database and in memory while a token is
 * fetched.
 */

import { isPrivateEgressEscapeHonoured } from '@/broadcast/infrastructure/destinations/safe-http';
import type { HttpTransport } from './mcp-http-client';

interface OAuthClientConfig {
  /** Cache key: one token per registered server. */
  cacheKey: string;
  serverUrl: string;
  tokenEndpoint?: string;
  clientId: string;
  clientSecret: () => Promise<string>;
  scopes?: string;
}

class McpOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthError';
  }
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Drop a cached token (after rotation, revocation or a 401). */
export function forgetMcpToken(cacheKey: string): void {
  tokenCache.delete(cacheKey);
}

/** https only, except in development or test with the private-egress escape. */
export function assertSecureEndpoint(raw: string, env: NodeJS.ProcessEnv = process.env): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpOAuthError(`not a URL: ${raw.slice(0, 200)}`);
  }
  const httpAllowed = isPrivateEgressEscapeHonoured(env);
  if (url.protocol !== 'https:' && !(httpAllowed && url.protocol === 'http:')) {
    throw new McpOAuthError('the endpoint must use https');
  }
  if (url.username || url.password) throw new McpOAuthError('the endpoint must not carry credentials');
  return url;
}

async function getJson(http: HttpTransport, url: string): Promise<Record<string, unknown>> {
  const response = await http(url, { method: 'GET', headers: { accept: 'application/json' }, timeoutMs: 10_000, maxResponseBytes: 256 * 1024 });
  if (response.status !== 200) throw new McpOAuthError(`metadata at ${new URL(url).pathname} answered ${response.status}`);
  try {
    const parsed: unknown = JSON.parse(response.body.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new McpOAuthError('metadata was not a JSON object');
}

/** RFC 9728 then RFC 8414: the token endpoint of the MCP server's authorization server. */
export async function discoverTokenEndpoint(http: HttpTransport, serverUrl: string): Promise<string> {
  const server = assertSecureEndpoint(serverUrl);
  const resource = await getJson(http, `${server.origin}/.well-known/oauth-protected-resource`);
  const issuers = Array.isArray(resource.authorization_servers) ? resource.authorization_servers : [];
  const issuer = typeof issuers[0] === 'string' ? assertSecureEndpoint(issuers[0]) : undefined;
  if (!issuer) throw new McpOAuthError('the protected-resource metadata names no authorization server');
  const path = issuer.pathname === '/' ? '' : issuer.pathname.replace(/\/$/, '');
  const metadata = await getJson(http, `${issuer.origin}/.well-known/oauth-authorization-server${path}`);
  if (typeof metadata.token_endpoint !== 'string') throw new McpOAuthError('the authorization server metadata has no token_endpoint');
  return assertSecureEndpoint(metadata.token_endpoint).toString();
}

/** A bearer token for the server, from the cache or the token endpoint. */
export async function mcpAccessToken(http: HttpTransport, config: OAuthClientConfig, now: () => number = Date.now): Promise<string> {
  const cached = tokenCache.get(config.cacheKey);
  if (cached && cached.expiresAt > now()) return cached.token;
  const endpoint = config.tokenEndpoint ? assertSecureEndpoint(config.tokenEndpoint).toString() : await discoverTokenEndpoint(http, config.serverUrl);
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.clientId,
    client_secret: await config.clientSecret(),
    resource: config.serverUrl,
    ...(config.scopes ? { scope: config.scopes } : {}),
  });
  const response = await http(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    timeoutMs: 10_000,
    maxResponseBytes: 64 * 1024,
  });
  if (response.status !== 200) throw new McpOAuthError(`the token endpoint answered ${response.status}`);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(response.body.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new McpOAuthError('the token response was not JSON');
  }
  const token = typeof body.access_token === 'string' ? body.access_token : '';
  const type = typeof body.token_type === 'string' ? body.token_type.toLowerCase() : '';
  if (!token || type !== 'bearer') throw new McpOAuthError('the token response has no bearer access_token');
  const lifetime = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300;
  tokenCache.set(config.cacheKey, { token, expiresAt: now() + Math.max(0, lifetime - 30) * 1000 });
  return token;
}
