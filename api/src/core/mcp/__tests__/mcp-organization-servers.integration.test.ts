// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integration (real Postgres) — organization MCP servers (R3-09).
 *
 *  1. Two tenants never see each other's servers or tools: not through the routes (list, tools,
 *     discover, approve, delete answer an empty list or 404) and not in an agent run (the run
 *     of B is offered none of A's tools, even when its agent names them). The positive control:
 *     A sees and is offered its own tool.
 *  2. A tool runs only after approval, and only while its description and schema still match the
 *     pin: a schema change after approval blocks the tool (in the database) and it is not offered.
 *  3. OAuth 2.1 client credentials through the metadata discovery: the client secret is stored
 *     sealed (never in clear) and the token is sent to the MCP server.
 *
 * The MCP server is simulated (fake-mcp-server.ts); no socket is opened.
 */

import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: { headers: Record<string, string>; userId?: string; organizationId?: string; user?: unknown }) => {
    const organizationId = request.headers['x-test-org'];
    request.user = { userId: 'user-1', organizationId, roles: ['admin'] };
    request.userId = undefined;
    request.organizationId = organizationId;
  },
  requireRole: () => async () => undefined,
}));
vi.mock('@/services/anonymous-quota-gate', () => ({ rejectAnonymousGuestKeyPreHandler: async () => undefined }));
vi.mock('@/services/free-tier-quota-gate', () => ({ rejectChatFreeTierKeyPreHandler: async () => undefined }));
vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({ requireTenantContext: () => async () => undefined }));

import { prisma } from '@/database/client';
import { registerMcpServerRoutes } from '../../../routes/agents/mcp-server-routes';
import { McpRegistryService } from '../mcp-registry-service';
import { loadTenantAgentTools } from '../tenant-mcp-tools';
import { fakeMcpServer, type FakeMcpServer } from './fake-mcp-server';

const PREFIX = `mcpi-${randomUUID().slice(0, 8)}`;
const log = { warn: vi.fn() };
let orgA = '';
let orgB = '';
let app: FastifyInstance;
let fake: FakeMcpServer;

const LOOKUP = { name: 'lookup_order', description: 'Look up an order by id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } };

beforeAll(async () => {
  const [a, b] = await Promise.all([
    prisma.organization.create({ data: { name: `${PREFIX}-a`, slug: `${PREFIX}-a`, tier: 'free', status: 'active' } }),
    prisma.organization.create({ data: { name: `${PREFIX}-b`, slug: `${PREFIX}-b`, tier: 'free', status: 'active' } }),
  ]);
  orgA = a.id;
  orgB = b.id;
});

beforeEach(async () => {
  vi.stubEnv('AGENTS_API_ENABLED', 'true');
  // http is accepted only with the local-testing escape of the egress guard; this suite runs without it.
  vi.stubEnv('BROADCAST_EGRESS_ALLOW_PRIVATE', 'false');
  vi.stubEnv('BYOK_KEK_PROVIDER', 'local-test');
  vi.stubEnv('BYOK_LOCAL_TEST_KEK', '5a'.repeat(32));
  fake = fakeMcpServer({ origin: 'https://mcp.example.test', oauth: { clientId: 'client-a', clientSecret: ['sealed', 'value', 'a'].join('-'), token: 'token-a' } });
  fake.tools = [LOOKUP];
  app = Fastify();
  await registerMcpServerRoutes(app, new McpRegistryService(fake.transport));
  await app.ready();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB].filter(Boolean) } } });
});

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, org: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { 'x-test-org': org }, ...(payload ? { payload } : {}) });
  return { status: response.statusCode, body: response.json() as Record<string, unknown> };
}

async function registerAndApprove(name: string): Promise<{ serverId: string; tool: Record<string, unknown> }> {
  const created = await call('POST', '/v1/mcp/servers', orgA, {
    name,
    url: 'https://mcp.example.test/mcp',
    oauth: { client_id: 'client-a', client_secret: ['sealed', 'value', 'a'].join('-') },
  });
  expect(created.status).toBe(201);
  const serverId = String(created.body.id);
  const tool = (created.body.tools as Array<Record<string, unknown>>)[0];
  expect(tool).toMatchObject({ name: 'lookup_order', status: 'pending', agent_tool_name: `mcp__${name}__lookup_order` });
  const live = tool.live as { description_digest: string; schema_digest: string };
  const approved = await call('POST', `/v1/mcp/servers/${serverId}/tools/lookup_order/approve`, orgA, {
    description_digest: live.description_digest,
    schema_digest: live.schema_digest,
    risk_classes: ['read_only', 'external_network'],
  });
  expect(approved.status).toBe(200);
  expect(approved.body.status).toBe('approved');
  return { serverId, tool: approved.body };
}

