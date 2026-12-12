// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Postgres store of the MCP servers and tools an organization registered (R3-09), tables
 * `organization_mcp_servers` and `organization_mcp_tools` (migration 20261129010000).
 *
 * Every query names the organization: a server or tool of another tenant is not found, never
 * returned, so one organization cannot list, approve, call or delete another's tools.
 */

import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { withTenant } from '@/database/tenant-context';
import type { SealedCredential } from '@/core/byok/envelope-cipher';
import type { McpLiveTool } from './mcp-http-client';

export interface McpServerRecord {
  id: string;
  organizationId: string;
  name: string;
  url: string;
  authType: 'none' | 'oauth_client_credentials';
  oauthTokenEndpoint: string | null;
  oauthClientId: string | null;
  oauthScopes: string | null;
  sealedSecret: SealedCredential | null;
  status: 'active' | 'disabled';
  createdAt: Date;
}

type McpToolStatus = 'pending' | 'approved' | 'blocked';

export interface McpToolRecord {
  id: string;
  serverId: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  descriptionDigest: string;
  schemaDigest: string;
  liveDescriptionDigest: string;
  liveSchemaDigest: string;
  status: McpToolStatus;
  riskClasses: string[];
  blockedReason: string | null;
  approvedAt: Date | null;
}

export interface LiveToolWithDigests extends McpLiveTool {
  descriptionDigest: string;
  schemaDigest: string;
}

interface ServerRow {
  id: string;
  organization_id: string;
  name: string;
  url: string;
  auth_type: McpServerRecord['authType'];
  oauth_token_endpoint: string | null;
  oauth_client_id: string | null;
  oauth_scopes: string | null;
  secret_ciphertext: Buffer | null;
  secret_iv: Buffer | null;
  secret_auth_tag: Buffer | null;
  secret_wrapped_dek: Buffer | null;
  secret_kek_provider: SealedCredential['kekProvider'] | null;
  secret_kek_key_id: string | null;
  status: McpServerRecord['status'];
  created_at: Date;
}

interface ToolRow {
  id: string;
  server_id: string;
  tool_name: string;
  description: string;
  input_schema: unknown;
  description_digest: string;
  schema_digest: string;
  live_description_digest: string;
  live_schema_digest: string;
  status: McpToolStatus;
  risk_classes: string[];
  blocked_reason: string | null;
  approved_at: Date | null;
}

const SERVER_COLUMNS = Prisma.raw(`id::text AS id, organization_id::text AS organization_id, name, url, auth_type,
  oauth_token_endpoint, oauth_client_id, oauth_scopes, secret_ciphertext, secret_iv, secret_auth_tag,
  secret_wrapped_dek, secret_kek_provider, secret_kek_key_id, status, created_at`);
const TOOL_COLUMNS = Prisma.raw(`id::text AS id, server_id::text AS server_id, tool_name, description, input_schema,
  description_digest, schema_digest, live_description_digest, live_schema_digest, status, risk_classes,
  blocked_reason, approved_at`);

function serverFromRow(row: ServerRow): McpServerRecord {
  const sealed =
    row.secret_ciphertext && row.secret_iv && row.secret_auth_tag && row.secret_wrapped_dek && row.secret_kek_provider && row.secret_kek_key_id
      ? {
          ciphertext: row.secret_ciphertext,
          iv: row.secret_iv,
          authTag: row.secret_auth_tag,
          wrappedDek: row.secret_wrapped_dek,
          kekProvider: row.secret_kek_provider,
          kekKeyId: row.secret_kek_key_id,
        }
      : null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    url: row.url,
    authType: row.auth_type,
    oauthTokenEndpoint: row.oauth_token_endpoint,
    oauthClientId: row.oauth_client_id,
    oauthScopes: row.oauth_scopes,
    sealedSecret: sealed,
    status: row.status,
    createdAt: row.created_at,
  };
}

function toolFromRow(row: ToolRow): McpToolRecord {
  return {
    id: row.id,
    serverId: row.server_id,
    toolName: row.tool_name,
    description: row.description,
    inputSchema: row.input_schema && typeof row.input_schema === 'object' ? (row.input_schema as Record<string, unknown>) : {},
    descriptionDigest: row.description_digest,
    schemaDigest: row.schema_digest,
    liveDescriptionDigest: row.live_description_digest,
    liveSchemaDigest: row.live_schema_digest,
    status: row.status,
    riskClasses: row.risk_classes,
    blockedReason: row.blocked_reason,
    approvedAt: row.approved_at,
  };
}

interface NewMcpServer {
  id: string;
  organizationId: string;
  name: string;
  url: string;
  authType: McpServerRecord['authType'];
  oauthTokenEndpoint?: string;
  oauthClientId?: string;
  oauthScopes?: string;
  sealedSecret?: SealedCredential;
  createdBy: string | null;
}

function sealedColumns(sealed: SealedCredential | undefined) {
  if (!sealed) return { ciphertext: null, iv: null, authTag: null, wrappedDek: null, kekProvider: null, kekKeyId: null };
  return sealed;
}

