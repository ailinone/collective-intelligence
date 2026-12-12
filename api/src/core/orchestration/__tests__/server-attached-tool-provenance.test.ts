// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-07 — `applyRecommendedTools()` stamps the tools the ENGINE attached under
 * the symbol key `SERVER_ATTACHED_TOOL_NAMES`. The tenant allowlist trusts only
 * that stamp to tell a triage-attached vision tool from the same name declared
 * by the client, so it must be (a) set for triage attachments, (b) never set
 * for a name the client declared, and (c) reset on every path, so a value a
 * caller put on the request never survives.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import { toolRegistry } from '@/core/tools/tool-registry';
import type { ProviderRegistry } from '@/providers/provider-registry';
import { SERVER_ATTACHED_TOOL_NAMES } from '@/types';
import type { ChatRequest, OrchestrationContext } from '@/types';

type Apply = (request: ChatRequest, context: OrchestrationContext) => ChatRequest;

function getApply(engine: OrchestrationEngine): Apply {
  return (engine as unknown as { applyRecommendedTools: Apply }).applyRecommendedTools.bind(engine);
}

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
}

function contextRecommending(names: string[]): OrchestrationContext {
  return {
    organizationId: 'org-1',
    userId: 'user-1',
    requestId: 'req-test',
    models: [],
    requiredCapabilities: [],
    __mediaPlannerToolAccess: false,
    triage: { executionPlan: { recommendedTools: names } } as OrchestrationContext['triage'],
  } as OrchestrationContext;
}

const VISION = 'analyze_image';

describe('applyRecommendedTools — server-attached provenance stamp (S0-07)', () => {
  beforeEach(() => {
    toolRegistry.register({
      name: VISION,
      description: 'Analyze image (test registration)',
      category: 'image',
      safeForStrategies: true,
      handler: async (_args, toolCallId) => ({ tool_call_id: toolCallId, success: true }),
    });
    toolRegistry.markInitialized();
  });

  it('stamps a triage-attached tool when the client sent no tools', () => {
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'look' }] };

    const prepared = getApply(makeEngine())(request, contextRecommending([VISION]));

    expect((prepared.tools ?? []).map((t) => t.function?.name)).toContain(VISION);
    expect(prepared[SERVER_ATTACHED_TOOL_NAMES]).toEqual([VISION]);
  });

  it('does not stamp a name the client declared itself (client wins the collision)', () => {
    const request: ChatRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'look' }],
      tools: [{ type: 'function', function: { name: VISION, description: 'client', parameters: {} } }],
    };

    const prepared = getApply(makeEngine())(request, contextRecommending([VISION]));

    expect(prepared[SERVER_ATTACHED_TOOL_NAMES]).toBeUndefined();
  });

  it('resets a stamp already present on the incoming request', () => {
    const request: ChatRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'look' }],
      [SERVER_ATTACHED_TOOL_NAMES]: [VISION],
    };

    const prepared = getApply(makeEngine())(request, contextRecommending([]));

    expect(prepared[SERVER_ATTACHED_TOOL_NAMES]).toBeUndefined();
  });

  it('a JSON request body can never carry the stamp', () => {
    const parsed = JSON.parse(
      JSON.stringify({ messages: [], serverAttachedToolNames: [VISION], [String(SERVER_ATTACHED_TOOL_NAMES)]: [VISION] })
    ) as ChatRequest;
    expect(parsed[SERVER_ATTACHED_TOOL_NAMES]).toBeUndefined();
  });
});
