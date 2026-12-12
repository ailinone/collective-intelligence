// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-13: the triage gate in front of the LLM, and its wiring in TriagingService.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import type { ChatRequest, OrchestrationContext, TriageDecision } from '@/types';
import { TriagingService } from '../../triage-service';
import { observeLlmTriage, precheckLocalTriage, resetLocalTriageCache } from '../local-triage-gate';
import { TriageDecisionCache } from '../triage-decision-cache';

const ctx = (organizationId = 'org-a'): OrchestrationContext =>
  ({ requestId: 'r', organizationId, models: [], taskType: 'general', contextSize: 0 }) as unknown as OrchestrationContext;
const req = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content }],
  ...extra,
});
const llmDecision = (intent: TriageDecision['intent'], complexity: TriageDecision['complexity'] = 'low'): TriageDecision =>
  ({ intent, complexity, reason: 'llm', source: 'llm' }) as TriageDecision;

async function counted(outcome: string, mode: string): Promise<number> {
  const metric = (await register.getMetricsAsJSON()).find((m) => m.name === 'ci_local_triage_total');
  const value = (metric?.values ?? []).find((v) => v.labels.outcome === outcome && v.labels.mode === mode);
  return Number(value?.value ?? 0);
}

beforeEach(() => {
  resetLocalTriageCache();
  register.getSingleMetric('ci_local_triage_total')?.reset();
});
afterEach(() => {
  delete process.env.LOCAL_TRIAGE_MODE;
  delete process.env.LOCAL_TRIAGE_MIN_MARGIN;
  vi.restoreAllMocks();
});

describe('precheckLocalTriage', () => {
  it('off (default) consults nothing', () => {
    expect(precheckLocalTriage(req('Traduza para o inglês: bom dia'), ctx())).toEqual({ mode: 'off' });
  });

  it('enforce accepts a sure label and defers an unsure one', () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    expect(precheckLocalTriage(req('Traduza para o inglês: bom dia'), ctx()).accepted).toMatchObject({
      intent: 'translation',
      source: 'local',
    });
    expect(precheckLocalTriage(req('the weather and the long walk home yesterday evening'), ctx()).accepted).toBeUndefined();
  });

  it('the margin threshold decides: at 1 nothing is sure', () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    process.env.LOCAL_TRIAGE_MIN_MARGIN = '1';
    expect(precheckLocalTriage(req('Traduza para o inglês: bom dia'), ctx()).accepted).toBeUndefined();
  });

  it('a label the LLM produced is reused for the same prompt and organization only', () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    const prompt = 'the weather and the long walk home yesterday evening';
    const first = precheckLocalTriage(req(prompt), ctx('org-a'));
    expect(first.accepted).toBeUndefined();
    observeLlmTriage(first, llmDecision('creative', 'medium'));
    expect(precheckLocalTriage(req(prompt), ctx('org-a')).accepted).toMatchObject({
      intent: 'creative',
      complexity: 'medium',
      source: 'cache',
    });
    expect(precheckLocalTriage(req(prompt), ctx('org-b')).accepted).toBeUndefined();
  });

  it('a request with tools neither reads nor feeds the cache', () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    const tools = [{ type: 'function', function: { name: 'f', parameters: {} } }] as ChatRequest['tools'];
    const withTools = precheckLocalTriage(req('the weather and the long walk home', { tools }), ctx());
    observeLlmTriage(withTools, llmDecision('agentic-tool-use'));
    expect(precheckLocalTriage(req('the weather and the long walk home'), ctx()).accepted).toBeUndefined();
  });

  it('a heuristic fallback decision is not cached as if it were the LLM', () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    const prompt = 'the weather and the long walk home yesterday evening';
    observeLlmTriage(precheckLocalTriage(req(prompt), ctx()), { ...llmDecision('qa'), source: 'heuristic' });
    expect(precheckLocalTriage(req(prompt), ctx()).accepted).toBeUndefined();
  });

  it('shadow never accepts, and counts agreement with the LLM', async () => {
    process.env.LOCAL_TRIAGE_MODE = 'shadow';
    const sure = precheckLocalTriage(req('Traduza para o inglês: bom dia'), ctx());
    expect(sure.accepted).toBeUndefined();
    observeLlmTriage(sure, llmDecision('translation'));
    observeLlmTriage(precheckLocalTriage(req('Escreva um poema sobre o mar'), ctx()), llmDecision('qa'));
    observeLlmTriage(precheckLocalTriage(req('the weather and the long walk home'), ctx()), llmDecision('qa'));
    expect(await counted('agree', 'shadow')).toBe(1);
    expect(await counted('disagree', 'shadow')).toBe(1);
    expect(await counted('would_defer', 'shadow')).toBe(1);
  });

  it('the cache key does not contain the prompt', () => {
    const key = TriageDecisionCache.key({ organizationId: 'o', strategy: 'auto', normalizedText: 'segredo do cliente' });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('segredo');
  });
});

describe('TriagingService wiring (singleModelTriage)', () => {
  type Internals = {
    singleModelTriage(request: ChatRequest, context: OrchestrationContext): Promise<TriageDecision | undefined>;
    selectTriageModel: (...args: unknown[]) => Promise<unknown>;
  };
  const service = (): TriagingService & Internals =>
    new TriagingService({} as never, { temperature: 0.1, maxTokens: 512 }) as unknown as TriagingService & Internals;

  it('enforce: a sure label returns without selecting a triage model', async () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    const s = service();
    const select = vi.spyOn(s, 'selectTriageModel').mockResolvedValue(undefined);
    const decision = await s.singleModelTriage(req('Escreva testes unitários com jest para o reducer'), ctx());
    expect(select).not.toHaveBeenCalled();
    expect(decision).toMatchObject({
      intent: 'testing',
      source: 'heuristic',
      costUsd: 0,
      confidenceScore: { kind: 'heuristic', sourceHint: 'local-classifier' },
    });
    expect(decision?.executionPlan?.stages?.[0]?.name).toBe('main');
    expect(decision?.recommendedStrategy).toBeDefined();
  });

  it('off: the triage model is selected as before', async () => {
    const s = service();
    const select = vi.spyOn(s, 'selectTriageModel').mockResolvedValue(undefined);
    await s.singleModelTriage(req('Escreva testes unitários com jest para o reducer'), ctx());
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('enforce with an unsure label still asks the LLM path', async () => {
    process.env.LOCAL_TRIAGE_MODE = 'enforce';
    const s = service();
    const select = vi.spyOn(s, 'selectTriageModel').mockResolvedValue(undefined);
    await s.singleModelTriage(req('the weather and the long walk home yesterday evening'), ctx());
    expect(select).toHaveBeenCalledTimes(1);
  });
});
