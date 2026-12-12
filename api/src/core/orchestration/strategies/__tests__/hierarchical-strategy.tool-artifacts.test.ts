// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Batch1 — collective-strategy tool-call artifact passthrough (superseded
 * for the REAL wave-2 delegation: the single-manager-passthrough posture this
 * file originally pinned no longer exists — minModels is 2 and executions
 * flow through plan → topological dispatch → synthesis).
 *
 * The invariant survives unchanged: a participant's `ModelExecution.artifacts`
 * (populated when a tool call during that execution surfaced media — PR1 #476
 * / PR2 #479) must reach the outgoing `OrchestrationResult.toolArtifacts`
 * via mergeArtifacts, not be dropped.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ArtifactRef, ChatRequest, Model, ModelExecution, Tool } from '@/types';
import { HierarchicalStrategy } from '../hierarchical-strategy';
import { makeChatResponse, makeContext, makeModel, makeRequest } from './consensus-strategy.fixtures';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

const GENERATE_MEDIA_TOOL: Tool = {
  type: 'function',
  function: { name: 'generate_media', parameters: {} },
};

describe('HierarchicalStrategy — tool-call artifact passthrough', () => {
  let plannerResponses: string[];

  beforeEach(() => {
    plannerResponses = [];
  });

  it('carries the manager tool-call-surfaced artifact through into toolArtifacts', async () => {
    plannerResponses = ['No decomposition needed — single pass.'];
    const strategy = new HierarchicalStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.emitObserverEvent = vi.fn();
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.withReasoningPrompt = (prompt: string) => prompt;

    const plantedArtifact: ArtifactRef = {
      type: 'video',
      url: 'https://example.test/hierarchical-generated.mp4',
      role: 'primary',
    };

    const models = [
      makeModel({ id: 'manager-model', provider: 'prov-manager' }),
      makeModel({ id: 'worker-model', provider: 'prov-worker' }),
    ];

    anyStrat.getEligibleModels = () => models;
    anyStrat.getAdapterForModel = vi.fn(async (m: Model) => ({
      getName: () => m.provider,
      chatCompletion: async () => makeChatResponse('unused', m.name),
      calculateCost: () => 0.001,
    }));

    anyStrat.executeModelWithRetry = vi.fn(
      async (
        _adapter: unknown,
        m: Model,
        request: ChatRequest,
        role: string
      ): Promise<ModelExecution> => ({
        modelId: m.id,
        modelName: m.name,
        role: role as ModelExecution['role'],
        request,
        response: makeChatResponse(`Response from ${m.id}`, m.name),
        cost: 0.001,
        durationMs: 50,
        success: true,
        // Tool call during the manager's direct answer surfaced media.
        artifacts: role === 'primary' ? [plantedArtifact] : undefined,
      })
    );

    const request: ChatRequest = { ...makeRequest(), tools: [GENERATE_MEDIA_TOOL] };
    const result = await strategy.execute(request, makeContext(models));

    // Plan degenerated to a single manager pass; the artifact planted on that
    // execution must survive into the result's merged artifacts.
    expect(result.toolArtifacts).toBeDefined();
    expect(result.toolArtifacts).toContainEqual(plantedArtifact);
  });
});
