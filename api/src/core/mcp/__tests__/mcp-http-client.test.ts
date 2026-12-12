// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-09: the MCP Streamable HTTP client and its OAuth 2.1 token, against a simulated server; and
 * the egress guard, with the real `safeFetch`, refusing an internal address at connect time.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EgressBlockedError } from '@/broadcast/infrastructure/destinations/safe-http';
import { McpHttpClient, McpProtocolError, parseRpcBody } from '../mcp-http-client';
import { assertSecureEndpoint, discoverTokenEndpoint, forgetMcpToken, mcpAccessToken } from '../mcp-oauth';
import { assertRegistrableUrl, mcpToolFullName, withDigests } from '../mcp-registry-service';
import { fakeMcpServer } from './fake-mcp-server';

// The egress guard's local-testing escape (private addresses allowed) must be off for these cases.
let escape: string | undefined;
beforeEach(() => {
  escape = process.env.BROADCAST_EGRESS_ALLOW_PRIVATE;
  delete process.env.BROADCAST_EGRESS_ALLOW_PRIVATE;
});
afterEach(() => {
  if (escape !== undefined) process.env.BROADCAST_EGRESS_ALLOW_PRIVATE = escape;
});

const TOOL = { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };

describe('MCP HTTP client', () => {
  it('initializes, keeps the session, lists tools (JSON and SSE) and calls one', async () => {
    const server = fakeMcpServer({ origin: 'https://mcp.example.test' });
    server.tools = [TOOL];
    const seen: Array<Record<string, string> | undefined> = [];
    const client = new McpHttpClient('https://mcp.example.test/mcp', {
      http: async (url, init) => {
        seen.push(init.headers);
        return server.transport(url, init);
      },
    });
    expect(await client.listTools()).toEqual([TOOL]);
    server.sse = true;
    expect(await client.listTools()).toEqual([TOOL]);
    expect(await client.callTool('echo', { text: 'hi' })).toEqual({ isError: false, text: 'echo ran with {"text":"hi"}' });
    // After initialize every request carries the session and the protocol version.
    expect(seen.at(-1)).toMatchObject({ 'mcp-session-id': 'session-1', 'mcp-protocol-version': '2025-06-18' });
  });

  it('parses JSON-RPC errors and refuses a missing response', () => {
    expect(() => parseRpcBody('{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"no"}}', 'application/json', 3)).toThrow(McpProtocolError);
    expect(() => parseRpcBody('{"jsonrpc":"2.0","id":4,"result":{}}', 'application/json', 3)).toThrow(/no JSON-RPC response/);
  });

  it('the real egress guard refuses an MCP server on a private, loopback or metadata address', async () => {
    for (const url of ['https://127.0.0.1:9/mcp', 'https://10.1.2.3/mcp', 'https://169.254.169.254/mcp', 'https://[::1]/mcp']) {
      await expect(new McpHttpClient(url).listTools(), url).rejects.toBeInstanceOf(EgressBlockedError);
    }
  });

  it('refuses internal or insecure URLs at registration', () => {
    expect(assertRegistrableUrl('https://mcp.example.test/mcp')).toBe('https://mcp.example.test/mcp');
    for (const url of ['http://mcp.example.test', 'https://user:pw@mcp.example.test', 'https://192.168.0.1', 'https://db.svc', 'not a url']) {
      expect(() => assertRegistrableUrl(url), url).toThrow();
    }
    expect(() => assertSecureEndpoint('http://x.example.test', {} as NodeJS.ProcessEnv)).toThrow(/https/);
  });

  it('pins a tool by the digests of its description and schema, and names it per server', () => {
    const pinned = withDigests(TOOL);
    expect(withDigests({ ...TOOL, inputSchema: { properties: { text: { type: 'string' } }, type: 'object' } }).schemaDigest).toBe(pinned.schemaDigest);
    expect(withDigests({ ...TOOL, description: 'Echo!' }).descriptionDigest).not.toBe(pinned.descriptionDigest);
    expect(mcpToolFullName('crm', 'echo')).toBe('mcp__crm__echo');
  });
});

describe('MCP OAuth 2.1 (client credentials)', () => {
  it('discovers the token endpoint, sends the resource indicator and caches the token', async () => {
    const secret = ['oauth', 'test', 'secret'].join('-');
    const server = fakeMcpServer({ origin: 'https://mcp.example.test', oauth: { clientId: 'cid', clientSecret: secret, token: 'tok' } });
    expect(await discoverTokenEndpoint(server.transport, 'https://mcp.example.test/mcp')).toBe('https://mcp.example.test/auth/token');
    const config = { cacheKey: 'srv-1', serverUrl: 'https://mcp.example.test/mcp', clientId: 'cid', clientSecret: async () => secret };
    forgetMcpToken('srv-1');
    expect(await mcpAccessToken(server.transport, config)).toBe('tok');
    expect(await mcpAccessToken(server.transport, config)).toBe('tok');
    expect(server.tokenRequests).toHaveLength(1);
    expect(server.tokenRequests[0].get('resource')).toBe('https://mcp.example.test/mcp');
    forgetMcpToken('srv-1');
    await expect(mcpAccessToken(server.transport, { ...config, clientSecret: async () => 'wrong-secret' })).rejects.toThrow(/401/);
  });
});
