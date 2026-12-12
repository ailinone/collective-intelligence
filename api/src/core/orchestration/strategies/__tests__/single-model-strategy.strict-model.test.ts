// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * strict_model on the single-model strategy (R1-15, CI4-F01).
 *
 * Measured defect: a single arm that pins `claude-fable-5` was answered by
 * `Qwen/Qwen3-32B`. selectBestModel() falls through to dynamic selection when
 * the pin is missing, has no adapter or was excluded after a failure, and
 * execute() keeps asking for "the next candidate", so the second attempt of a
 * failed pin was always another model. With `strict_model` the strategy never
 * leaves the pin: it fails with a StrictModelError instead.
 *
 * The DynamicModelSelector mock records every call, so each test proves the
 * strict path never reached it and the default path still does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SingleModelStrategy } from '../single-model-strategy';
import { StrictModelError } from '../../strict-model';
import type {
  ChatRequest,
  Model,
  ModelExecution,
  OrchestrationContext,
} from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';

const selectModels = vi.fn();
vi.mock('@/core/selection/dynamic-model-selector', () => ({
  getDynamicModelSelector: () => ({ selectModels }),
}));

const model = (id: string): Model =>
  ({ id, name: id, provider: 'test-provider', contextWindow: 100_000 }) as Model;

const adapter = { getName: () => 'test-provider' } as unknown as ProviderAdapter;

const pinnedRequest = (extra: Partial<ChatRequest> = {}): ChatRequest =>
  ({
    messages: [{ role: 'user', content: 'What is the capital of Australia?' }],
    model: 'claude-fable-5',
    user_specified_model: true,
    ...extra,
  }) as ChatRequest;

