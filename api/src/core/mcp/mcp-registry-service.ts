// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Organization MCP servers (R3-09): register, discover, approve with a pin, connect.
 *
 * - Register: the URL must be https (http only in development or test with the private-egress
 *   escape), carry no credentials and not be an internal host; the first connection, through the
 *   egress guard, must succeed before anything is stored, so a URL that resolves into the internal
 *   network is refused at registration and again at every later connection.
 * - The OAuth client secret is sealed with the BYOK envelope (KEK-wrapped data key, context naming
 *   the organization and the server) and opened only to fetch a token.
 * - Discover records what the server lists: new tools wait for approval; an approved tool whose
 *   description or input schema changed is blocked.
 * - Approve pins the definition the administrator saw (its digests), with the risk classes the
 *   administrator declares for the policy engine.
 */

import { randomUUID } from 'node:crypto';
import { isForbiddenIp, safeFetch } from '@/broadcast/infrastructure/destinations/safe-http';
import { openCredential, sealCredential } from '@/core/byok/envelope-cipher';
import { resolveKekProvider, type KeyWrapContext } from '@/core/byok/kek-provider';
import { digestOf } from '@/core/agents/policy/tool-receipts';
import { isRiskClass, type ToolRiskClass } from '@/core/agents/policy/tool-risk';
import { McpHttpClient, type HttpTransport, type McpLiveTool } from './mcp-http-client';
import { assertSecureEndpoint, forgetMcpToken, mcpAccessToken } from './mcp-oauth';
import { mcpServerStore, type LiveToolWithDigests, type McpServerRecord, type McpToolRecord } from './mcp-server-store';

export class McpRegistryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'McpRegistryError';
  }
}

/** `MCP_ORGANIZATION_SERVERS` (default on): off hides the routes (404) and offers no tenant MCP tool. */
export function organizationMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_ORGANIZATION_SERVERS?.trim().toLowerCase() !== 'off';
}

const SERVER_NAME = /^[a-z][a-z0-9_]{0,15}$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const INTERNAL_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.svc|.*\.cluster\.local|metadata\.google\.internal)$/i;

export function mcpToolFullName(serverName: string, toolName: string): string {
  return `mcp__${serverName}__${toolName}`;
}

export function withDigests(tool: McpLiveTool): LiveToolWithDigests {
  return { ...tool, descriptionDigest: digestOf(tool.description), schemaDigest: digestOf(tool.inputSchema) };
}

