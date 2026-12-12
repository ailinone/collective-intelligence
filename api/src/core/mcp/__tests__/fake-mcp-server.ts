// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { SafeFetchInit, SafeFetchResponse } from '@/broadcast/infrastructure/destinations/safe-http';
import type { HttpTransport, McpLiveTool } from '../mcp-http-client';

/**
 * A simulated MCP server (Streamable HTTP, JSON or SSE answers) with an optional OAuth 2.1
 * authorization server, behind the same transport signature as `safeFetch`. No socket is opened.
 */
export interface FakeMcpServer {
  transport: HttpTransport;
  tools: McpLiveTool[];
  calls: Array<{ name: string; args: Record<string, unknown>; authorization?: string }>;
  tokenRequests: URLSearchParams[];
  /** Answer tool listings as an SSE stream instead of JSON. */
  sse: boolean;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): SafeFetchResponse => ({
  status,
  statusText: '',
  headers: { 'content-type': 'application/json', ...headers },
  body: Buffer.from(JSON.stringify(body)),
  redirects: 0,
});

export function fakeMcpServer(options: { origin: string; oauth?: { clientId: string; clientSecret: string; token: string } }): FakeMcpServer {
  const server: FakeMcpServer = {
    tools: [],
    calls: [],
    tokenRequests: [],
    sse: false,
    transport: async (url: string, init: SafeFetchInit) => {
      const target = new URL(url);
      if (target.pathname === '/.well-known/oauth-protected-resource') {
        return json(200, { resource: `${options.origin}/mcp`, authorization_servers: [`${options.origin}/auth`] });
      }
      if (target.pathname === '/.well-known/oauth-authorization-server/auth') {
        return json(200, { issuer: `${options.origin}/auth`, token_endpoint: `${options.origin}/auth/token` });
      }
      if (target.pathname === '/auth/token') {
        const form = new URLSearchParams(String(init.body ?? ''));
        server.tokenRequests.push(form);
        const ok = options.oauth && form.get('client_id') === options.oauth.clientId && form.get('client_secret') === options.oauth.clientSecret;
        return ok ? json(200, { access_token: options.oauth?.token, token_type: 'Bearer', expires_in: 3600 }) : json(401, { error: 'invalid_client' });
      }
      if (options.oauth && init.headers?.authorization !== `Bearer ${options.oauth.token}`) return json(401, { error: 'unauthorized' });
      const message = JSON.parse(String(init.body ?? '{}')) as { id?: number; method: string; params?: Record<string, unknown> };
      if (message.id === undefined) return { status: 202, statusText: '', headers: {}, body: Buffer.alloc(0), redirects: 0 };
      const result = answer(server, message.method, message.params ?? {}, init.headers?.authorization);
      const payload = { jsonrpc: '2.0', id: message.id, result };
      if (server.sse && message.method === 'tools/list') {
        return {
          status: 200,
          statusText: '',
          headers: { 'content-type': 'text/event-stream' },
          body: Buffer.from(`event: message\ndata: ${JSON.stringify(payload)}\n\n`),
          redirects: 0,
        };
      }
      return json(200, payload, message.method === 'initialize' ? { 'mcp-session-id': 'session-1' } : {});
    },
  };
  return server;
}

function answer(server: FakeMcpServer, method: string, params: Record<string, unknown>, authorization?: string): unknown {
  if (method === 'initialize') return { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
  if (method === 'tools/list') return { tools: server.tools };
  if (method === 'tools/call') {
    const name = String(params.name);
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    server.calls.push({ name, args, ...(authorization ? { authorization } : {}) });
    return { content: [{ type: 'text', text: `${name} ran with ${JSON.stringify(args)}` }], isError: false };
  }
  return {};
}