const executionFor = (m: Model, success: boolean): ModelExecution =>
  ({
    modelId: m.id,
    modelName: m.name,
    provider: m.provider,
    role: 'primary',
    request: {} as ChatRequest,
    response: {
      id: 'x',
      object: 'chat.completion',
      created: 1,
      model: m.id,
      choices: [
        { index: 0, message: { role: 'assistant', content: success ? 'Canberra' : '' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    },
    cost: 0.001,
    durationMs: 10,
    success,
    error: success ? undefined : 'HTTP 500 upstream failure',
  }) as unknown as ModelExecution;

class TestableSingleModelStrategy extends SingleModelStrategy {
  public executed: string[] = [];
  public failIds = new Set<string>();

  public callSelectBestModel(
    request: ChatRequest,
    context: OrchestrationContext,
    excluded?: Set<string>
  ) {
    return this.selectBestModel(request, context, excluded);
  }

  protected override async executeModel(
    _adapter: ProviderAdapter,
    m: Model
  ): Promise<ModelExecution> {
    this.executed.push(m.id);
    return executionFor(m, !this.failIds.has(m.id));
  }
}

function buildStrategy(adapterAvailable = true): TestableSingleModelStrategy {
  const strategy = new TestableSingleModelStrategy();
  (strategy as unknown as { getAdapterForModel: unknown }).getAdapterForModel = async () =>
    adapterAvailable ? adapter : null;
  return strategy;
}

const contextWith = (models: Model[], extra: Record<string, unknown> = {}) =>
  ({ requestId: 'r1', models, ...extra }) as unknown as OrchestrationContext;

beforeEach(() => {
  selectModels.mockReset();
  selectModels.mockResolvedValue([{ model: model('qwen-substitute'), score: 1, reason: 'dynamic' }]);
});

describe('SingleModelStrategy — strict_model', () => {
  it('a pin missing from the pool fails with strict_model_not_found and never reaches dynamic selection', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('qwen-substitute')]);

    const error = await strategy
      .callSelectBestModel(pinnedRequest({ strict_model: true }), context, new Set())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StrictModelError);
    expect((error as StrictModelError).code).toBe('strict_model_not_found');
    expect((error as StrictModelError).statusCode).toBe(404);
    expect((error as StrictModelError).requestedModel).toBe('claude-fable-5');
    expect(selectModels).not.toHaveBeenCalled();
  });

  it('a pin with no adapter fails with strict_model_unavailable', async () => {
    const strategy = buildStrategy(false);
    const context = contextWith([model('claude-fable-5')]);

    const error = await strategy
      .callSelectBestModel(pinnedRequest({ strict_model: true }), context, new Set())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StrictModelError);
    expect((error as StrictModelError).code).toBe('strict_model_unavailable');
    expect(selectModels).not.toHaveBeenCalled();
  });

  it('a retry after the pin failed (pin excluded) does not fall through to another model', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('claude-fable-5'), model('qwen-substitute')]);

    const error = await strategy
      .callSelectBestModel(pinnedRequest({ strict_model: true }), context, new Set(['claude-fable-5']))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StrictModelError);
    expect(selectModels).not.toHaveBeenCalled();
  });

  it('ignores a precomputed selection that is not the pin', async () => {
    const strategy = buildStrategy();
    const other = { model: model('qwen-substitute'), adapter };
    const context = contextWith([model('claude-fable-5')], { precomputedModelSelection: other });

    const result = await strategy.callSelectBestModel(
      pinnedRequest({ strict_model: true }),
      context,
      new Set()
    );

    expect(result?.model.id).toBe('claude-fable-5');
    expect(selectModels).not.toHaveBeenCalled();
  });

  it('keeps a precomputed selection that IS the pin', async () => {
    const strategy = buildStrategy();
    const same = { model: model('claude-fable-5'), adapter };
    const context = contextWith([], { precomputedModelSelection: same });

    const result = await strategy.callSelectBestModel(
      pinnedRequest({ strict_model: true }),
      context,
      new Set()
    );

    expect(result).toBe(same);
  });

  it('default behaviour is unchanged: a pin missing from the pool still falls back to dynamic selection', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('qwen-substitute')]);

    const result = await strategy.callSelectBestModel(pinnedRequest(), context, new Set());

    expect(result?.model.id).toBe('qwen-substitute');
    expect(selectModels).toHaveBeenCalledTimes(1);
  });

  it('strict_model:false wins over STRICT_MODEL_DEFAULT=true', async () => {
    vi.stubEnv('STRICT_MODEL_DEFAULT', 'true');
    try {
      const strategy = buildStrategy();
      const context = contextWith([model('qwen-substitute')]);
      const result = await strategy.callSelectBestModel(
        pinnedRequest({ strict_model: false }),
        context,
        new Set()
      );
      expect(result?.model.id).toBe('qwen-substitute');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('STRICT_MODEL_DEFAULT=true makes a pinned request strict without the flag', async () => {
    vi.stubEnv('STRICT_MODEL_DEFAULT', 'true');
    try {
      const strategy = buildStrategy();
      const context = contextWith([model('qwen-substitute')]);
      const error = await strategy
        .callSelectBestModel(pinnedRequest(), context, new Set())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StrictModelError);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a request that pins nothing is never strict', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('qwen-substitute')]);
    const result = await strategy.callSelectBestModel(
      { messages: [{ role: 'user', content: 'hi' }], model: 'auto', strict_model: true } as ChatRequest,
      context,
      new Set()
    );
    expect(result?.model.id).toBe('qwen-substitute');
  });
});

describe('SingleModelStrategy.execute — strict_model', () => {
  it('a failed pin is executed once and fails with strict_model_unavailable: no second model is tried', async () => {
    const strategy = buildStrategy();
    strategy.failIds.add('claude-fable-5');
    const context = contextWith([model('claude-fable-5'), model('qwen-substitute')]);

    const error = await strategy
      .execute(pinnedRequest({ strict_model: true }), context)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StrictModelError);
    expect((error as StrictModelError).code).toBe('strict_model_unavailable');
    expect(strategy.executed).toEqual(['claude-fable-5']);
    expect(selectModels).not.toHaveBeenCalled();
  });

  it('a healthy pin is answered by the pin', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('claude-fable-5'), model('qwen-substitute')]);

    const result = await strategy.execute(pinnedRequest({ strict_model: true }), context);

    expect(strategy.executed).toEqual(['claude-fable-5']);
    expect(result.modelsUsed.map((m) => m.modelId)).toEqual(['claude-fable-5']);
  });

  it('without strict_model a failed pin is retried on another model (the substitution being closed)', async () => {
    const strategy = buildStrategy();
    strategy.failIds.add('claude-fable-5');
    const context = contextWith([model('claude-fable-5'), model('qwen-substitute')]);

    const result = await strategy.execute(pinnedRequest(), context);

    expect(strategy.executed[0]).toBe('claude-fable-5');
    expect(result.modelsUsed.at(-1)?.modelId).toBe('qwen-substitute');
  });

  it('a stream request for a missing pin fails with a StrictModelError', async () => {
    const strategy = buildStrategy();
    const context = contextWith([model('qwen-substitute')]);

    const drain = async () => {
      for await (const chunk of strategy.executeStream(pinnedRequest({ strict_model: true }), context)) {
        void chunk;
      }
    };

    await expect(drain()).rejects.toBeInstanceOf(StrictModelError);
    expect(selectModels).not.toHaveBeenCalled();
  });
});
