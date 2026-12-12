// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Where an agent's tool call goes (R3-09, R3-10): the shared tool registry, the tools of the run's
 * own organization (its MCP servers), or a tool the runtime itself implements (the quarantined
 * reader, the subagent spawn). Every source answers the same three questions, so the policy engine
 * and the receipts treat a call the same way whatever runs it.
 */

import type { AgentToolDefinition } from '../agent-types';
import type { ToolRiskFacts } from './tool-risk';

/**
 * The context a call runs with (the tool registry's execution context plus the call's idempotency
 * key). Kept structural so this module does not depend on the registry; the registry source of the
 * agent loop (agent-loop.ts) passes it through unchanged.
 */
export interface ToolCallContext {
  idempotencyKey: string;
  organizationId?: string;
  userId?: string;
  /** Reads an entry of the run's vault (dual mode): runtime tools that hand data on use it. */
  readRef?: (ref: string) => string | undefined;
}

export interface DispatchResult {
  success: boolean;
  output?: string;
  error?: string;
  /** The result is already in the vault under this reference (nothing is shown). */
  storedRef?: string;
  /** The result is a constrained value the runtime produced; shown inline even in dual mode. */
  trusted?: boolean;
  /** Model spend the call itself made (a subagent's turns), recorded with its confirmation for billing. */
  usage?: { costUsd: number; turns: number };
}

export interface ToolSource {
  /** True when this source owns the tool name. */
  owns(name: string): boolean;
  facts(name: string): ToolRiskFacts | undefined;
  /** Definition shown to the model, for tools the registry does not describe. */
  definition(name: string): AgentToolDefinition | undefined;
  execute(name: string, args: Record<string, unknown>, callId: string, context: ToolCallContext): Promise<DispatchResult>;
  /** The runtime reads references itself (the quarantined reader): arguments are passed as written. */
  readonly rawArguments?: boolean;
}

/** The first source that owns the name wins; runtime and tenant sources come before the registry. */
export class ToolDispatcher {
  constructor(private readonly sources: readonly ToolSource[]) {}

  sourceOf(name: string): ToolSource | undefined {
    return this.sources.find((source) => source.owns(name));
  }

  facts(name: string): ToolRiskFacts | undefined {
    return this.sourceOf(name)?.facts(name);
  }

  definitions(names: readonly string[]): AgentToolDefinition[] {
    return names.flatMap((name) => {
      const definition = this.sourceOf(name)?.definition(name);
      return definition ? [definition] : [];
    });
  }

  async execute(name: string, args: Record<string, unknown>, callId: string, context: ToolCallContext): Promise<DispatchResult> {
    const source = this.sourceOf(name);
    if (!source) return { success: false, error: `Tool '${name}' is not available to this run` };
    try {
      return await source.execute(name, args, callId, context);
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
