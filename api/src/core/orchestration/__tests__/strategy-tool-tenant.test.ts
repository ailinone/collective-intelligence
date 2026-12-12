// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-31: every tool the strategy loop executes runs for the request's tenant. The engine stamps
 * the tenant on the request; the tool sees that organization and user, two tenants never share
 * one, and a request without a tenant runs no tool.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SingleModelStrategy } from '../strategies/single-model-strategy';
import { toolRegistry } from '@/core/tools/tool-registry';
import { REQUEST_TENANT } from '@/types';
import type { ChatRequest, ChatResponse, Model, ModelExecution } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';

// Tool-argument moderation reads the tenant policy from the database; not under test here.
vi.mock('@/services/inline-moderation-service', () => ({
  inlineModerationService: { screen: async () => ({ allowed: true }) },
}));

const TOOL_NAME = 'test_tenant_probe_tool';

type Exposed = {
  executeModelWithTools: (
    adapter: ProviderAdapter,
    model: Model,
    request: ChatRequest
  ) => Promise<ModelExecution>;
  executeModel: (...args: unknown[]) => Promise<ModelExecution>;
};

function response(toolCall: boolean): ChatResponse {
  return {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [
      {
        index: 0,
        message: toolCall
          ? {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: TOOL_NAME, arguments: '{}' } },
              ],
            }
          : { role: 'assistant', content: 'done' },
        finish_reason: toolCall ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as ChatResponse;
}

function strategy(): Exposed {
  const s = new SingleModelStrategy() as unknown as Exposed;
  let call = 0;
  s.executeModel = async (...args: unknown[]): Promise<ModelExecution> => {
    const r = response(call === 0);
    call += 1;
    return {
      modelId: 'm',
      modelName: 'm',
      role: 'primary',
      request: args[2] as ChatRequest,
      response: r,
      cost: 0,
      durationMs: 1,
      success: true,
    };
  };
  return s;
}

const seen: Array<{ organizationId?: string; userId?: string }> = [];

beforeEach(() => {
  seen.length = 0;
  toolRegistry.register({
    name: TOOL_NAME,
    description: 'records the tenant it runs for',
    category: 'web',
    safeForStrategies: true,
    handler: async (_args, toolCallId, context) => {
      seen.push({ organizationId: context.organizationId, userId: context.userId });
      return { tool_call_id: toolCallId, success: true, output: 'ok' };
    },
  });
  toolRegistry.markInitialized();
});

function request(tenant?: { organizationId: string; userId: string }): ChatRequest {
  const r: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'go' }] };
  if (tenant) r[REQUEST_TENANT] = tenant;
  return r;
}

async function run(tenant?: { organizationId: string; userId: string }): Promise<string> {
  const execution = await strategy().executeModelWithTools(
    {} as ProviderAdapter,
    { id: 'm', name: 'm' } as Model,
    request(tenant)
  );
  const toolMessage = (execution.request?.messages ?? []).find((m) => m.role === 'tool');
  return typeof toolMessage?.content === 'string' ? toolMessage.content : '';
}

describe('strategy tool loop tenant', () => {
  it('runs the tool for the stamped tenant (positive control)', async () => {
    await run({ organizationId: 'org-a', userId: 'user-a' });
    expect(seen).toEqual([{ organizationId: 'org-a', userId: 'user-a' }]);
  });

  it('two tenants each get their own', async () => {
    await run({ organizationId: 'org-a', userId: 'user-a' });
    await run({ organizationId: 'org-b', userId: 'user-b' });
    expect(seen).toEqual([
      { organizationId: 'org-a', userId: 'user-a' },
      { organizationId: 'org-b', userId: 'user-b' },
    ]);
  });

  it('runs no tool for a request without a tenant', async () => {
    const toolOutput = await run(undefined);
    expect(seen).toEqual([]);
    expect(toolOutput).toContain('tenant_context_required');
  });
});

describe('the engine stamps the tenant', () => {
  const engine = readFileSync(path.resolve(__dirname, '../orchestration-engine.ts'), 'utf8');

  it('on the request prepared for tools and on every direct strategy entry point', () => {
    // applyRecommendedTools' prepared request (the main path) carries it next to the tool stamp.
    expect(engine).toMatch(
      /\[SERVER_ATTACHED_TOOL_NAMES\]: undefined,[\s\S]{0,200}\[REQUEST_TENANT\]: \{ organizationId: context\.organizationId/
    );
    expect((engine.match(/stampRequestTenant\(preparedRequest, context\);/g) ?? []).length).toBe(4);
    expect(engine).toMatch(
      /\[REQUEST_TENANT\]: tenantOf\(parentContext\),/
    );
  });
});
