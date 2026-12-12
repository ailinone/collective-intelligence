// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression (2026-11-02): the execute hook destructured `moderate` off the
 * adapter and invoked it unbound, so `this` was undefined inside every real
 * adapter implementation (openai reads this.providerLog; the OpenAI-compatible
 * hub reads this.metadata). Every candidate crashed before reaching the
 * network and /v1/moderations returned 503 "All moderation candidates failed"
 * with durationMs:0 on every attempt — including the inline chat-output gate.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Model } from '@/types';

const capturedThis: unknown[] = [];

const fakeAdapter = {
  getName: () => 'fake-moderation',
  moderate: function moderate(
    this: unknown,
    _model: Model,
    request: { text: string }
  ) {
    capturedThis.push(this);
    // Reading a `this` property reproduces the real adapters' access pattern;
    // with the historical unbound call this threw TypeError before any I/O.
    return Promise.resolve({
      bound: this !== undefined && this !== null,
      flagged: request.text.includes('bad'),
      categories: {},
      category_scores: {},
    });
  },
};

const fakeRegistry = {
  resolveAdapterForModel: () => ({ adapter: fakeAdapter }),
};

vi.mock('@/services/model-repository', () => ({
  ModelRepository: class {
    searchModelsComplete = async () => [makeModel()];
  },
}));

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => fakeRegistry,
}));

function makeModel(): Model {
  return {
    id: 'mod-1',
    name: 'omni-moderation-latest',
    provider: 'openai',
    status: 'active',
    capabilities: ['moderation', 'safety'],
    metadata: {},
  } as unknown as Model;
}

import { ModerationsOrchestrationService } from '@/services/moderations-orchestration-service';

describe('ModerationsOrchestrationService binding', () => {
  beforeEach(() => {
    capturedThis.length = 0;
  });

  it('invokes adapter.moderate with the adapter as `this` (not unbound)', async () => {
    const service = new ModerationsOrchestrationService();
    const result = await service.moderateContent({
      inputs: ['hello world'],
      userContext: {} as never,
      requestId: 'binding-test',
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0].flagged).toBe(false);
    expect(capturedThis).toHaveLength(1);
    expect(capturedThis[0]).toBe(fakeAdapter);
  });

  it('flags flagged input and preserves input order for batches', async () => {
    const service = new ModerationsOrchestrationService();
    const result = await service.moderateContent({
      inputs: ['bad words here', 'clean text'],
      userContext: {} as never,
      requestId: 'binding-test-batch',
    });

    expect(result.results.map((r) => r.flagged)).toEqual([true, false]);
  });
});
