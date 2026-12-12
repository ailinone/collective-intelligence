// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DevilAdvocateConsensusStrategy — behavioral coverage (SOTA wave 1).
 *
 * The critique phase is the strategy's reason to exist: the SOTA wave made
 * critique failure FATAL (retry via executeModelWithRetry's cross-provider
 * fallbacks, then DevilAdvocateError) where both paths previously degraded
 * silently into unpriced plain consensus. These tests pin: role wiring and
 * metadata, fatal critique semantics (adapter-less, failed execution, empty
 * content), catalog-sourced synthesis prompt, and stream parity (artifact
 * surfacing chunk + prompt-variant tagging).
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution } from '@/types';
import { DevilAdvocateConsensusStrategy, DevilAdvocateError } from '../devil-advocate-consensus-strategy';
import { PROMPTS } from '../../prompts/sota-system-prompts';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
  type PresetResponse,
} from './consensus-strategy.fixtures';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

interface HarnessOptions {
  /** Response preset per model id (proposer/critic calls alike). */
  responses?: Record<string, PresetResponse>;
  /** Override the preset entirely for a given role (e.g. force critic failure). */
  roleOverride?: (role: string, model: Model) => ModelExecution | undefined;
  /** Models whose adapter lookup returns null (routing-broken simulation). */
  noAdapterFor?: string[];
}

// Deterministic roles: quality-sorted → voter-a synthesizes, voter-b critiques,
// voter-c proposes.
const panel = () => [
  makeModel({
    id: 'voter-a',
    provider: 'prov-a',
    name: 'Voter A',
    performance: { latencyMs: 900, throughput: 100, quality: 0.95, reliability: 0.95 },
  }),
  makeModel({
    id: 'voter-b',
    provider: 'prov-b',
    name: 'Voter B',
    performance: { latencyMs: 1000, throughput: 100, quality: 0.9, reliability: 0.95 },
  }),
  makeModel({
    id: 'voter-c',
    provider: 'prov-c',
    name: 'Voter C',
    performance: { latencyMs: 1100, throughput: 100, quality: 0.85, reliability: 0.95 },
  }),
];

function harness(opts: HarnessOptions = {}): {
  strategy: DevilAdvocateConsensusStrategy;
  executeModel: ReturnType<typeof vi.fn>;
} {
  const strategy = new DevilAdvocateConsensusStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.selectPromptVariant = () => null;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];

  const adapterFor = (model: Model): unknown =>
    opts.noAdapterFor?.includes(model.id)
      ? null
      : {
          getName: () => model.provider,
          chatCompletion: async () => makeChatResponse('unused', model.name),
          chatCompletionStream: async function* (): AsyncGenerator<ChatResponse, void, unknown> {
            yield {
              id: `stream-${model.id}`,
              object: 'chat.completion.chunk' as const,
              created: Math.floor(Date.now() / 1000),
              model: model.name,
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant' as const, content: 'Final synthesized answer.' },
                  finish_reason: 'stop',
                  logprobs: null,
                },
              ],
            } as ChatResponse;
          },
          calculateCost: () => 0.001,
        };
  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => adapterFor(model));

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      const overridden = opts.roleOverride?.(role, model);
      if (overridden) return overridden;
      const preset = opts.responses?.[model.id] ?? {
        content: `Answer from ${model.id} with enough content to matter.`,
      };
      return {
        modelId: model.id,
        modelName: model.name,
        role: role as ModelExecution['role'],
        request,
        response: makeChatResponse(preset.content, model.name),
        cost: preset.cost ?? 0.001,
        durationMs: preset.durationMs ?? 5,
        success: preset.success !== false,
        error: preset.error,
        artifacts: preset.artifacts,
      };
    }
  );
  anyStrat.executeModel = executeModel;
  anyStrat.executeModelWithReasoning = executeModel;
  return { strategy, executeModel };
}

