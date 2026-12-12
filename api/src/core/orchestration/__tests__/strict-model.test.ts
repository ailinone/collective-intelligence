// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  StrictModelError,
  assertPlanHonoursPin,
  assertStrictModelHonoured,
  isStrictModelRequest,
  modelMatchesPin,
  pinnedModelOf,
  shouldRethrowPinnedModelError,
} from '../strict-model';
import { detectModelSubstitution, mapSubcallEntries } from '@/services/chat-request-processor';
import { ContextWindowExceededError } from '@/utils/custom-errors';
import type { ChatRequest } from '@/types';

const req = (extra: Record<string, unknown> = {}): ChatRequest =>
  ({
    messages: [{ role: 'user', content: 'hi' }],
    model: 'claude-fable-5',
    ...extra,
  }) as unknown as ChatRequest;

describe('pinnedModelOf / isStrictModelRequest', () => {
  it('sees a concrete model as a pin and auto, aliases and blanks as no pin', () => {
    expect(pinnedModelOf(req())).toBe('claude-fable-5');
    expect(pinnedModelOf(req({ model: ' gpt-5 ' }))).toBe('gpt-5');
    expect(pinnedModelOf(req({ model: 'auto' }))).toBeNull();
    expect(pinnedModelOf(req({ model: 'AUTO' }))).toBeNull();
    expect(pinnedModelOf(req({ model: 'ailin-best' }))).toBeNull();
    expect(pinnedModelOf(req({ model: '  ' }))).toBeNull();
    expect(pinnedModelOf({ messages: [] } as unknown as ChatRequest)).toBeNull();
  });

  it('is off by default, on with the flag, and the explicit flag wins over the environment default', () => {
    expect(isStrictModelRequest(req(), {})).toBe(false);
    expect(isStrictModelRequest(req({ strict_model: true }), {})).toBe(true);
    expect(isStrictModelRequest(req(), { STRICT_MODEL_DEFAULT: 'true' })).toBe(true);
    expect(isStrictModelRequest(req({ strict_model: false }), { STRICT_MODEL_DEFAULT: 'true' })).toBe(false);
    expect(isStrictModelRequest(req(), { STRICT_MODEL_DEFAULT: 'false' })).toBe(false);
  });

  it('only a truthy boolean counts: a string "true" in the body is not the flag', () => {
    expect(isStrictModelRequest(req({ strict_model: 'true' }), {})).toBe(false);
  });

  it('never applies to a request that pins nothing', () => {
    expect(isStrictModelRequest(req({ model: 'auto', strict_model: true }), {})).toBe(false);
    expect(isStrictModelRequest(req({ model: 'ailin-auto', strict_model: true }), { STRICT_MODEL_DEFAULT: 'true' })).toBe(false);
  });
});

describe('StrictModelError', () => {
  it('maps each failure to a 4xx status the chat route relays with its code', () => {
    const cases = [
      ['not_found', 404, 'strict_model_not_found'],
      ['unavailable', 424, 'strict_model_unavailable'],
      ['substituted', 409, 'strict_model_substituted'],
    ] as const;
    for (const [failure, status, code] of cases) {
      const error = new StrictModelError(failure, 'claude-fable-5');
      expect(error.statusCode).toBe(status);
      expect(error.code).toBe(code);
      expect(error.message).toContain('claude-fable-5');
      expect(error.requestedModel).toBe('claude-fable-5');
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    }
  });

  it('never carries provider text or the substitute in the message', () => {
    const error = new StrictModelError('substituted', 'claude-fable-5', { servedModel: 'Qwen/Qwen3-32B' });
    expect(error.message).not.toContain('Qwen');
    expect(error.servedModel).toBe('Qwen/Qwen3-32B');
    expect(JSON.stringify(error.details)).not.toContain('Qwen');
  });
});

describe('shouldRethrowPinnedModelError', () => {
  it('re-throws a context overflow and a strict-model failure, nothing else', () => {
    expect(shouldRethrowPinnedModelError(new ContextWindowExceededError('too big'))).toBe(true);
    expect(shouldRethrowPinnedModelError(new StrictModelError('unavailable', 'm'))).toBe(true);
    expect(shouldRethrowPinnedModelError(new Error('HTTP 500'))).toBe(false);
    expect(shouldRethrowPinnedModelError('boom')).toBe(false);
  });
});

