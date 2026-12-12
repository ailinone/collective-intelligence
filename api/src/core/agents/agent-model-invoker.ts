// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Dynamic model invoker for the bounded agent loop (ADR-024).
 *
 * `runBoundedAgent()` (agent-loop.ts) takes an `AgentModelInvoker` callback
 * and never names a model or provider itself — model/provider selection must
 * stay in the existing dynamic selection path, per the session's permanent
 * "never hardcode a model/provider id" rule. This module is that callback.
 *
 * Two things this invoker must NOT do, both load-bearing:
 *
 * 1. It must not go through `getCapabilityExecutionService().executeWithCapabilities()`
 *    or `OrchestrationEngine.execute()`. Those enter a strategy's own
 *    `executeModelWithTools`, which has ITS OWN internal tool-auto-execution
 *    loop. Stacking that under `runBoundedAgent` — which also executes tool
 *    calls itself, via `toolRegistry.executeForStrategy` — would double-run
 *    tool calls against the sandbox under two uncoordinated bounding
 *    mechanisms. This invoker performs exactly ONE model turn per call and
 *    returns proposed tool calls without executing them; `agent-loop.ts`
 *    owns execution.
 *
 * 2. It must never construct or pin a model/provider id. The model comes from
 *    `getDynamicModelSelector()`; it is kept across the steps of one run only
 *    as affinity (below), never named here.
 */

import { logger } from '@/utils/logger';
import { getDynamicModelSelector } from '@/core/selection/dynamic-model-selector';
import { getProviderRegistry } from '@/providers/provider-registry';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { toolRegistry } from '@/core/tools/tool-registry';
import { parseToolArguments } from '@/providers/base/tool-transcript';
import type { AgentMessage, AgentModelInvoker, AgentToolCall, AgentToolDefinition } from './agent-types';
import type { ChatMessage, Model, OrchestrationContext, TaskType, Tool } from '@/types';

const log = logger.child({ component: 'agent-model-invoker' });

/** What one model turn consumed, reported to the caller so the run can be billed. */
export interface AgentTurnUsage {
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  /** Adapter-priced provider cost of the turn, 0 when the adapter prices nothing. */
  costUsd: number;
}

interface SelectedModel {
  model: Model;
  adapter: ProviderAdapter;
}

/**
 * Build an `AgentModelInvoker` bound to one request's identity/context.
 *
 * `userContext` is the same `OrchestrationContext` already threaded through
 * every other capability-execution mode (`getUserContext(request)` in
 * capabilities-routes.ts) — it carries `organizationId`/`userId` for the
 * dynamic selector's tenant-scoped scoring and for the audit trail.
 *
 * Model affinity per run (R3-04): the model chosen for the first step serves the following
 * steps too, so the provider's prompt cache sees one growing prefix instead of a new model per
 * step. The selector is asked again when there is no affinity yet, when the pinned model's turn
 * failed (the retry may land on another model), or when the context no longer fits the model's
 * window. `AGENT_MODEL_AFFINITY=off` restores a fresh selection on every step.
 */
export function createDynamicAgentInvoker(
  requestId: string,
  userContext: OrchestrationContext,
  onUsage?: (usage: AgentTurnUsage) => void,
  /** R3-06: what the selector is asked for at each step (a subagent's role and step); default general/medium. */
  route?: (stepIndex: number) => StepRoute
): AgentModelInvoker {
  let affinity: SelectedModel | undefined;
  return async ({ messages, availableTools, toolDefinitions, stepIndex, maxCostUsd }) => {
    const contextSize = estimateContextSize(messages);
    const reused = affinityEnabled() && affinity !== undefined && fitsWindow(affinity.model, contextSize);
    const chosen = reused && affinity ? affinity : await selectStepModel(userContext, contextSize, route, stepIndex);
    const { model, adapter } = chosen;
    const tools = buildToolDefinitions(availableTools, toolDefinitions);

    log.debug(
      { requestId, stepIndex, modelId: model.id, provider: model.provider, toolCount: tools.length, affinity: reused },
      'agent-model-invoker: dispatching one model turn'
    );

    const request = turnRequest(model, messages, tools, completionCap(adapter, model, contextSize, maxCostUsd));
    let response: Awaited<ReturnType<ProviderAdapter['chatCompletion']>>;
    try {
      response = await adapter.chatCompletion(request);
    } catch (error) {
      affinity = undefined;
      throw error;
    }
    affinity = chosen;

    const usage = onUsage ? turnUsage(adapter, model, response.usage) : undefined;
    if (usage) onUsage?.({ modelId: model.id, ...usage });

    const message = response.choices[0]?.message;
    const toolCalls = parseToolCalls(message?.tool_calls, requestId, stepIndex);

    return {
      content: typeof message?.content === 'string' ? message.content : undefined,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      modelId: model.id,
      ...(usage ? { usage } : {}),
    };
  };
}

/**
 * R3-06: the completion cap that keeps one turn under `maxCostUsd` at the model's price, or
 * undefined with no cap to apply. Throws when even the prompt does not fit (the prompt size is an
 * estimate, characters / 4).
 */