describe('DevilAdvocateConsensusStrategy — behavioral', () => {
  it('wires roles deterministically, synthesizes from the catalog prompt, and records metadata', async () => {
    const { strategy, executeModel } = harness();
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.strategyUsed).toBe('devil-advocate-consensus');
    expect(result.metadata.synthesizer).toBe('voter-a');
    expect(result.metadata.devilsAdvocate).toBe('voter-b');
    expect(result.metadata.proposers).toBe(1);
    expect(result.metadata.proposals).toBe(1);
    const roles = result.modelsUsed.map((e) => e.role);
    expect(roles).toContain('proposer');
    expect(roles).toContain('critic');
    expect(roles).toContain('synthesizer');

    const synthCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'synthesizer'
    ) as unknown as [unknown, Model, ChatRequest, string];
    // R1-30: the catalog prompt is the synthesizer's system message; the
    // proposals and the review follow the client task in the last message.
    expect(synthCall[2].messages[0].role).toBe('system');
    expect(synthCall[2].messages[0].content).toContain('Lead Synthesizer');
    expect(synthCall[2].messages[synthCall[2].messages.length - 1].content).toContain("CRITIC'S REVIEW:");
  });

  it('fails with a typed error when critique fails after cross-provider fallbacks', async () => {
    const { strategy } = harness({
      roleOverride: (role, model) => {
        if (role !== 'critic') return undefined;
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'critic',
          request: makeRequest(),
          response: undefined,
          cost: 0,
          durationMs: 5,
          success: false,
          error: 'provider 500',
        };
      },
    });
    try {
      await strategy.execute(makeRequest(), makeContext(panel()));
      expect.unreachable('critique failure must be fatal');
    } catch (err) {
      expect(err).toBeInstanceOf(DevilAdvocateError);
      expect((err as DevilAdvocateError).code).toBe('critique-failed');
    }
  });

  it('fails with a typed error when the critic returns success with empty content', async () => {
    const { strategy } = harness({
      roleOverride: (role, model) => {
        if (role !== 'critic') return undefined;
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'critic',
          request: makeRequest(),
          response: makeChatResponse('', model.name),
          cost: 0,
          durationMs: 5,
          success: true,
        };
      },
    });
    await expect(strategy.execute(makeRequest(), makeContext(panel()))).rejects.toBeInstanceOf(
      DevilAdvocateError
    );
  });

  it('fails with no-critique-adapter when routing cannot resolve the critic model', async () => {
    const { strategy } = harness({ noAdapterFor: ['voter-b'] });
    try {
      await strategy.execute(makeRequest(), makeContext(panel()));
      expect.unreachable('missing critic adapter must be fatal');
    } catch (err) {
      expect(err).toBeInstanceOf(DevilAdvocateError);
      expect((err as DevilAdvocateError).code).toBe('no-critique-adapter');
    }
  });

  it('streams: surfaces participant tool-call artifacts in a completion-shaped chunk BEFORE answer content', async () => {
    const artifactPreset: Record<string, PresetResponse> = {
      'voter-c': {
        content: 'Answer from voter-c with enough content to matter.',
        artifacts: [
          { type: 'image', url: 'https://cdn.example.com/chart.png', role: 'proposer' },
        ],
      },
    };
    const { strategy } = harness({ responses: artifactPreset });
    const chunks: ChatResponse[] = [];
    for await (const c of strategy.executeStream(makeRequest(), makeContext(panel()))) {
      chunks.push(c);
    }

    const artifactChunkIdx = chunks.findIndex(
      (c) =>
        Array.isArray((c.ailin_metadata as { tool_artifacts?: unknown[] } | undefined)?.tool_artifacts) &&
        ((c.ailin_metadata as { tool_artifacts?: unknown[] }).tool_artifacts?.length ?? 0) > 0
    );
    expect(artifactChunkIdx).toBeGreaterThanOrEqual(0);
    const artifactChunk = chunks[artifactChunkIdx];
    // Completion shape (no `type`): responses-routes.ts drops type-carrying
    // chunks as metadata-only, and branding skips redaction for them.
    expect((artifactChunk.ailin_metadata as { type?: string }).type).toBeUndefined();
    expect(
      (artifactChunk.ailin_metadata as { tool_artifacts?: Array<{ url: string }> }).tool_artifacts?.[0]?.url
    ).toBe('https://cdn.example.com/chart.png');

    const firstContentIdx = chunks.findIndex(
      (c) => (c.choices?.[0] as { delta?: { content?: string } } | undefined)?.delta?.content
    );
    expect(firstContentIdx).toBeGreaterThan(artifactChunkIdx);
    expect(chunks.some((c) => (c.choices?.[0] as { delta?: { content?: string } })?.delta?.content?.includes('Final synthesized answer.'))).toBe(true);
  });

  it('stream parity: tags prompt-variant executions and uses the variant content for proposers', async () => {
    const { strategy, executeModel } = harness();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.selectPromptVariant = () => ({ id: 'var-1', content: 'Variant proposer prompt' });

    // Capture RESOLVED executions: the strategy mutates the execution object
    // AFTER the mock returns it, so record the objects themselves via a
    // delegating wrapper (vi.fn().mock.results stores the Promise, not the
    // resolved value, for async impls).
    const proposerExecs: ModelExecution[] = [];
    const baseExec = executeModel as unknown as (
      ...a: unknown[]
    ) => Promise<ModelExecution>;
    anyStrat.executeModel = async (...args: unknown[]) => {
      const exec = await baseExec(...args);
      if (exec.role === 'proposer') proposerExecs.push(exec);
      return exec;
    };

    const chunks: ChatResponse[] = [];
    for await (const c of strategy.executeStream(makeRequest(), makeContext(panel()))) {
      chunks.push(c);
    }
    expect(chunks.length).toBeGreaterThan(0);

    const proposerCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'proposer'
    ) as unknown as [unknown, Model, ChatRequest, string] | undefined;
    expect(proposerCall).toBeDefined();
    expect(proposerCall![2].messages[0].content).toContain('Variant proposer prompt');
    expect(proposerExecs).toHaveLength(1);
    expect(proposerExecs[0].promptVariantId).toBe('var-1');
    expect(proposerExecs[0].promptKey).toBe('consensusVoter');
  });

  it('pins the catalog synthesis prompt (no silent reversion to inline strings)', () => {
    expect(PROMPTS.devilAdvocateSynthesis).toContain('Lead Synthesizer');
    expect(PROMPTS.devilAdvocateSynthesis).toContain("Devil's Advocate critique");
    expect(PROMPTS.devilAdvocateSynthesis).toContain('quality gate');
  });
});