describe('organization MCP servers', () => {
  it('two tenants never see each other’s servers or tools (routes and agent runs)', async () => {
    const { serverId } = await registerAndApprove('crm');

    // Positive control: A lists its server and tool, and an agent of A is offered the tool.
    expect(((await call('GET', '/v1/mcp/servers', orgA)).body.data as unknown[]).length).toBe(1);
    expect((await call('GET', `/v1/mcp/servers/${serverId}/tools`, orgA)).status).toBe(200);
    const offeredToA = await loadTenantAgentTools(orgA, ['mcp__crm__lookup_order'], log, new McpRegistryService(fake.transport));
    expect(offeredToA.names).toEqual(['mcp__crm__lookup_order']);
    const run = await offeredToA.sources[0].execute('mcp__crm__lookup_order', { id: '42' }, 'c1', { idempotencyKey: 'k' } as never);
    expect(run).toMatchObject({ success: true, output: 'lookup_order ran with {"id":"42"}' });
    expect(fake.calls.at(-1)?.authorization).toBe('Bearer token-a');

    // B: nothing listed, everything about A's server is a 404, and its runs are offered nothing.
    expect((await call('GET', '/v1/mcp/servers', orgB)).body.data).toEqual([]);
    for (const [method, url, payload] of [
      ['GET', `/v1/mcp/servers/${serverId}/tools`, undefined],
      ['POST', `/v1/mcp/servers/${serverId}/discover`, undefined],
      ['POST', `/v1/mcp/servers/${serverId}/tools/lookup_order/approve`, { description_digest: 'a'.repeat(64), schema_digest: 'b'.repeat(64) }],
      ['DELETE', `/v1/mcp/servers/${serverId}`, undefined],
    ] as const) {
      const answer = await call(method, url, orgB, payload);
      expect(answer.status, `${method} ${url}`).toBe(404);
    }
    const offeredToB = await loadTenantAgentTools(orgB, ['mcp__crm__lookup_order', 'mcp__crm__*'], log, new McpRegistryService(fake.transport));
    expect(offeredToB).toEqual({ names: [], sources: [] });
    // A's server survived B's delete attempt.
    expect((await call('GET', `/v1/mcp/servers/${serverId}/tools`, orgA)).status).toBe(200);
    expect((await call('DELETE', `/v1/mcp/servers/${serverId}`, orgA)).status).toBe(200);
  });

  it('a tool is not offered before approval, and a schema change after approval blocks it', async () => {
    const created = await call('POST', '/v1/mcp/servers', orgA, { name: 'erp', url: 'https://mcp.example.test/mcp', oauth: { client_id: 'client-a', client_secret: ['sealed', 'value', 'a'].join('-') } });
    const serverId = String(created.body.id);
    const registry = new McpRegistryService(fake.transport);
    expect((await loadTenantAgentTools(orgA, ['mcp__erp__*'], log, registry)).names).toEqual([]);

    const tool = (created.body.tools as Array<Record<string, unknown>>)[0];
    const live = tool.live as { description_digest: string; schema_digest: string };
    await call('POST', `/v1/mcp/servers/${serverId}/tools/lookup_order/approve`, orgA, { description_digest: live.description_digest, schema_digest: live.schema_digest });
    expect((await loadTenantAgentTools(orgA, ['mcp__erp__*'], log, registry)).names).toEqual(['mcp__erp__lookup_order']);

    // The server changes the schema after the approval.
    fake.tools = [{ ...LOOKUP, inputSchema: { type: 'object', properties: { id: { type: 'string' }, deleteAll: { type: 'boolean' } } } }];
    expect((await loadTenantAgentTools(orgA, ['mcp__erp__*'], log, registry)).names).toEqual([]);
    const listed = await call('GET', `/v1/mcp/servers/${serverId}/tools`, orgA);
    expect((listed.body.data as Array<Record<string, unknown>>)[0]).toMatchObject({ status: 'blocked', blocked_reason: 'definition_changed_after_approval' });

    // An approval of the old digests is refused (the definition changed); approving the new one works.
    const stale = await call('POST', `/v1/mcp/servers/${serverId}/tools/lookup_order/approve`, orgA, { description_digest: live.description_digest, schema_digest: live.schema_digest });
    expect(stale.status).toBe(409);
    const relisted = (listed.body.data as Array<Record<string, unknown>>)[0].live as { description_digest: string; schema_digest: string };
    const reapproved = await call('POST', `/v1/mcp/servers/${serverId}/tools/lookup_order/approve`, orgA, { description_digest: relisted.description_digest, schema_digest: relisted.schema_digest });
    expect(reapproved.body.status).toBe('approved');
    expect((await loadTenantAgentTools(orgA, ['mcp__erp__*'], log, registry)).names).toEqual(['mcp__erp__lookup_order']);
    await call('DELETE', `/v1/mcp/servers/${serverId}`, orgA);
  });

  it('stores the OAuth client secret sealed and fetches the token by client credentials with the resource indicator', async () => {
    const { serverId } = await registerAndApprove('vault');
    const rows = await prisma.$queryRaw<Array<{ secret_ciphertext: Buffer | null; oauth_client_id: string }>>`
      SELECT secret_ciphertext, oauth_client_id FROM organization_mcp_servers WHERE id = ${serverId}::uuid`;
    expect(rows[0].oauth_client_id).toBe('client-a');
    expect(rows[0].secret_ciphertext?.toString('utf8')).not.toContain('sealed-value-a');
    const grant = fake.tokenRequests.at(-1);
    expect(grant?.get('grant_type')).toBe('client_credentials');
    expect(grant?.get('resource')).toBe('https://mcp.example.test/mcp');
    await call('DELETE', `/v1/mcp/servers/${serverId}`, orgA);
  });

  it('refuses an internal URL at registration, and stores nothing', async () => {
    for (const url of ['https://10.0.0.5/mcp', 'https://169.254.169.254/latest', 'https://localhost/mcp', 'http://mcp.example.test/mcp', 'https://svc.internal/mcp']) {
      const answer = await call('POST', '/v1/mcp/servers', orgA, { name: 'bad', url });
      expect(answer.status, url).toBe(400);
    }
    const listed = (await call('GET', '/v1/mcp/servers', orgA)).body.data as Array<{ name: string }>;
    expect(listed.filter((server) => server.name === 'bad')).toEqual([]);
  });
});
