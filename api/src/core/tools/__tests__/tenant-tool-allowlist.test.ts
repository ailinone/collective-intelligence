// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-07 — tenant tool allowlist.
 *
 * Automatic server-side execution of a tool on a tenant request used to be a
 * blocklist by name over a registry where almost every tool is registered
 * `safeForStrategies: true`. Each fix added names and the list stayed
 * incomplete: `codebase_search` (a grep over the API container's own tree),
 * `validate_code` / `detect_errors` (`npx tsc` / `npx eslint` in the
 * container), `generate_tests` (writes files under the base directory) and the
 * git/todo tools all stayed tenant-executable, and the bounded agents' default
 * tool set (`code` category) included `search_replace` and `heal_file`.
 *
 * The gate is now `isTenantAutoExecutable`: external-effect categories
 * (web/image/video/audio) plus an explicit per-tool opt-in. These tests run
 * against the REAL registrations from `registerToolsInRegistry()`.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import type { ToolCall } from '@/types';
import {
  CHAT_AUTO_EXECUTE_BLOCKED_TOOLS,
  isBlockedFromStrategyAutoExecution,
  isExternalEffectCategory,
  isTenantAutoExecutable,
  resolveTenantAgentToolNames,
  toolRegistry,
} from '../tool-registry';
import { executeRealTool, registerToolsInRegistry } from '@/services/chat-request-processor';

/** Tools that touch the API container's filesystem, git state or spawn processes there. */
const HOST_TOOLS = [
  'codebase_search',
  'validate_code',
  'detect_errors',
  'generate_tests',
  'heal_file',
  'search_replace',
  'write_file',
  'read_file',
  'grep_search',
  'list_directory',
  'file_search',
  'git_status',
  'git_diff',
  'check_todo',
  'list_todos',
  'semantic_search',
  'find_symbol_references',
  'get_dependency_graph',
  'analyze_codebase',
  'explore_codebase',
  'list_workflows',
  'rename_symbol',
  'extract_function',
  'extract_variable',
  'inline_function',
  'refactor_code',
  'apply_multi_file_changes',
  'batch_search_replace',
  'delete_file',
] as const;

/** Every tool a tenant key may auto-execute today; pinned so a widening is a visible diff. */
const EXPECTED_TENANT_EXECUTABLE = [
  'code_execute',
  'generate_media',
  'generate_video',
  'media_plan',
  'strategy_invoke',
  'web_search',
].sort();

function makeLog(): Logger {
  const noop = () => undefined;
  const log = {
    info: vi.fn(noop),
    warn: vi.fn(noop),
    error: vi.fn(noop),
    debug: vi.fn(noop),
    trace: vi.fn(noop),
    fatal: vi.fn(noop),
    child: () => log,
    level: 'info',
  };
  return log as unknown as Logger;
}

function makeToolCall(name: string, args: Record<string, unknown>): ToolCall {
  return { id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

const handlerCalls = new Map<string, number>();

beforeAll(async () => {
  registerToolsInRegistry();
  await vi.waitFor(() => expect(toolRegistry.isInitialized()).toBe(true), { timeout: 10_000 });
  // Replace every host tool's handler with a counting spy (other fields
  // untouched), so a regression is observed rather than executed.
  for (const name of HOST_TOOLS) {
    const reg = toolRegistry.get(name);
    if (!reg) throw new Error(`${name} is not registered — test premise is invalid`);
    toolRegistry.register({
      ...reg,
      handler: async (_args, toolCallId) => {
        handlerCalls.set(name, (handlerCalls.get(name) ?? 0) + 1);
        return { tool_call_id: toolCallId, success: true, output: `${name} ran on the server` };
      },
    });
  }
});

describe('registry invariant', () => {
  it('no tool outside the external-effect categories auto-executes for a tenant without an explicit opt-in', () => {
    for (const reg of toolRegistry.listAll()) {
      if (isExternalEffectCategory(reg.category) || reg.tenantAutoExecute === true) continue;
      expect(isTenantAutoExecutable(reg.name, reg), reg.name).toBe(false);
      for (const alias of reg.aliases ?? []) {
        expect(isTenantAutoExecutable(alias, reg), `${reg.name} via ${alias}`).toBe(false);
      }
    }
  });

  it('a blocklisted tool never auto-executes without the engine provenance stamp', () => {
    for (const name of CHAT_AUTO_EXECUTE_BLOCKED_TOOLS) {
      const reg = toolRegistry.get(name);
      expect(isTenantAutoExecutable(name, reg), name).toBe(false);
      expect(isBlockedFromStrategyAutoExecution(name, reg), name).toBe(true);
    }
  });

  it('pins the exact set of tenant-auto-executable native tools', () => {
    const admitted = toolRegistry
      .listAll()
      .filter((reg) => isTenantAutoExecutable(reg.name, reg))
      .map((reg) => reg.name)
      .sort();
    expect(admitted).toEqual(EXPECTED_TENANT_EXECUTABLE);
  });

  it.each(HOST_TOOLS)('"%s" (host filesystem/process tool) is not tenant-auto-executable', (name) => {
    expect(isTenantAutoExecutable(name, toolRegistry.get(name))).toBe(false);
  });

  it('run_command is no longer registered at all', () => {
    expect(toolRegistry.has('run_command')).toBe(false);
    expect(isTenantAutoExecutable('run_command', toolRegistry.get('run_command'))).toBe(false);
  });

  it('a newly registered tool in a host category is refused until it opts in', () => {
    const handler = async (_args: Record<string, unknown>, toolCallId: string) => ({
      tool_call_id: toolCallId,
      success: true,
    });
    toolRegistry.register({
      name: 's0_07_fixture_host_tool',
      description: 'fixture',
      category: 'analysis',
      safeForStrategies: true,
      handler,
    });
    const reg = toolRegistry.get('s0_07_fixture_host_tool');
    expect(isTenantAutoExecutable('s0_07_fixture_host_tool', reg)).toBe(false);
    toolRegistry.register({
      name: 's0_07_fixture_web_tool',
      description: 'fixture',
      category: 'web',
      safeForStrategies: true,
      handler,
    });
    expect(
      isTenantAutoExecutable('s0_07_fixture_web_tool', toolRegistry.get('s0_07_fixture_web_tool'))
    ).toBe(true);
  });
});

describe('vision tools: engine provenance, not the client, unlocks them', () => {
  it.each(['analyze_image', 'compare_images', 'extract_code_from_screenshot'])(
    '%s runs only when the engine stamped it as server-attached',
    (name) => {
      const reg = toolRegistry.get(name);
      expect(isTenantAutoExecutable(name, reg)).toBe(false);
      expect(isTenantAutoExecutable(name, reg, new Set<string>())).toBe(false);
      expect(isTenantAutoExecutable(name, reg, new Set([name]))).toBe(true);
    }
  );

  it('a provenance stamp never unlocks a host tool', () => {
    for (const name of HOST_TOOLS) {
      expect(isTenantAutoExecutable(name, toolRegistry.get(name), new Set([name])), name).toBe(
        false
      );
    }
  });
});

describe('layer 2 (chat completions auto-dispatch) refuses host tools', () => {
  it.each(['codebase_search', 'validate_code', 'detect_errors', 'generate_tests'])(
    'refuses a client-forced "%s" without running its handler',
    async (name) => {
      const before = handlerCalls.get(name) ?? 0;
      const result = await executeRealTool(
        makeToolCall(name, { query: 'JWT_SECRET', filePaths: ['package.json'], language: 'typescript' }),
        { messages: [] } as never,
        makeLog(),
        'org_1',
        'user_1'
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('not permitted for automatic execution via chat completions');
      expect(handlerCalls.get(name) ?? 0).toBe(before);
    }
  );
});

describe('bounded agents: default and requested tool sets', () => {
  it('an agent created without tools gets a set contained in the tenant allowlist (no search_replace/heal_file)', () => {
    const tools = resolveTenantAgentToolNames([]);
    for (const name of tools) {
      expect(isTenantAutoExecutable(name, toolRegistry.get(name)), name).toBe(true);
    }
    expect(tools).not.toContain('search_replace');
    expect(tools).not.toContain('heal_file');
    expect(tools).toContain('code_execute');
  });

  it('drops requested host tools and keeps allowlisted ones', () => {
    expect(
      resolveTenantAgentToolNames(['search_replace', 'codebase_search', 'web_search', 42])
    ).toEqual(['web_search']);
  });

  it('falls back to the allowlisted default when every requested tool is refused', () => {
    expect(resolveTenantAgentToolNames(['write_file', 'validate_code'])).toEqual(
      resolveTenantAgentToolNames([])
    );
  });
});
