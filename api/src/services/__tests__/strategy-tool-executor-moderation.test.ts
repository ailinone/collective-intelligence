// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 Fase C — tool-argument moderation gate in the strategy tool executor.
 *
 * Model-derived tool arguments are screened against the tenant's
 * ModerationPolicy BEFORE the tool executes. A blocked/fail-closed decision
 * becomes an error ToolResult (never a throw — strategies treat tool failures
 * as first-class outcomes). No organizationId in the exec context ⇒ screening
 * is skipped (no tenant ⇒ no policy to apply).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Logger } from 'pino';

const screenMock = vi.fn();

vi.mock('@/services/inline-moderation-service', async () => {
  const actual = await vi.importActual<typeof import('@/services/inline-moderation-service')>(
    '@/services/inline-moderation-service'
  );
  return {
    ...actual,
    inlineModerationService: {
      screen: (...args: unknown[]) => screenMock(...args),
    },
  };
});

vi.mock('@/core/tools/tool-registry', () => ({
  toolRegistry: {
    isInitialized: vi.fn(() => true),
    get: vi.fn(() => ({ name: 'web_search' })),
    executeForStrategy: vi.fn(async (_n: string, _a: unknown, id: string) => ({
      tool_call_id: id,
      success: true,
      result: 'executed',
    })),
  },
  isBlockedFromStrategyAutoExecution: vi.fn(() => false),
}));

import { executeToolForStrategy } from '@/services/strategy-tool-executor';

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

function toolCall(args: Record<string, unknown>) {
  return { id: 'call_1', type: 'function' as const, function: { name: 'web_search', arguments: JSON.stringify(args) } };
}

beforeEach(() => {
  screenMock.mockReset();
  vi.clearAllMocks();
});

describe('executeToolForStrategy — tool-args moderation (V3-0005)', () => {
  it('allowed → tool executes normally', async () => {
    screenMock.mockResolvedValue({ allowed: true, flaggedCategories: [] });
    const r = await executeToolForStrategy(toolCall({ query: 'weather' }), log, {
      organizationId: 'org_1',
    } as never);
    expect(r.success).toBe(true);
    expect(screenMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org_1', surface: 'tool_args' })
    );
  });

  it('blocked args → error ToolResult, registry NOT invoked', async () => {
    const { toolRegistry } = await import('@/core/tools/tool-registry');
    screenMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_blocked',
      policyName: 'default',
      flaggedCategories: ['company_secrets'],
    });
    const r = await executeToolForStrategy(toolCall({ path: '/etc/passwd' }), log, {
      organizationId: 'org_1',
    } as never);
    expect(r.success).toBe(false);
    expect(r.tool_call_id).toBe('call_1');
    expect(String(r.error)).toContain('moderation');
    expect(toolRegistry.executeForStrategy).not.toHaveBeenCalled();
  });

  it('fail-closed decision → error ToolResult', async () => {
    screenMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_fail_closed',
      flaggedCategories: [],
    });
    const r = await executeToolForStrategy(toolCall({ query: 'x' }), log, {
      organizationId: 'org_1',
    } as never);
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('moderation');
  });

  it('screening service crash → fail-closed error ToolResult', async () => {
    screenMock.mockRejectedValue(new Error('boom'));
    const r = await executeToolForStrategy(toolCall({ query: 'x' }), log, {
      organizationId: 'org_1',
    } as never);
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('moderation');
  });

  // R1-31: a call without a tenant used to skip the tenant policy and run; it is refused now.
  it('no organizationId in context → refused before moderation and execution', async () => {
    const r = await executeToolForStrategy(toolCall({ query: 'x' }), log, {} as never);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/tenant_context_required/);
    expect(screenMock).not.toHaveBeenCalled();
  });

  it('no organizationId with STRATEGY_TOOL_TENANT_REQUIRED=off → previous pass-through (rollback)', async () => {
    vi.stubEnv('STRATEGY_TOOL_TENANT_REQUIRED', 'off');
    const r = await executeToolForStrategy(toolCall({ query: 'x' }), log, {} as never);
    vi.unstubAllEnvs();
    expect(r.success).toBe(true);
    expect(screenMock).not.toHaveBeenCalled();
  });
});