export const mcpServerStore = {
  async insertServer(server: NewMcpServer): Promise<void> {
    const s = sealedColumns(server.sealedSecret);
    const oauth = { endpoint: server.oauthTokenEndpoint ?? null, clientId: server.oauthClientId ?? null, scopes: server.oauthScopes ?? null };
    await withTenant(prisma, server.organizationId, (tx) => tx.$executeRaw`
      INSERT INTO organization_mcp_servers
        (id, organization_id, name, url, auth_type, oauth_token_endpoint, oauth_client_id, oauth_scopes,
         secret_ciphertext, secret_iv, secret_auth_tag, secret_wrapped_dek, secret_kek_provider, secret_kek_key_id, created_by)
      VALUES (${server.id}::uuid, ${server.organizationId}::uuid, ${server.name}, ${server.url}, ${server.authType},
         ${oauth.endpoint}, ${oauth.clientId}, ${oauth.scopes},
         ${s.ciphertext}, ${s.iv}, ${s.authTag}, ${s.wrappedDek}, ${s.kekProvider}, ${s.kekKeyId}, ${server.createdBy})`);
  },

  async listServers(organizationId: string): Promise<McpServerRecord[]> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ServerRow[]>`
      SELECT ${SERVER_COLUMNS} FROM organization_mcp_servers
       WHERE organization_id = ${organizationId}::uuid ORDER BY created_at ASC`);
    return rows.map(serverFromRow);
  },

  async getServer(organizationId: string, serverId: string): Promise<McpServerRecord | null> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ServerRow[]>`
      SELECT ${SERVER_COLUMNS} FROM organization_mcp_servers
       WHERE organization_id = ${organizationId}::uuid AND id = ${serverId}::uuid`);
    return rows[0] ? serverFromRow(rows[0]) : null;
  },

  async deleteServer(organizationId: string, serverId: string): Promise<boolean> {
    const deleted = await withTenant(prisma, organizationId, (tx) => tx.$executeRaw`
      DELETE FROM organization_mcp_servers WHERE organization_id = ${organizationId}::uuid AND id = ${serverId}::uuid`);
    return deleted === 1;
  },

  async listTools(organizationId: string, serverId?: string): Promise<McpToolRecord[]> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ToolRow[]>`
      SELECT ${TOOL_COLUMNS} FROM organization_mcp_tools
       WHERE organization_id = ${organizationId}::uuid
         AND (${serverId ?? null}::uuid IS NULL OR server_id = ${serverId ?? null}::uuid)
       ORDER BY tool_name ASC`);
    return rows.map(toolFromRow);
  },

  /**
   * Record what the server lists now. A new tool is `pending`; a pending one takes the new
   * definition; an approved one whose definition no longer matches its pin becomes `blocked`.
   */
  async recordLiveTools(organizationId: string, serverId: string, tools: readonly LiveToolWithDigests[]): Promise<void> {
    await withTenant(prisma, organizationId, async (tx) => {
      for (const tool of tools) {
        await tx.$executeRaw`
          INSERT INTO organization_mcp_tools
            (organization_id, server_id, tool_name, description, input_schema, description_digest, schema_digest,
             live_description_digest, live_schema_digest)
          VALUES (${organizationId}::uuid, ${serverId}::uuid, ${tool.name}, ${tool.description}, ${JSON.stringify(tool.inputSchema)}::jsonb,
             ${tool.descriptionDigest}, ${tool.schemaDigest}, ${tool.descriptionDigest}, ${tool.schemaDigest})
          ON CONFLICT (server_id, tool_name) DO UPDATE SET
            last_seen_at = NOW(),
            live_description_digest = EXCLUDED.live_description_digest,
            live_schema_digest = EXCLUDED.live_schema_digest,
            description = CASE WHEN organization_mcp_tools.status = 'approved' THEN organization_mcp_tools.description ELSE EXCLUDED.description END,
            input_schema = CASE WHEN organization_mcp_tools.status = 'approved' THEN organization_mcp_tools.input_schema ELSE EXCLUDED.input_schema END,
            description_digest = CASE WHEN organization_mcp_tools.status = 'approved' THEN organization_mcp_tools.description_digest ELSE EXCLUDED.description_digest END,
            schema_digest = CASE WHEN organization_mcp_tools.status = 'approved' THEN organization_mcp_tools.schema_digest ELSE EXCLUDED.schema_digest END,
            status = CASE
              WHEN organization_mcp_tools.status = 'approved'
               AND (organization_mcp_tools.description_digest <> EXCLUDED.description_digest
                    OR organization_mcp_tools.schema_digest <> EXCLUDED.schema_digest) THEN 'blocked'
              ELSE organization_mcp_tools.status END,
            blocked_reason = CASE
              WHEN organization_mcp_tools.status = 'approved'
               AND (organization_mcp_tools.description_digest <> EXCLUDED.description_digest
                    OR organization_mcp_tools.schema_digest <> EXCLUDED.schema_digest) THEN 'definition_changed_after_approval'
              ELSE organization_mcp_tools.blocked_reason END
          WHERE organization_mcp_tools.organization_id = EXCLUDED.organization_id`;
      }
    });
  },

  /**
   * Approve exactly the definition the administrator saw: the CAS is on the live digests, so a
   * definition that changed since the listing is not approved. The pin becomes that definition.
   */
  async approveTool(
    organizationId: string,
    serverId: string,
    toolName: string,
    seen: { descriptionDigest: string; schemaDigest: string },
    riskClasses: readonly string[],
    actor: string | null,
    live: { description: string; inputSchema: Record<string, unknown> }
  ): Promise<McpToolRecord | null> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ToolRow[]>`
      UPDATE organization_mcp_tools
         SET status = 'approved', approved_by = ${actor}, approved_at = NOW(), blocked_reason = NULL,
             risk_classes = ${[...riskClasses]}::text[],
             description = ${live.description}, input_schema = ${JSON.stringify(live.inputSchema)}::jsonb,
             description_digest = live_description_digest, schema_digest = live_schema_digest
       WHERE organization_id = ${organizationId}::uuid AND server_id = ${serverId}::uuid AND tool_name = ${toolName}
         AND live_description_digest = ${seen.descriptionDigest} AND live_schema_digest = ${seen.schemaDigest}
      RETURNING ${TOOL_COLUMNS}`);
    return rows[0] ? toolFromRow(rows[0]) : null;
  },
};
