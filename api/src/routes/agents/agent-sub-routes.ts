// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The Agents API routes kept in their own modules, registered with the agents routes and behind the
 * same flag, authentication, tenant and role guards: scoped memory (R3-12); human approvals,
 * receipts and events of a run (R3-09, R3-10); the organization's MCP servers (R3-09).
 */

import type { FastifyInstance } from 'fastify';
import { registerAgentMemoryRoutes } from './agent-memory-routes';
import { registerAgentApprovalRoutes } from './agent-approval-routes';
import { registerMcpServerRoutes } from './mcp-server-routes';

export async function registerAgentSubRoutes(server: FastifyInstance): Promise<void> {
  await registerAgentMemoryRoutes(server);
  await registerAgentApprovalRoutes(server);
  await registerMcpServerRoutes(server);
}
