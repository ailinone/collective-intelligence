// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BlindDebateStrategy — behavioral coverage (SOTA wave 1).
 *
 * Pins the SOTA-wave changes: shared selectPanel between execute/executeStream,
 * typed BlindDebateError replacing the fake empty 200 on total respondent
 * failure (both paths), stream prompt-variant parity, and stream artifact
 * surfacing before the first synthesis token.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution } from '@/types';
import { BlindDebateStrategy, BlindDebateError } from '../blind-debate-strategy';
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
  responses?: Record<string, PresetResponse>;
  /** Force this role to fail for every model (default: none). */
  failRole?: string;
}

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
  strategy: BlindDebateStrategy;
  executeModel: ReturnType<typeof vi.fn>;
} {
  const strategy = new BlindDebateStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.selectPromptVariant = () => null;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];

  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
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
            delta: { role: 'assistant' as const, content: 'Adjudicated answer.' },
            finish_reason: 'stop',
            logprobs: null,
          },
        ],
      } as ChatResponse;
    },
    calculateCost: () => 0.001,
  }));

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      if (role === opts.failRole) {
        return {
          modelId: model.id,
          modelName: model.name,
          role: role as ModelExecution['role'],
          request,
          response: undefined,
          cost: 0,
          durationMs: 5,
          success: false,
          error: 'provider 500',
        };
      }
      const preset = opts.responses?.[model.id] ?? {
        content: `Independent answer from ${model.id}.`,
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

describe('BlindDebateStrategy — behavioral', () => {
  it('adjudicates the strongest-quality model over blind respondents with full metadata', async () => {
    const { strategy, executeModel } = harness();
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.strategyUsed).toBe('blind-debate');
    expect(result.metadata.adjudicator).toBe('voter-a');
    expect(result.metadata.respondents).toBe(2);
    expect(result.metadata.successfulResponses).toBe(2);
    expect(result.metadata.independencePreserved).toBe(true);
    // execute() path: finalResponse IS the adjudicator's mock execution output
    // (voter-a's preset); the streamed variant exercises the real stream.
    expect(result.finalResponse.choices[0].message.content).toContain('Independent answer from voter-a.');

    const roles = result.modelsUsed.map((e) => e.role);
    expect(roles.filter((r) => r === 'respondent')).toHaveLength(2);
    expect(roles).toContain('adjudicator');

    const adjCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'adjudicator'
    ) as unknown as [unknown, Model, ChatRequest, string];
    expect(adjCall[1].id).toBe('voter-a');
    // Adjudicator prompt comes from the catalog and must NOT identify respondents.
    // R1-30: the catalog prompt is the adjudicator's system message and the
    // responses follow the client task in the last (user) message.
    expect(adjCall[2].messages[0].role).toBe('system');
    expect(adjCall[2].messages[0].content).toContain('expert adjudicator');
    const adjUser = adjCall[2].messages[adjCall[2].messages.length - 1].content as string;
    // Blind protocol: respondent contents are present as numbered peer-output
    // blocks under the anonymous role label, never a display name.
    expect(adjUser).toContain('<voter_output index="1" model="respondent">');
    expect(JSON.stringify(adjCall[2].messages)).not.toContain('Voter B');
  });

  it('STRATEGY_PEER_OUTPUT_BLOCKS=off restores the legacy numbered-heading template', async () => {
    vi.stubEnv('STRATEGY_PEER_OUTPUT_BLOCKS', 'off');
    try {
      const { strategy, executeModel } = harness();
      await strategy.execute(makeRequest(), makeContext(panel()));

      const adjCall = executeModel.mock.calls.find(
        (c: unknown[]) => c[3] === 'adjudicator'
      ) as unknown as [unknown, Model, ChatRequest, string];
      const adjUser = adjCall[2].messages[adjCall[2].messages.length - 1].content as string;
      expect(adjUser).toContain('### Response 1:');
      expect(adjUser).not.toContain('<voter_output');
      expect(JSON.stringify(adjCall[2].messages)).not.toContain('Voter B');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('execute: throws typed BlindDebateError when every respondent fails (no fake empty 200)', async () => {
    const { strategy } = harness({ failRole: 'respondent' });
    await expect(strategy.execute(makeRequest(), makeContext(panel()))).rejects.toBeInstanceOf(
      BlindDebateError
    );
  });

  it('executeStream: throws the same typed error on total respondent failure', async () => {
    const { strategy } = harness({ failRole: 'respondent' });
    const chunks: ChatResponse[] = [];
    await expect(async () => {
      for await (const c of strategy.executeStream(makeRequest(), makeContext(panel()))) {
        chunks.push(c);
      }
    }).rejects.toBeInstanceOf(BlindDebateError);
    // No answer content may have leaked before the throw.
    expect(
      chunks.some((c) => (c.choices?.[0] as { delta?: { content?: string } })?.delta?.content)
    ).toBe(false);
  });

  it('stream: surfaces respondent tool-call artifacts before the first answer token', async () => {
    const { strategy } = harness({
      responses: {
        'voter-b': {
          content: 'Independent answer from voter-b.',
          artifacts: [
            { type: 'document', url: 'https://cdn.example.com/notes.md', role: 'respondent' },
          ],
        },
      },
    });
    const chunks: ChatResponse[] = [];
    for await (const c of strategy.executeStream(makeRequest(), makeContext(panel()))) {
      chunks.push(c);
    }
    const artifactChunkIdx = chunks.findIndex(
      (c) =>
        ((c.ailin_metadata as { tool_artifacts?: unknown[] } | undefined)?.tool_artifacts?.length ??
          0) > 0
    );
    expect(artifactChunkIdx).toBeGreaterThanOrEqual(0);
    expect((chunks[artifactChunkIdx].ailin_metadata as { type?: string }).type).toBeUndefined();
    const firstContentIdx = chunks.findIndex(
      (c) => (c.choices?.[0] as { delta?: { content?: string } } | undefined)?.delta?.content
    );
    expect(firstContentIdx).toBeGreaterThan(artifactChunkIdx);
  });

  it('stream parity: respondent executions carry the prompt-variant tag', async () => {
    const { strategy } = harness();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.selectPromptVariant = () => ({ id: 'var-7', content: 'Variant blind prompt' });
    const respondentExecs: ModelExecution[] = [];
    const rawExecute = (
      strategy as unknown as Record<string, unknown>
    ).executeModel as unknown as (...a: unknown[]) => Promise<ModelExecution>;
    (strategy as unknown as Record<string, unknown>).executeModel = async (
      ...args: unknown[]
    ) => {
      const exec = await rawExecute(...args);
      if (exec.role === 'respondent') respondentExecs.push(exec);
      return exec;
    };

    const chunks: ChatResponse[] = [];
    for await (const c of strategy.executeStream(makeRequest(), makeContext(panel()))) {
      chunks.push(c);
    }
    expect(chunks.length).toBeGreaterThan(0);
    expect(respondentExecs).toHaveLength(2);
    for (const exec of respondentExecs) {
      expect(exec.promptVariantId).toBe('var-7');
      expect(exec.promptKey).toBe('blindRespondent');
    }
  });
});
