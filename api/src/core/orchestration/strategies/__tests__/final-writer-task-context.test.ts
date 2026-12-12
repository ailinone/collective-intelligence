// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-30 (OP039-F06, OP037-F05, OP037-F01): for each collective strategy, the
 * call that writes the answer the client receives carries the client's
 * system prompt, the conversation history and the media parts of the
 * request. Before the fix these final calls were rebuilt from the joined
 * string user messages only (`ORIGINAL QUESTION: ...`), so the client's
 * system prompt, every assistant turn and every non-string content were lost.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import type { ChatMessage, ChatRequest, Model, ModelExecution } from '@/types';
import { makeChatResponse, makeContext, makeModel } from './consensus-strategy.fixtures';
import { SwarmExploreStrategy } from '../swarm-explore-strategy';
import { ResearchSynthesizeStrategy } from '../research-synthesize-strategy';
import { StigmergicRefinementStrategy } from '../stigmergic-refinement-strategy';
import { BlindDebateStrategy } from '../blind-debate-strategy';
import { DevilAdvocateConsensusStrategy } from '../devil-advocate-consensus-strategy';
import { WarRoomStrategy } from '../war-room-strategy';
import { TriRoleCollectiveStrategy } from '../tri-role-collective-strategy';
import type { BaseStrategy } from '../../base-strategy';

const CLIENT_SYSTEM = 'You are AcmeBot. Reply ONLY with valid YAML.';
const HISTORY_ASSISTANT = 'Noted: the service is orders-api.';
const IMAGE = { type: 'image_url' as const, image_url: { url: 'https://example.test/diagram.png' } };
const LATEST = 'Write its config:\n  replicas: 3\n\tport: 8080';

function clientRequest(): ChatRequest {
  return {
    model: 'auto',
    messages: [
      { role: 'system', content: CLIENT_SYSTEM },
      { role: 'user', content: 'My service is orders-api.' },
      { role: 'assistant', content: HISTORY_ASSISTANT },
      { role: 'user', content: [{ type: 'text', text: LATEST }, IMAGE] },
    ],
  } as ChatRequest;
}

function models(): Model[] {
  return ['a', 'b', 'c', 'd', 'e'].map((k, i) =>
    makeModel({ id: `m-${k}`, provider: `prov-${k}`, name: `Model ${k}`, performance: { latencyMs: 100, throughput: 10, quality: 0.9 - i * 0.01, reliability: 0.99 } } as Partial<Model>)
  );
}

function reply(request: ChatRequest): string {
  const system = request.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
  if (/decomposition commander/i.test(system)) {
    return '[{"id":1,"task":"write the yaml","specialization":"code"},{"id":2,"task":"review it","specialization":"review"}]';
  }
  if (/VERDICT: ACCEPT/.test(system)) return 'VERDICT: ACCEPT\nThe answer satisfies the plan.';
  return 'replicas: 3\nport: 8080\n';
}

function wire(strategy: BaseStrategy): ChatRequest[] {
  const calls: ChatRequest[] = [];
  const s = strategy as unknown as Record<string, unknown>;
  s.emitObserverEvent = vi.fn();
  s.drainObserverChunks = async () => [];
  s.isReasoningEnabled = () => false;
  s.getAdapterForModel = vi.fn(async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused'),
    calculateCost: () => 0.001,
  }));
  const exec = async (_a: unknown, model: Model, request: ChatRequest, role: string): Promise<ModelExecution> => {
    calls.push(request);
    return {
      modelId: model.id,
      modelName: model.name,
      role: role as ModelExecution['role'],
      request,
      response: makeChatResponse(reply(request), model.name),
      cost: 0.001,
      durationMs: 5,
      success: true,
    };
  };
  s.executeModel = vi.fn(exec);
  s.executeModelWithTools = vi.fn(exec);
  s.executeModelWithReasoning = vi.fn(exec);
  return calls;
}

function textOf(messages: ChatMessage[]): string {
  return messages
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n')
    )
    .join('\n');
}

function expectTaskPreserved(request: ChatRequest): void {
  const systems = request.messages.filter((m) => m.role === 'system');
  expect(systems.some((m) => typeof m.content === 'string' && m.content.includes(CLIENT_SYSTEM))).toBe(true);
  const all = textOf(request.messages);
  expect(all).toContain(HISTORY_ASSISTANT);
  expect(all).toContain(LATEST); // newlines and indentation intact
  const parts = request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
  expect(parts).toContainEqual(IMAGE);
}

/** The final writer is NOT a worker that just replays `request.messages`. */
function isReplay(request: ChatRequest): boolean {
  return request.messages.some((m) => m.role === 'assistant' && m.content === HISTORY_ASSISTANT);
}

const CASES: Array<{ name: string; make: () => BaseStrategy; writerMarker: RegExp }> = [
  { name: 'swarm-explore', make: () => new SwarmExploreStrategy(), writerMarker: /EXPLORATIONS:/ },
  { name: 'research-synthesize', make: () => new ResearchSynthesizeStrategy(), writerMarker: /RANKED EVIDENCE:/ },
  { name: 'stigmergic-refinement', make: () => new StigmergicRefinementStrategy(), writerMarker: /CURRENT VERSION:/ },
  { name: 'blind-debate', make: () => new BlindDebateStrategy(), writerMarker: /INDEPENDENT RESPONSES:/ },
  { name: 'devil-advocate-consensus', make: () => new DevilAdvocateConsensusStrategy(), writerMarker: /CRITIC'S REVIEW:/ },
  { name: 'war-room', make: () => new WarRoomStrategy(), writerMarker: /Critique \(address these issues\)/ },
  { name: 'tri-role-collective (solver)', make: () => new TriRoleCollectiveStrategy(), writerMarker: /Produce the answer now\./ },
];

afterEach(() => {
  delete process.env.COLLECTIVE_TASK_CONTEXT;
});

describe('final writer receives the client task', () => {
  for (const c of CASES) {
    it(`${c.name}: system, history and media reach the final writer`, async () => {
      const strategy = c.make();
      const calls = wire(strategy);
      await strategy.execute(clientRequest(), makeContext(models()));
      const writers = calls.filter((r) => !isReplay(r) && c.writerMarker.test(textOf(r.messages)));
      expect(writers.length).toBeGreaterThan(0);
      for (const w of writers) expectTaskPreserved(w);
    });
  }

  it('tri-role auditor judges the solver answer with its newlines (OP037-F01)', async () => {
    const strategy = new TriRoleCollectiveStrategy();
    const calls = wire(strategy);
    await strategy.execute(clientRequest(), makeContext(models()));
    const auditor = calls.find((r) => /Provide your verdict now\./.test(textOf(r.messages)));
    expect(auditor).toBeDefined();
    expect(textOf(auditor!.messages)).toContain('replicas: 3\nport: 8080');
    expectTaskPreserved(auditor!);
  });

  it('kill switch restores the previous prompt (no client system in the writer)', async () => {
    process.env.COLLECTIVE_TASK_CONTEXT = 'off';
    const strategy = new SwarmExploreStrategy();
    const calls = wire(strategy);
    await strategy.execute(clientRequest(), makeContext(models()));
    const writer = calls.find((r) => !isReplay(r) && /EXPLORATIONS:/.test(textOf(r.messages)));
    expect(writer).toBeDefined();
    expect(textOf(writer!.messages)).not.toContain(CLIENT_SYSTEM);
  });
});
