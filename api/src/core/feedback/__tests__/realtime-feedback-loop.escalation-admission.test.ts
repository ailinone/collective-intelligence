// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A4-07 (CFM v4) — the OI-10 archive escalation boundary check runs through
 * the contextual admission choke point (`evaluateAdmission`), not the policy
 * table directly.
 *
 * Before the migration, the escalation called `evaluateAutoPolicy` directly:
 * an explicit-level escalation candidate could never execute (the policy
 * table still rejected it), but the rejection was silent — no
 * `ci_admission_rejected_total` series, no COGS-ceiling pre-flight. The
 * migration closes that last admission bypass; these tests pin both sides:
 *
 * 1. an explicit-level escalation candidate is still blocked (SAC-01/I4 G1
 *    preserved) AND the rejection is now counted with reason 'explicit';
 * 2. an auto-eligible escalation candidate still executes (liveness kept).
 *
 * Hermetic: validator/scorer/logger mocked; strategies are stubs; metrics go
 * to the real prom-client registry (delta-asserted, no mocks).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { register } from 'prom-client';

vi.mock('@/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));

vi.mock('@/core/validation/quality-validator', () => ({
  getQualityValidator: () => ({
    validate: vi.fn().mockResolvedValue({ valid: true, issues: [], suggestions: [], metadata: {} }),
    autoFix: vi.fn(),
  }),
}));

vi.mock('@/core/quality/quality-scorer', () => ({
  getQualityScorer: () => ({
    calculateScore: vi.fn().mockReturnValue({
      overall: 0.1,
      dimensions: { correctness: 0.1, completeness: 0.1, clarity: 0.1, efficiency: 0.1, relevance: 0.1 },
      confidence: 1,
      reasoning: ['test'],
    }),
  }),
}));

import { RealtimeFeedbackLoop, type RealtimeFeedbackConfig } from '../realtime-feedback-loop';
import type { BaseStrategy } from '@/core/orchestration/base-strategy';
import type { ChatRequest, OrchestrationContext, OrchestrationResult } from '@/types';

function makeStrategy(name: string): BaseStrategy {
  const executed: ChatRequest[] = [];
  const strategy = {
    getMetadata: () => ({
      name,
      description: `test ${name}`,
      minModels: 1,
      maxModels: 3,
      suitableFor: ['qa'],
    }),
    execute: vi.fn(async (request: ChatRequest): Promise<OrchestrationResult> => {
      executed.push(request);
      return {
        finalResponse: {
          id: `resp-${name}`,
          object: 'chat.completion',
          created: 0,
          model: 'test',
          choices: [{ index: 0, message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
        modelsUsed: [{ model: 'm1', provider: 'p1', success: true, role: 'primary' } as never],
        totalCost: 0.001,
        totalDuration: 10,
        qualityScore: 0.1,
        metadata: {},
      };
    }),
  } as unknown as BaseStrategy;
  return Object.assign(strategy, { __executed: executed }) as BaseStrategy & { __executed: ChatRequest[] };
}

function makeContext(): OrchestrationContext {
  return {
    organizationId: 'org-1',
    userId: 'user-1',
    requestId: 'req-esc',
    models: [],
    requiredCapabilities: [],
    qualityTarget: 0.9,
  } as OrchestrationContext;
}

async function rejectedTotal(strategy: string, reasonLabel: string): Promise<number> {
  const metric = register.getSingleMetric('ci_admission_rejected_total');
  if (!metric) return 0;
  const { values } = await (metric as { get(): Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }> }).get();
  return values
    .filter((v) => v.labels.strategy === strategy && v.labels.reason_label === reasonLabel)
    .reduce((s, v) => s + v.value, 0);
}

describe('OI-10 escalation runs through the admission choke point (A4-07)', () => {
  beforeEach(() => {
    process.env.CFM_CONTEXTUAL_ADMISSION = 'true';
  });

  it('explicit-level escalation candidate is blocked AND the rejection is counted', async () => {
    const primary = makeStrategy('single');
    const escalation = makeStrategy('compositor'); // explicit-only in STRATEGY_AUTO_POLICY
    const loop = new RealtimeFeedbackLoop();
    const config: RealtimeFeedbackConfig = {
      maxIterations: 1,
      qualityThreshold: 0.9,
      escalationStrategy: escalation,
      escalationReason: 'test',
    };

    const before = await rejectedTotal('compositor', 'explicit');
    const result = await loop.executeWithFeedback(primary, { model: 'auto', messages: [{ role: 'user', content: 'q' }] }, makeContext(), config);

    // Escalation never executed…
    expect((escalation as BaseStrategy & { execute: ReturnType<typeof vi.fn> }).execute).not.toHaveBeenCalled();
    // …and the rejection now lands on the choke-point counter (silent before).
    expect(await rejectedTotal('compositor', 'explicit')).toBe(before + 1);
    expect(result.metadata?.feedback_summary?.status).toBeDefined();
  });

  it('auto-eligible escalation candidate still executes (liveness kept)', async () => {
    const primary = makeStrategy('single');
    const escalation = makeStrategy('consensus'); // auto-eligible in STRATEGY_AUTO_POLICY
    const loop = new RealtimeFeedbackLoop();
    const config: RealtimeFeedbackConfig = {
      maxIterations: 1,
      qualityThreshold: 0.9,
      escalationStrategy: escalation,
      escalationReason: 'test',
    };

    await loop.executeWithFeedback(primary, { model: 'auto', messages: [{ role: 'user', content: 'q' }] }, makeContext(), config);

    expect((escalation as BaseStrategy & { execute: ReturnType<typeof vi.fn> }).execute).toHaveBeenCalledTimes(1);
  });
});
