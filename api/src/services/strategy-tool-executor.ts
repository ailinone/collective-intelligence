// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Strategy Tool Executor
 *
 * Enables tool execution within orchestration strategies using the centralized Tool Registry.
 * Strategies can only execute tools marked as `safeForStrategies: true` in the registry —
 * OR a `strategyExecutionMode: 'quorumOnly'` tool whose auto-execution the CALLER has
 * already authorized via quorum (see `executeQuorumApprovedToolForStrategy` below).
 *
 * All tools (web_search, code_execute, read_file, grep_search, etc.) are REAL implementations
 * backed by the same tool infrastructure used by the chat processor. No stubs.
 */

import type { ToolCall } from '@/types';
import type { ToolResult, ToolExecutionContext } from '@/services/advanced-tool-execution-service';
import type { Logger } from 'pino';
import { toolRegistry, isBlockedFromStrategyAutoExecution } from '@/core/tools/tool-registry';
import { getToolsBaseDir } from '@/utils/tools-workspace-guard';
import { inlineModerationService } from '@/services/inline-moderation-service';

interface ParsedStrategyToolCall {
  functionName: string;
  args: Record<string, unknown>;
  execContext: ToolExecutionContext;
}

/** Shared arg-parsing/context-building for both execution entry points below —
 *  kept as one implementation so the two never drift on error shapes. */
function parseStrategyToolCall(
  toolCall: ToolCall,
  log: Logger,
  context?: Partial<ToolExecutionContext>
): ParsedStrategyToolCall | { errorResult: ToolResult } {
  const functionName = toolCall.function?.name;
  const argsStr = toolCall.function?.arguments || '{}';

  if (!functionName) {
    return {
      errorResult: { tool_call_id: toolCall.id, success: false, error: 'No function name in tool call' },
    };
  }

  let args: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(argsStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        errorResult: {
          tool_call_id: toolCall.id,
          success: false,
          error: `Tool arguments must be a JSON object: ${argsStr.substring(0, 200)}`,
        },
      };
    }
    args = parsed as Record<string, unknown>;
  } catch {
    return {
      errorResult: {
        tool_call_id: toolCall.id,
        success: false,
        error: `Invalid JSON arguments: ${argsStr.substring(0, 200)}`,
      },
    };
  }

  // SECURITY (2026-09-25, issue #664 finding 2): callers in this file's own
  // strategy loop (base-strategy.ts, agentic-strategy.ts's planner steps)
  // pass NO context, so this used to fall back to the bare API process's
  // `process.cwd()` — the container's own source tree, not a tenant
  // workspace. `getToolsBaseDir()` is the SAME server-controlled base
  // `/v1/tools/*` (tools-routes.ts) and the chat-completions auto-dispatch
  // path (chat-request-processor.ts's resolveWorkingDirectory) already trust
  // for this exact purpose — it only narrows the default when an operator
  // configures TOOLS_BASE_DIR, and is a no-op (still `process.cwd()`) when
  // unconfigured, so this changes nothing for a deployment without that env
  // var set.
  const execContext: ToolExecutionContext = {
    workingDirectory: context?.workingDirectory || getToolsBaseDir(),
    log,
    organizationId: context?.organizationId,
    userId: context?.userId,
    timeout: context?.timeout || 30000,
    observerFeed: context?.observerFeed,
  };

  return { functionName, args, execContext };
}

/**
 * R1-31: a strategy tool call runs for a tenant or not at all. Without an organization the tenant
 * moderation policy, the sandbox scope and the receipts have no owner, so the call is refused.
 * `STRATEGY_TOOL_TENANT_REQUIRED=off` restores the previous pass-through (rollback only).
 */
export function strategyToolTenantRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.STRATEGY_TOOL_TENANT_REQUIRED ?? '').trim().toLowerCase() !== 'off';
}

function tenantRefusal(
  toolCall: ToolCall,
  execContext: ToolExecutionContext,
  log: Logger
): ToolResult | null {
  if (!strategyToolTenantRequired()) return null;
  if (typeof execContext.organizationId === 'string' && execContext.organizationId.length > 0) {
    return null;
  }
  log.warn(
    { toolName: toolCall.function?.name },
    'Refusing strategy tool execution without a tenant'
  );
  return {
    tool_call_id: toolCall.id,
    success: false,
    error: 'tenant_context_required: tool calls run only for an authenticated organization.',
  };
}

/**
 * Execute a tool call on behalf of a strategy.
 * Only tools marked `safeForStrategies: true` in the registry are permitted.
 * Uses the SAME real implementations as the chat processor.
 *
 * `serverAttachedToolNames` is the engine's provenance stamp
 * (`ChatRequest[SERVER_ATTACHED_TOOL_NAMES]`); callers without one (the agentic
 * planner) get the strict tenant allowlist.
 */