function completionCap(adapter: ProviderAdapter, model: Model, promptTokens: number, maxCostUsd: number | undefined): number | undefined {
  if (maxCostUsd === undefined || !Number.isFinite(maxCostUsd)) return undefined;
  const promptCost = adapter.calculateCost(model, promptTokens, 0);
  const perThousand = adapter.calculateCost(model, 0, 1000);
  if (!(perThousand > 0)) return undefined;
  const cap = Math.floor(((maxCostUsd - (promptCost > 0 ? promptCost : 0)) / perThousand) * 1000);
  if (cap < 1) throw new Error('budget_exhausted: the run budget does not cover this turn');
  return cap;
}

/** Tokens and adapter-priced cost of one turn (0 when the adapter prices nothing). */
function turnUsage(
  adapter: ProviderAdapter,
  model: Model,
  reported: { prompt_tokens?: number; completion_tokens?: number } | undefined
): { promptTokens: number; completionTokens: number; costUsd: number } {
  const promptTokens = reported?.prompt_tokens ?? 0;
  const completionTokens = reported?.completion_tokens ?? 0;
  const rawCost = adapter.calculateCost(model, promptTokens, completionTokens);
  return { promptTokens, completionTokens, costUsd: Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0 };
}

function affinityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_MODEL_AFFINITY?.trim().toLowerCase() !== 'off';
}

/** The context (estimated tokens) still fits 90% of the model's window; an unknown window fits. */
function fitsWindow(model: Model, contextSize: number): boolean {
  const window = typeof model.contextWindow === 'number' && model.contextWindow > 0 ? model.contextWindow : Infinity;
  return contextSize <= window * 0.9;
}

/** Task type and complexity the dynamic selector is asked for at one step; never a model id. */
export interface StepRoute {
  taskType: TaskType;
  complexity: 'low' | 'medium' | 'high';
}

/** One turn's provider request; `maxTokens` caps the completion to the turn budget (R3-06). */
function turnRequest(model: Model, messages: readonly AgentMessage[], tools: Tool[], maxTokens: number | undefined) {
  return {
    model: model.id,
    messages: messages.map(toChatMessage),
    ...(tools.length > 0 ? { tools, tool_choice: 'auto' as const } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
}

async function selectStepModel(
  userContext: OrchestrationContext,
  contextSize: number,
  routeOf: ((stepIndex: number) => StepRoute) | undefined,
  stepIndex: number
): Promise<SelectedModel> {
  const route = routeOf?.(stepIndex);
  const selected = await getDynamicModelSelector().selectModels(
    null,
    { taskType: route?.taskType ?? 'general', complexity: route?.complexity ?? 'medium', contextSize, requiredCapabilities: ['tool_use'] },
    userContext,
    1
  );
  if (selected.length === 0) {
    throw new Error('No model dynamically selected for this agent step (requiredCapabilities: tool_use)');
  }
  const { model } = selected[0];
  const adapter = getProviderRegistry().get(model.provider);
  if (!adapter) {
    throw new Error(
      `Dynamically selected model '${model.id}' names provider '${model.provider}', which has no registered adapter`
    );
  }
  return { model, adapter };
}

function toChatMessage(message: AgentMessage): ChatMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
    ...(message.name ? { name: message.name } : {}),
    // The calls an assistant turn made, in the wire shape every adapter reads.
    ...(message.toolCalls && message.toolCalls.length > 0
      ? {
          tool_calls: message.toolCalls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        }
      : {}),
  };
}

/** Rough token-free context-size estimate: total character count / 4. */
function estimateContextSize(messages: readonly { content: string }[]): number {
  const chars = messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

/**
 * Project the available tool names onto the provider-facing `Tool[]` shape: a name the run defined
 * itself (runtime and organization tools, R3-09/R3-10) uses that definition, any other the registry's.
 */
function buildToolDefinitions(names: readonly string[], defined: readonly AgentToolDefinition[] = []): Tool[] {
  const tools: Tool[] = [];
  for (const name of names) {
    const own = defined.find((definition) => definition.name === name);
    if (own) {
      tools.push({ type: 'function', function: { name: own.name, description: own.description, parameters: own.parameters } });
      continue;
    }
    const registration = toolRegistry.get(name);
    if (!registration) continue;
    tools.push({
      type: 'function',
      function: {
        name: registration.name,
        description: registration.description,
        parameters: registration.parameters ?? { type: 'object', properties: {} },
      },
    });
  }
  return tools;
}

/**
 * Parse a provider's raw `tool_calls` (JSON-string arguments) into the
 * agent loop's `AgentToolCall` shape. Arguments that are not a JSON object
 * are flagged (`argumentsError`) rather than turned into an empty call: the
 * loop answers such a call with an error instead of running a tool with
 * arguments the model never wrote.
 */
function parseToolCalls(
  rawCalls: ChatMessage['tool_calls'],
  requestId: string,
  stepIndex: number
): AgentToolCall[] {
  if (!rawCalls || rawCalls.length === 0) return [];
  return rawCalls.map((call) => {
    const { args, valid } = parseToolArguments(call.function.arguments);
    if (!valid) {
      log.warn(
        { requestId, stepIndex, toolCallId: call.id, toolName: call.function.name },
        'agent-model-invoker: tool call arguments were not a JSON object; the loop answers the call with an error'
      );
    }
    return {
      id: call.id,
      name: call.function.name,
      arguments: args,
      ...(valid ? {} : { argumentsError: 'not a JSON object' }),
    };
  });
}