/** Syntactic checks of a server URL; the egress guard checks the resolved address on every request. */
export function assertRegistrableUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try {
    url = assertSecureEndpoint(raw, env);
  } catch (error) {
    throw new McpRegistryError(400, 'mcp_server_url_invalid', error instanceof Error ? error.message : 'invalid URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const literalIp = /^[\d.]+$/.test(host) || host.includes(':');
  if ((literalIp && isForbiddenIp(host)) || INTERNAL_HOST.test(host)) {
    throw new McpRegistryError(400, 'mcp_server_url_refused', 'The URL points to an internal or private address.');
  }
  return url.toString();
}

function secretContext(organizationId: string, serverId: string): KeyWrapContext {
  return { organizationId, provider: 'mcp-oauth', credentialId: serverId, version: 1 };
}

function kekOrThrow() {
  let kek: ReturnType<typeof resolveKekProvider>;
  try {
    kek = resolveKekProvider();
  } catch {
    throw new McpRegistryError(503, 'mcp_kek_unavailable', 'The key-encryption service is not available.');
  }
  if (!kek) throw new McpRegistryError(400, 'mcp_oauth_requires_kek', 'OAuth servers need the key-encryption service (BYOK_KEK_PROVIDER).');
  return kek;
}

interface RegisterInput {
  name: string;
  url: string;
  oauth?: { clientId: string; clientSecret: string; tokenEndpoint?: string; scopes?: string };
}

/** The server as it will be stored, with its OAuth client secret sealed under a fresh id. */
async function draftServer(organizationId: string, input: RegisterInput, url: string): Promise<McpServerRecord> {
  const id = randomUUID();
  const oauth = input.oauth;
  const sealedSecret = oauth ? await sealCredential(oauth.clientSecret, secretContext(organizationId, id), kekOrThrow()) : null;
  return {
    id,
    organizationId,
    name: input.name,
    url,
    authType: oauth ? 'oauth_client_credentials' : 'none',
    oauthTokenEndpoint: oauth?.tokenEndpoint ?? null,
    oauthClientId: oauth?.clientId ?? null,
    oauthScopes: oauth?.scopes ?? null,
    sealedSecret,
    status: 'active',
    createdAt: new Date(),
  };
}

export class McpRegistryService {
  constructor(private readonly http?: HttpTransport) {}

  /** A client for the server, with its OAuth token provider when it has one. */
  clientFor(server: McpServerRecord): McpHttpClient {
    const http = this.http;
    const token =
      server.authType === 'oauth_client_credentials'
        ? () =>
            mcpAccessToken(http ?? safeFetch, {
              cacheKey: server.id,
              serverUrl: server.url,
              ...(server.oauthTokenEndpoint ? { tokenEndpoint: server.oauthTokenEndpoint } : {}),
              clientId: server.oauthClientId ?? '',
              clientSecret: () => this.openSecret(server),
              ...(server.oauthScopes ? { scopes: server.oauthScopes } : {}),
            })
        : undefined;
    return new McpHttpClient(server.url, { ...(http ? { http } : {}), ...(token ? { token } : {}) });
  }

  async register(organizationId: string, input: RegisterInput, actor: string | null): Promise<{ server: McpServerRecord; tools: McpToolRecord[] }> {
    if (!SERVER_NAME.test(input.name)) {
      throw new McpRegistryError(400, 'mcp_server_name_invalid', 'name: lowercase letters, digits and _, 1 to 16 characters, starting with a letter.');
    }
    const url = assertRegistrableUrl(input.url);
    if (input.oauth?.tokenEndpoint) assertRegistrableUrl(input.oauth.tokenEndpoint);
    const draft = await draftServer(organizationId, input, url);
    // Nothing is stored before the first connection, through the egress guard, succeeded.
    const live = await this.listLive(draft);
    await mcpServerStore.insertServer({
      id: draft.id,
      organizationId,
      name: draft.name,
      url,
      authType: draft.authType,
      ...(draft.oauthTokenEndpoint ? { oauthTokenEndpoint: draft.oauthTokenEndpoint } : {}),
      ...(draft.oauthClientId ? { oauthClientId: draft.oauthClientId } : {}),
      ...(draft.oauthScopes ? { oauthScopes: draft.oauthScopes } : {}),
      ...(draft.sealedSecret ? { sealedSecret: draft.sealedSecret } : {}),
      createdBy: actor,
    });
    await mcpServerStore.recordLiveTools(organizationId, draft.id, live);
    return { server: draft, tools: await mcpServerStore.listTools(organizationId, draft.id) };
  }

  async discover(organizationId: string, serverId: string): Promise<McpToolRecord[]> {
    const server = await this.requireServer(organizationId, serverId);
    await mcpServerStore.recordLiveTools(organizationId, serverId, await this.listLive(server));
    return mcpServerStore.listTools(organizationId, serverId);
  }

  async approve(
    organizationId: string,
    serverId: string,
    toolName: string,
    seen: { descriptionDigest: string; schemaDigest: string },
    riskClasses: readonly string[],
    actor: string | null
  ): Promise<McpToolRecord> {
    const server = await this.requireServer(organizationId, serverId);
    const classes = riskClasses.filter(isRiskClass) as ToolRiskClass[];
    if (classes.length !== riskClasses.length) throw new McpRegistryError(400, 'mcp_risk_class_invalid', 'Unknown risk class.');
    const live = (await this.listLive(server)).find((tool) => tool.name === toolName);
    if (!live) throw new McpRegistryError(404, 'mcp_tool_not_found', 'The server does not list this tool.');
    if (live.descriptionDigest !== seen.descriptionDigest || live.schemaDigest !== seen.schemaDigest) {
      throw new McpRegistryError(409, 'mcp_tool_definition_changed', 'The tool definition changed since it was listed; list it again.');
    }
    await mcpServerStore.recordLiveTools(organizationId, serverId, [live]);
    const approved = await mcpServerStore.approveTool(organizationId, serverId, toolName, seen, classes, actor, {
      description: live.description,
      inputSchema: live.inputSchema,
    });
    if (!approved) throw new McpRegistryError(409, 'mcp_tool_definition_changed', 'The tool definition changed since it was listed; list it again.');
    return approved;
  }

  async remove(organizationId: string, serverId: string): Promise<void> {
    if (!(await mcpServerStore.deleteServer(organizationId, serverId))) {
      throw new McpRegistryError(404, 'mcp_server_not_found', 'MCP server not found.');
    }
    forgetMcpToken(serverId);
  }

  async requireServer(organizationId: string, serverId: string): Promise<McpServerRecord> {
    const server = /^[0-9a-f-]{36}$/i.test(serverId) ? await mcpServerStore.getServer(organizationId, serverId) : null;
    if (!server) throw new McpRegistryError(404, 'mcp_server_not_found', 'MCP server not found.');
    return server;
  }

  /** The tools the server lists now, with their digests; tool names a provider cannot take are dropped. */
  async listLive(server: McpServerRecord, client: McpHttpClient = this.clientFor(server)): Promise<LiveToolWithDigests[]> {
    try {
      const tools = await client.listTools();
      return tools.filter((tool) => TOOL_NAME.test(tool.name)).map(withDigests);
    } catch (error) {
      throw toRegistryError(error);
    }
  }

  private async openSecret(server: McpServerRecord): Promise<string> {
    if (!server.sealedSecret) throw new McpRegistryError(500, 'mcp_secret_missing', 'The server has no stored client secret.');
    return openCredential(server.sealedSecret, secretContext(server.organizationId, server.id), kekOrThrow());
  }
}

function toRegistryError(error: unknown): McpRegistryError {
  if (error instanceof McpRegistryError) return error;
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'EgressBlockedError') return new McpRegistryError(422, 'mcp_server_url_refused', 'The MCP server address is not allowed (internal or private network).');
  if (name === 'McpOAuthError') return new McpRegistryError(502, 'mcp_oauth_failed', message.slice(0, 300));
  return new McpRegistryError(502, 'mcp_server_unreachable', `The MCP server could not be used: ${message.slice(0, 300)}`);
}

export const mcpRegistryService = new McpRegistryService();