export async function executeToolForStrategy(
  toolCall: ToolCall,
  log: Logger,
  context?: Partial<ToolExecutionContext>,
  serverAttachedToolNames?: ReadonlySet<string>
): Promise<ToolResult> {
  const parsed = parseStrategyToolCall(toolCall, log, context);
  if ('errorResult' in parsed) return parsed.errorResult;
  const refusal = tenantRefusal(toolCall, parsed.execContext, log);
  if (refusal) return refusal;

  if (!toolRegistry.isInitialized()) {
    log.warn('Tool registry not initialized — tool execution unavailable in strategy context');
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: 'Tool registry not yet initialized.',
    };
  }

  // SECURITY (2026-09-24): defense-in-depth for layer 1 of the #653 fix.
  // `executeModelWithTools` already hands such calls back to the caller before
  // reaching here; this also covers callers with no caller to hand back to,
  // e.g. agentic-strategy's planner `tool_call` steps, whose tool name comes
  // from an LLM the tenant's prompt steers (the planner prompt even suggests
  // write_file). Same shared rule, so the refusal is an error result.
  if (
    isBlockedFromStrategyAutoExecution(
      parsed.functionName,
      toolRegistry.get(parsed.functionName),
      serverAttachedToolNames
    )
  ) {
    log.warn(
      { toolName: parsed.functionName },
      'Refusing strategy execution of a tenant-unsafe tool'
    );
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: `Tool "${parsed.functionName}" is not permitted for automatic server-side execution on a chat request (not on the tenant tool allowlist). Use the /v1/tools/* API (admin/owner) instead.`,
    };
  }

  // V3-0005 (audit 2026-10-20): model-derived tool arguments are screened
  // against the tenant's ModerationPolicy before execution. No organizationId
  // ⇒ no tenant policy ⇒ skip (same pass-through as an unconfigured tenant).
  // Any screening failure is fail-closed: an error ToolResult, never execution.
  if (parsed.execContext.organizationId) {
    try {
      const decision = await inlineModerationService.screen({
        organizationId: parsed.execContext.organizationId,
        surface: 'tool_args',
        texts: [JSON.stringify(parsed.args)],
      });
      if (!decision.allowed) {
        log.warn(
          {
            toolName: parsed.functionName,
            organizationId: parsed.execContext.organizationId,
            reason: decision.reason,
          },
          'Tool arguments blocked by inline moderation'
        );
        return {
          tool_call_id: toolCall.id,
          success: false,
          error: `Tool arguments rejected by the organization content moderation policy (${decision.reason ?? 'moderation_blocked'}).`,
        };
      }
    } catch (e) {
      log.error({ err: e, toolName: parsed.functionName }, 'Tool-args moderation gate crashed — failing closed');
      return {
        tool_call_id: toolCall.id,
        success: false,
        error: 'Tool arguments rejected by the organization content moderation policy (moderation_fail_closed).',
      };
    }
  }

  return toolRegistry.executeForStrategy(parsed.functionName, parsed.args, toolCall.id, parsed.execContext);
}

/**
 * Execute a tool call whose auto-execution the CALLER has already authorized
 * via quorum (`computeQuorumToolCall()` in
 * `core/aggregation/response-aggregator.ts`), for a tool registered
 * `strategyExecutionMode: 'quorumOnly'`.
 *
 * Deliberately bypasses `toolRegistry.executeForStrategy()`'s
 * `safeForStrategies` gate: a quorumOnly tool is `safeForStrategies:false`
 * (it is NOT unconditionally safe — see `tool-registry.ts`), so that gate
 * would otherwise reject it even when quorum-approved. The quorum check
 * itself must already have happened upstream — this function has no
 * visibility into sibling voters and cannot verify it. The ONLY intended
 * caller is `executeModelWithTools`'s quorum-gated branch
 * (`core/orchestration/base-strategy.ts`).
 *
 * As a defense-in-depth backstop (in case a future caller reaches this
 * without going through that gate), this still refuses to run anything the
 * registry itself doesn't mark `strategyExecutionMode: 'quorumOnly'` — it
 * grants NO general bypass, only the one specific mode this function exists
 * for.
 */
export async function executeQuorumApprovedToolForStrategy(
  toolCall: ToolCall,
  log: Logger,
  context?: Partial<ToolExecutionContext>
): Promise<ToolResult> {
  const parsed = parseStrategyToolCall(toolCall, log, context);
  if ('errorResult' in parsed) return parsed.errorResult;
  const refusal = tenantRefusal(toolCall, parsed.execContext, log);
  if (refusal) return refusal;

  if (!toolRegistry.isInitialized()) {
    log.warn('Tool registry not initialized — tool execution unavailable in strategy context');
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: 'Tool registry not yet initialized.',
    };
  }

  const registration = toolRegistry.get(parsed.functionName);
  if (registration?.strategyExecutionMode !== 'quorumOnly') {
    return {
      tool_call_id: toolCall.id,
      success: false,
      error: `Tool "${parsed.functionName}" is not registered strategyExecutionMode:'quorumOnly' — refusing the quorum-bypass execution path.`,
    };
  }

  return toolRegistry.execute(parsed.functionName, parsed.args, toolCall.id, parsed.execContext);
}
