// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The organization's own MCP tools in an agent run (R3-09).
 *
 * At the start of a run, for the MCP tools the agent asks for (`mcp__<server>__<tool>`, or
 * `mcp__<server>__*` for every approved tool of a server): only tools of the run's organization,
 * only `approved` ones, and only when the server still lists them with the description and input
 * schema pinned at approval. A tool whose live definition changed is blocked on the spot (and
 * stays blocked until approved again) and is not offered. Results of these tools are untrusted
 * data: the run's dual-model separation keeps them out of the deciding model's transcript.
 */

import type { ToolSource } from '@/core/agents/policy/tool-dispatch';
import { isRiskClass, type ToolRiskClass } from '@/core/agents/policy/tool-risk';
import type { McpHttpClient } from './mcp-http-client';
import { McpRegistryService, mcpRegistryService, mcpToolFullName, organizationMcpEnabled } from './mcp-registry-service';
import { mcpServerStore, type McpServerRecord, type McpToolRecord } from './mcp-server-store';

interface Logger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

interface TenantAgentTools {
  names: string[];
  sources: ToolSource[];
}

interface OfferedTool {
  fullName: string;
  record: McpToolRecord;
  client: McpHttpClient;
}

const NONE: TenantAgentTools = { names: [], sources: [] };

function requestedBy(requested: readonly unknown[], serverName: string, toolName: string): boolean {
  const full = mcpToolFullName(serverName, toolName);
  return requested.some((name) => name === full || name === `mcp__${serverName}__*`);
}

async function offeredByServer(
  registry: McpRegistryService,
  server: McpServerRecord,
  approved: readonly McpToolRecord[],
  log: Logger
): Promise<OfferedTool[]> {
  const client = registry.clientFor(server);
  let live: Awaited<ReturnType<McpRegistryService['listLive']>>;
  try {
    live = await registry.listLive(server, client);
  } catch (error) {
    log.warn({ serverId: server.id, error: String(error) }, 'MCP server unavailable; its tools are not offered to this run');
    return [];
  }
  // Recording the live listing blocks, in the database, every approved tool whose definition no
  // longer matches its pin (mcp-server-store.ts recordLiveTools).
  await mcpServerStore.recordLiveTools(server.organizationId, server.id, live);
  const offered: OfferedTool[] = [];
  for (const record of approved) {
    const current = live.find((tool) => tool.name === record.toolName);
    if (!current) continue;
    if (current.descriptionDigest !== record.descriptionDigest || current.schemaDigest !== record.schemaDigest) {
      log.warn({ serverId: server.id, tool: record.toolName }, 'MCP tool definition changed after approval; tool blocked');
      continue;
    }
    offered.push({ fullName: mcpToolFullName(server.name, record.toolName), record, client });
  }
  return offered;
}

function sourceOf(offered: readonly OfferedTool[]): ToolSource {
  const byName = new Map(offered.map((tool) => [tool.fullName, tool]));
  return {
    owns: (name) => byName.has(name),
    facts: (name) => {
      const classes = (byName.get(name)?.record.riskClasses ?? []).filter(isRiskClass) as ToolRiskClass[];
      return classes.length > 0 ? { riskClasses: classes } : {};
    },
    definition: (name) => {
      const tool = byName.get(name);
      return tool ? { name, description: tool.record.description, parameters: tool.record.inputSchema } : undefined;
    },
    async execute(name, args) {
      const tool = byName.get(name);
      if (!tool) return { success: false, error: `Tool '${name}' is not available to this run` };
      const result = await tool.client.callTool(tool.record.toolName, args);
      return result.isError ? { success: false, error: result.text || 'The MCP tool reported an error' } : { success: true, output: result.text };
    },
  };
}

/** The approved, unchanged MCP tools of `organizationId` that the agent asks for. */
export async function loadTenantAgentTools(
  organizationId: string,
  requested: readonly unknown[],
  log: Logger,
  registry: McpRegistryService = mcpRegistryService
): Promise<TenantAgentTools> {
  if (!organizationMcpEnabled() || !requested.some((name) => typeof name === 'string' && name.startsWith('mcp__'))) return NONE;
  const [servers, tools] = await Promise.all([mcpServerStore.listServers(organizationId), mcpServerStore.listTools(organizationId)]);
  const offered: OfferedTool[] = [];
  for (const server of servers.filter((s) => s.status === 'active')) {
    const approved = tools.filter((t) => t.serverId === server.id && t.status === 'approved' && requestedBy(requested, server.name, t.toolName));
    if (approved.length > 0) offered.push(...(await offeredByServer(registry, server, approved, log)));
  }
  if (offered.length === 0) return NONE;
  return { names: offered.map((tool) => tool.fullName), sources: [sourceOf(offered)] };
}
