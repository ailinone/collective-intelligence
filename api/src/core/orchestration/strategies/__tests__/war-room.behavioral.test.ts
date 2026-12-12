// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * WarRoomStrategy — behavioral coverage (SOTA wave 1).
 *
 * Pins: evaluator-scored qualityScore (no more hardcoded 0.9) with the
 * specialist-completion-ratio fallback, Zod-validated decomposition with one
 * LLM repair attempt on malformed JSON, and rework-failure surfacing in
 * metadata (best-effort rework is never silent anymore).
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import { WarRoomStrategy } from '../war-room-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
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

const VALID_DECOMPOSITION = JSON.stringify([
  { id: 1, task: 'Analyze module A' },
  { id: 2, task: 'Review module B' },
]);

interface HarnessOptions {
  /** What the commander returns on the FIRST decompose call (default: valid JSON). */
  commanderRaw?: string;
  /** Model ids whose specialist ('secondary') execution fails. */
  failSpecialists?: string[];
  /** Force 'reworker' executions to fail. */
  failRework?: boolean;
  /** Optional evaluator score. */
  evaluatorScore?: number;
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
  strategy: WarRoomStrategy;
  executeModel: ReturnType<typeof vi.fn>;
} {
  const strategy = new WarRoomStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;

  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused', model.name),
    calculateCost: () => 0.001,
  }));

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      const user = [...request.messages]
        .reverse()
        .find((m) => m.role === 'user');
      const userText = typeof user?.content === 'string' ? user.content : '';
      let content: string;
      let success = true;
      let error: string | undefined;
      if (role === 'coordinator') {
        content = userText.includes('was not the required JSON')
          ? VALID_DECOMPOSITION
          : (opts.commanderRaw ?? VALID_DECOMPOSITION);
      } else if (role === 'secondary') {
        if (opts.failSpecialists?.includes(model.id)) {
          success = false;
          error = 'provider 500';
          content = '';
        } else {
          content = `Specialist analysis from ${model.id}: thorough treatment of the assigned sub-task.`;
        }
      } else if (role === 'reviewer') {
        content =
          'CRITICAL: specialist A omits error handling; specialist B contradicts A on the API boundary; both miss the migration path. '.repeat(
            2
          );
      } else if (role === 'reworker') {
        if (opts.failRework) {
          success = false;
          error = 'rework provider timeout';
          content = '';
        } else {
          content = `Improved specialist output from ${model.id} addressing every critique point.`;
        }
      } else {
        content = 'Final war-room synthesis integrating specialists and critique.';
      }
      return {
        modelId: model.id,
        modelName: model.name,
        role: role as ModelExecution['role'],
        request,
        response: makeChatResponse(content, model.name),
        cost: 0.001,
        durationMs: 5,
        success,
        error,
      };
    }
  );
  anyStrat.executeModel = executeModel;
  anyStrat.executeModelWithReasoning = executeModel;

  if (opts.evaluatorScore !== undefined) {
    strategy.setEvaluator({
      mode: 'mock',
      id: 'mock-quality',
      evaluate: async () => ({
        scoringMode: 'mock',
        evaluatorId: 'mock-quality',
        score: opts.evaluatorScore,
        verdict: 'pass',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      }),
    } as never);
  }
  return { strategy, executeModel };
}

describe('WarRoomStrategy — behavioral', () => {
  it('full pipeline: evaluator-scored qualityScore, rework stats, correct role wiring', async () => {
    const { strategy } = harness({ evaluatorScore: 0.87 });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.strategyUsed).toBe('war-room');
    expect(result.metadata.subTasks).toBe(2);
    expect(result.metadata.commanderModel).toBe('voter-a');
    expect(result.metadata.synthesizerModel).toBe('voter-b');
    expect(result.metadata.criticModel).toBe('voter-c');
    expect(result.qualityScore).toBe(0.87);
    expect(result.metadata.qualitySource).toBe('evaluator:mock-quality');
    expect(result.metadata.rework).toMatchObject({ attempted: 2, improved: 2, keptOriginal: 0 });
    // finalResponse comes from the synthesizer's 'primary' execution.
    expect(result.finalResponse.choices[0].message.content).toContain('war-room synthesis');
  });

  it('no evaluator: qualityScore falls back to the specialist completion ratio (never hardcoded 0.9)', async () => {
    const { strategy } = harness({ failSpecialists: ['voter-c'] });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.metadata.qualitySource).toBe('specialist-completion-ratio');
    expect(result.qualityScore).toBe(0.5);
  });

  it('malformed commander JSON triggers exactly one repair LLM call, then parses', async () => {
    const { strategy, executeModel } = harness({
      commanderRaw: 'I would break this into: 1) analyze module A 2) review module B',
    });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.metadata.subTasks).toBe(2);
    const coordinatorCalls = executeModel.mock.calls.filter(
      (c: unknown[]) => c[3] === 'coordinator'
    );
    expect(coordinatorCalls).toHaveLength(2);
    const repairUser = (coordinatorCalls[1] as [unknown, Model, ChatRequest, string])[2].messages.find(
      (m) => m.role === 'user'
    );
    expect(String(repairUser?.content)).toContain('was not the required JSON');
  });

  it('rework failures keep originals but surface in metadata.rework.failures', async () => {
    const { strategy } = harness({ failRework: true });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.metadata.rework).toMatchObject({
      attempted: 2,
      improved: 0,
      keptOriginal: 2,
    });
    expect(result.metadata.rework.failures).toHaveLength(2);
    // The pipeline still completes on the original specialist outputs.
    expect(result.finalResponse.choices[0].message.content).toContain('war-room synthesis');
  });

  it('zero sub-tasks: honest single-pass quality instead of the old 0.7 constant', async () => {
    const { strategy } = harness({ commanderRaw: '[]', evaluatorScore: 0.8 });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));

    expect(result.metadata.phase).toBe('single_pass');
    expect(result.qualityScore).toBe(0.8);
    expect(result.metadata.qualitySource).toBe('evaluator:mock-quality');
  });

  it('decompose contract rejects non-task JSON objects (Zod guard)', async () => {
    // Valid JSON array whose members lack `task` — parse must fail, repair must
    // rescue, and the run must still complete with parsed sub-tasks.
    const { strategy } = harness({
      commanderRaw: JSON.stringify([{ nope: true }, { alsoNope: 1 }]),
    });
    const result = await strategy.execute(makeRequest(), makeContext(panel()));
    expect(result.metadata.subTasks).toBe(2);
  });
});
