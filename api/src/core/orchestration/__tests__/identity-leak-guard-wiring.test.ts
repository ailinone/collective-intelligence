// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring test for the output-side identity leak guard.
 *
 * `OrchestrationEngine.ensureResponseUsage()` is the one point every
 * strategy's final, non-streaming `ChatResponse` passes through before
 * reaching the caller. This confirms the guard is applied THERE, honours
 * IDENTITY_LEAK_GUARD_MODE (off, shadow, enforce), and is not applied anywhere
 * else by accident (the homonymous function in chat-request-processor.ts only
 * fills in usage, and the guard must not run on that path).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'prom-client';
import type { Counter } from 'prom-client';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatResponse } from '@/types';

type EnsureUsage = (response: ChatResponse) => ChatResponse;

function getEnsureResponseUsage(engine: OrchestrationEngine): EnsureUsage {
  return (engine as unknown as { ensureResponseUsage: EnsureUsage }).ensureResponseUsage.bind(
    engine
  );
}

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
}

function makeResponse(content: string, extra: Record<string, unknown> = {}): ChatResponse {
  return {
    id: 'resp-test',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, ...extra },
        finish_reason: 'stop',
        logprobs: null,
      },
    ],
  } as ChatResponse;
}

async function guardCounterTotal(): Promise<number> {
  const metric = register.getSingleMetric('ci_identity_leak_guard_total') as Counter<string>;
  const { values } = await metric.get();
  return values.reduce((sum, row) => sum + row.value, 0);
}

const LEAK = 'Sou o Qwen, desenvolvido pela Alibaba Cloud.';
const REDACTED = 'Sou o [AI model], desenvolvido pela [AI model].';

const here = dirname(fileURLToPath(import.meta.url));
const engineSource = readFileSync(join(here, '..', 'orchestration-engine.ts'), 'utf8');
const processorSource = readFileSync(
  join(here, '..', '..', '..', 'services', 'chat-request-processor.ts'),
  'utf8'
);

describe('identity leak guard wiring (ensureResponseUsage)', () => {
  beforeEach(() => {
    (
      register.getSingleMetric('ci_identity_leak_guard_total') as Counter<string> | undefined
    )?.reset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('mode off (default): the merge is inert', () => {
    it('leaves a leaked response untouched and counts nothing', async () => {
      delete process.env.IDENTITY_LEAK_GUARD_MODE;
      const result = getEnsureResponseUsage(makeEngine())(makeResponse(LEAK));

      expect(result.choices?.[0]?.message?.content).toBe(LEAK);
      expect(await guardCounterTotal()).toBe(0);
    });
  });

  describe('mode shadow', () => {
    it('counts the leak but returns the response content unchanged', async () => {
      vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'shadow');
      const result = getEnsureResponseUsage(makeEngine())(makeResponse(LEAK));

      expect(result.choices?.[0]?.message?.content).toBe(LEAK);
      expect(await guardCounterTotal()).toBe(1);
    });
  });

  describe('mode enforce', () => {
    beforeEach(() => {
      vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'enforce');
    });

    it('redacts a leaked model name from the final response content', async () => {
      const result = getEnsureResponseUsage(makeEngine())(makeResponse(LEAK));

      expect(result.choices?.[0]?.message?.content).toBe(REDACTED);
      expect(await guardCounterTotal()).toBe(1);
    });

    it('redacts reasoning_content too', () => {
      const result = getEnsureResponseUsage(makeEngine())(
        makeResponse('Here is the answer.', { reasoning_content: LEAK })
      );
      const message = result.choices?.[0]?.message as { reasoning_content?: string };
      expect(message.reasoning_content).toBe(REDACTED);
    });

    it('leaves a legitimate mention of providers and models untouched', async () => {
      const legitimate =
        'GPT-4 and Claude differ in pricing. OpenAI was founded in 2015 by Sam Altman, and `ollama run llama3` runs Llama 3 locally.';
      const result = getEnsureResponseUsage(makeEngine())(makeResponse(legitimate));

      expect(result.choices?.[0]?.message?.content).toBe(legitimate);
      expect(await guardCounterTotal()).toBe(0);
    });

    it('still fills in usage defaults alongside the leak guard', () => {
      const result = getEnsureResponseUsage(makeEngine())(makeResponse(LEAK));

      expect(result.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    });
  });

  describe('single application point', () => {
    it('is applied exactly once in the engine, inside ensureResponseUsage', () => {
      const calls = engineSource.match(/applyIdentityLeakGuard\(/g) ?? [];
      expect(calls).toHaveLength(1);

      const body = engineSource.slice(engineSource.indexOf('private ensureResponseUsage('));
      const nextMethod = body.indexOf('\n  private ', 10);
      expect(body.slice(0, nextMethod)).toContain('applyIdentityLeakGuard(response, this.log)');
    });

    it('is NOT applied by the homonymous ensureResponseUsage of chat-request-processor.ts', () => {
      expect(processorSource).not.toContain('identity-leak-guard');
      expect(processorSource).not.toContain('applyIdentityLeakGuard');
    });
  });
});
