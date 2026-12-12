// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shapes shared by the bounded agent loop and its helpers (compaction, output limits, retry,
 * repetition). Kept apart from agent-loop.ts so the helpers do not import the loop.
 */

/** One message in the loop's transcript. */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Set on `tool` messages, correlating back to the call. */
  toolCallId?: string;
  name?: string;
  /**
   * Set on an `assistant` message that called tools: the calls themselves, so the
   * next model turn sees which call each `tool` message answers. Present on every
   * assistant turn that called tools, with or without text.
   */
  toolCalls?: AgentToolCall[];
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Set when the model's arguments were not a JSON object. The call is answered
   * with this error instead of being run with arguments the model did not write.
   */
  argumentsError?: string;
}

/** What one model turn produced. */
export interface AgentModelTurn {
  /** Assistant text. When there are no tool calls, this is the final answer. */
  content?: string;
  toolCalls?: AgentToolCall[];
  /** Model actually used, for the audit trail. Never supplied by this module. */
  modelId?: string;
  /** What the turn consumed, when the invoker knows it (recorded in the durable journal). */
  usage?: { promptTokens: number; completionTokens: number; costUsd: number };
}

/** A tool the registry does not describe (runtime or organization tool), as shown to the model. */
export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * Invokes a model for one step.
 *
 * Supplied by the caller so that model/provider selection stays in the
 * existing dynamic selection path. This module must never construct one.
 */
export type AgentModelInvoker = (params: {
  messages: readonly AgentMessage[];
  /** Names of the tools this run is permitted to use. */
  availableTools: readonly string[];
  /** Definitions of the available tools the registry does not know (R3-09, R3-10). */
  toolDefinitions?: readonly AgentToolDefinition[];
  stepIndex: number;
  /**
   * Most this turn may cost (R3-06, the run's aggregate budget). The invoker refuses a turn whose
   * prompt alone costs more and caps the completion so the turn stays under it.
   */
  maxCostUsd?: number;
}) => Promise<AgentModelTurn>;