describe('modelMatchesPin / assertPlanHonoursPin', () => {
  it('matches id or name, ignoring case and padding', () => {
    expect(modelMatchesPin('gpt-5', { id: 'GPT-5' })).toBe(true);
    expect(modelMatchesPin('gpt-5', { id: 'x', name: ' gpt-5 ' })).toBe(true);
    expect(modelMatchesPin('gpt-5', { id: 'gpt-5-mini' })).toBe(false);
    expect(modelMatchesPin('gpt-5', {})).toBe(false);
  });

  it('refuses a plan that starts from another model, only for strict requests', () => {
    expect(() => assertPlanHonoursPin(req({ strict_model: true }), { id: 'qwen' }, {})).toThrow(StrictModelError);
    expect(() => assertPlanHonoursPin(req({ strict_model: true }), { id: 'claude-fable-5' }, {})).not.toThrow();
    expect(() => assertPlanHonoursPin(req(), { id: 'qwen' }, {})).not.toThrow();
    expect(() => assertPlanHonoursPin(req({ model: 'auto', strict_model: true }), { id: 'qwen' }, {})).not.toThrow();
  });
});

describe('assertStrictModelHonoured (post-execution check)', () => {
  const executions = [
    { modelId: 'claude-fable-5', modelName: 'claude-fable-5', provider: 'anthropic', success: false },
    { modelId: 'Qwen/Qwen3-32B', modelName: 'Qwen3 32B', provider: 'hf', success: true },
  ];

  it('refuses an answer that came from another model when the request is strict', () => {
    const request = req({ strict_model: true });
    const substitution = detectModelSubstitution({ request, resolvedModel: 'Qwen/Qwen3-32B', modelsUsed: executions });
    expect(substitution.substituted).toBe(true);
    expect(() => assertStrictModelHonoured(request, substitution, 'Qwen/Qwen3-32B', {})).toThrow(StrictModelError);
    try {
      assertStrictModelHonoured(request, substitution, 'Qwen/Qwen3-32B', {});
    } catch (error) {
      expect((error as StrictModelError).code).toBe('strict_model_substituted');
      expect((error as StrictModelError).statusCode).toBe(409);
    }
  });

  it('lets the same substitution through when the request is not strict (default unchanged)', () => {
    const request = req();
    const substitution = detectModelSubstitution({ request, resolvedModel: 'Qwen/Qwen3-32B', modelsUsed: executions });
    expect(() => assertStrictModelHonoured(request, substitution, 'Qwen/Qwen3-32B', {})).not.toThrow();
  });

  it('lets a strict request through when the pin answered', () => {
    const request = req({ strict_model: true });
    const substitution = detectModelSubstitution({
      request,
      resolvedModel: 'claude-fable-5',
      modelsUsed: [{ ...executions[0], success: true }],
    });
    expect(substitution.substituted).toBe(false);
    expect(() => assertStrictModelHonoured(request, substitution, 'claude-fable-5', {})).not.toThrow();
  });
});

describe('as-served identity on the subcall record', () => {
  it('carries the model the provider reported, null when it reported none', () => {
    const entries = mapSubcallEntries(
      [
        { modelId: 'claude-fable-5', modelName: 'claude-fable-5', servedModelId: 'claude-fable-5-20260601', provider: 'anthropic', role: 'primary', cost: 0.1, durationMs: 5, success: true },
        { modelId: 'x', modelName: 'x', role: 'primary', cost: 0, durationMs: 0, success: false },
      ],
      false
    );
    expect(entries[0].provider_model).toBe('claude-fable-5-20260601');
    expect(entries[1].provider_model).toBeNull();
  });
});

describe('strict_model wiring', () => {
  const read = (...parts: string[]) => readFileSync(join(__dirname, '..', '..', '..', ...parts), 'utf8');
  const engine = read('core', 'orchestration', 'orchestration-engine.ts');
  // The route declares the field; the single-model stream it hands to the
  // engine checks the plan and drops the fallback chain.
  const routes = [
    read('routes', 'chat', 'chat-routes.ts'),
    read('core', 'orchestration', 'streaming', 'single-model-stream.ts'),
  ].join('\n');
  const processor = read('services', 'chat-request-processor.ts');
  const base = read('core', 'orchestration', 'base-strategy.ts');

  it('the engine re-throws a strict-model failure instead of recovering it with another model', () => {
    expect(engine.match(/if \(shouldRethrowPinnedModelError\(execErr\)\) \{\s+throw execErr;/g)).toHaveLength(2);
    expect(engine).toContain('streamErr instanceof StrictModelError');
  });

  it('the chat route declares the field, checks the plan and drops the fallback chain', () => {
    expect(routes).toContain('strict_model: {');
    expect(routes).toContain('assertPlanHonoursPin(chatRequest, plan.model);');
    expect(routes).toMatch(/const fallbackModels = isStrictModelRequest\(chatRequest\)\s+\? \[\]/);
    expect(routes).toContain('error instanceof StrictModelError');
  });

  it('the processor refuses a strict request that a substitute answered', () => {
    const detect = processor.indexOf('const substitution = detectModelSubstitution(');
    const assertion = processor.indexOf('assertStrictModelHonoured(enhancedRequest, substitution');
    expect(detect).toBeGreaterThan(-1);
    expect(assertion).toBeGreaterThan(detect);
  });

  it('every execution record keeps the model id the provider reported', () => {
    expect(base).toContain('servedModelId: response.model');
  });
});
