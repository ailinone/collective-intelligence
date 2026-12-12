// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0010 — capability probes must actually run in production.
 *
 * Confirmed (2026-10-23): `ModelCapabilityValidator.validateCapabilities`
 * skips validation whenever `TEST_USE_REAL_API_KEYS !== 'true'` — a
 * test-suite-only flag, never set in prod — so the "runtime capability
 * validation" consumed by the dynamic model selector NEVER runs against a
 * real provider in production. The 2026-09-05 fix made the skip honest
 * (`verified: false`), but validation itself is still dead code for 100% of
 * prod traffic.
 *
 * Desired behavior:
 *  - In production (`NODE_ENV=production`) probes run for real, flag or not.
 *  - Test env keeps the hermetic skip (no provider calls, no 401 floods).
 *  - A cached VERIFIED result wins over everything; a cached SKIP result
 *    must never shadow a later real validation.
 *  - `requestValidation` lets callers (the selector) schedule the probe
 *    WITHOUT blocking the request hot path, deduped in-flight, and persists
 *    a catalog correction only on a DEFINITIVE `invalid` result (every
 *    declared capability failed a real probe) — never on ambiguous
 *    `unknown` (one flaky probe must not prune the catalog).
 *  - A hung adapter cannot wedge the validator: probes time out.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ModelCapabilityValidator } from '@/services/model-capability-validator';
import type { Model } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';

function stubModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'stub/model-1',
    providerId: 'stub',
    provider: 'stub',
    name: 'model-1',
    displayName: 'Stub Model 1',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    capabilities: ['chat'],
    performance: {} as Model['performance'],
    status: 'active',
    ...overrides,
  };
}

function okAdapter(): ProviderAdapter {
  return {
    chatCompletion: vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'test' } }],
    }),
  } as unknown as ProviderAdapter;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('ModelCapabilityValidator — production capability probes (V3-0010)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalFlag = process.env.TEST_USE_REAL_API_KEYS;

  beforeEach(() => {
    delete process.env.TEST_USE_REAL_API_KEYS;
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalFlag === undefined) delete process.env.TEST_USE_REAL_API_KEYS;
    else process.env.TEST_USE_REAL_API_KEYS = originalFlag;
  });

  it('runs REAL provider probes in production (NODE_ENV=production) even without TEST_USE_REAL_API_KEYS', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const model = stubModel();
    const adapter = okAdapter();

    const result = await validator.validateCapabilities(model, adapter);

    expect(adapter.chatCompletion).toHaveBeenCalledTimes(1);
    expect(result.verified).toBe(true);
    expect(result.validationStatus).toBe('valid');
    expect(result.confidence).toBe(1);
  });

  it('serves a cached VERIFIED result first — a follow-up selection does not re-probe', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const adapter = okAdapter();

    await validator.validateCapabilities(stubModel(), adapter);
    const second = await validator.validateCapabilities(stubModel(), adapter);

    expect(adapter.chatCompletion).toHaveBeenCalledTimes(1);
    expect(second.verified).toBe(true);
  });

  it('keeps the hermetic skip in test env, and a cached skip result never shadows a later real validation', async () => {
    process.env.NODE_ENV = 'test';

    const validator = new ModelCapabilityValidator();
    const adapter = okAdapter();

    const skipped = await validator.validateCapabilities(stubModel(), adapter);
    expect(skipped.verified).toBe(false);
    expect(skipped.confidence).toBe(0);
    expect(adapter.chatCompletion).not.toHaveBeenCalled();

    // Same validator instance, now in production: the unverified skip entry
    // must NOT be served from cache — real probes must run.
    process.env.NODE_ENV = 'production';
    const probed = await validator.validateCapabilities(stubModel(), adapter);

    expect(adapter.chatCompletion).toHaveBeenCalledTimes(1);
    expect(probed.verified).toBe(true);
  });

  it('hasVerifiedResult distinguishes probed models from skipped or unknown ones', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    expect(validator.hasVerifiedResult('stub/model-1')).toBe(false);

    await validator.validateCapabilities(stubModel(), okAdapter());
    expect(validator.hasVerifiedResult('stub/model-1')).toBe(true);

    // A skip result must not count as verified.
    const skipValidator = new ModelCapabilityValidator();
    process.env.NODE_ENV = 'test';
    await skipValidator.validateCapabilities(stubModel({ id: 'stub/model-2' }), okAdapter());
    expect(skipValidator.hasVerifiedResult('stub/model-2')).toBe(false);
  });

  it('requestValidation schedules the probe without blocking, dedups in-flight, and skips already-verified models', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const adapter = okAdapter();
    const slow = deferred<{ choices: { message: { content: string } }[] }>();
    (adapter.chatCompletion as ReturnType<typeof vi.fn>).mockReturnValue(slow.promise);

    const model = stubModel();
    validator.requestValidation(model, adapter);
    validator.requestValidation(model, adapter); // in-flight dedup

    expect(adapter.chatCompletion).toHaveBeenCalledTimes(1);

    slow.resolve({ choices: [{ message: { content: 'test' } }] });
    await vi.waitFor(() => {
      expect(validator.hasVerifiedResult(model.id)).toBe(true);
    });

    // Already verified + cached: another schedule must not re-probe.
    validator.requestValidation(model, adapter);
    expect(adapter.chatCompletion).toHaveBeenCalledTimes(1);
  });

  it('background validation persists a catalog correction ONLY on definitive invalid results', async () => {
    process.env.NODE_ENV = 'production';

    // Case 1: ambiguous 'unknown' (chat probe fails, streaming probe passes)
    // must NOT rewrite the catalog — one flaky probe must not prune.
    const unknownValidator = new ModelCapabilityValidator();
    const unknownPersist = vi
      .spyOn(unknownValidator, 'updateModelCapabilities')
      .mockResolvedValue(undefined);
    const mixedAdapter = {
      chatCompletion: vi.fn().mockRejectedValue(new Error('upstream 503')),
      chatCompletionStream: async function* () {
        yield { choices: [{ delta: { content: 'a' } }] };
        yield { choices: [{ delta: { content: 'b' } }] };
      },
    } as unknown as ProviderAdapter;

    unknownValidator.requestValidation(stubModel({ capabilities: ['chat', 'streaming'] }), mixedAdapter);
    await vi.waitFor(() => {
      expect((mixedAdapter.chatCompletion as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
    });
    // Let the background task settle.
    await vi.waitFor(() => {
      expect(unknownValidator.hasVerifiedResult('stub/model-1')).toBe(true);
    });
    expect(unknownPersist).not.toHaveBeenCalled();

    // Case 2: definitive 'invalid' (every declared capability failed a real
    // probe) persists the correction.
    const invalidValidator = new ModelCapabilityValidator();
    const invalidPersist = vi
      .spyOn(invalidValidator, 'updateModelCapabilities')
      .mockResolvedValue(undefined);
    const deadAdapter = {
      chatCompletion: vi.fn().mockRejectedValue(new Error('401 unauthorized')),
    } as unknown as ProviderAdapter;

    invalidValidator.requestValidation(
      stubModel({ id: 'stub/dead-model', capabilities: ['chat', 'streaming'] }),
      deadAdapter
    );
    await vi.waitFor(() => {
      expect(invalidValidator.hasVerifiedResult('stub/dead-model')).toBe(true);
    });
    expect(invalidPersist).toHaveBeenCalledWith('stub/dead-model', []);
  });

  it('a hung adapter probe times out instead of wedging the validator', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator({ probeTimeoutMs: 50 });
    const hungAdapter = {
      chatCompletion: vi.fn().mockReturnValue(new Promise(() => {})),
    } as unknown as ProviderAdapter;

    const result = await validator.validateCapabilities(stubModel(), hungAdapter);

    expect(result.verified).toBe(true);
    expect(result.validationStatus).toBe('invalid');
    expect(result.issues?.[0]).toMatch(/timed out/);
  });

  it('a completed failing probe is cached — later selection passes do not re-probe within the TTL', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const persist = vi.spyOn(validator, 'updateModelCapabilities').mockResolvedValue(undefined);
    const deadAdapter = {
      chatCompletion: vi.fn().mockRejectedValue(new Error('401 unauthorized')),
    } as unknown as ProviderAdapter;
    const model = stubModel({ id: 'stub/dead-key' });

    validator.requestValidation(model, deadAdapter);
    await vi.waitFor(() => {
      expect(validator.hasVerifiedResult(model.id)).toBe(true);
    });
    expect(persist).toHaveBeenCalledWith('stub/dead-key', []);

    // A later selection pass finds a cached (verified) result — no re-probe.
    validator.requestValidation(model, deadAdapter);
    expect((deadAdapter.chatCompletion as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it('backs off after a probe that THROWS before caching — no re-probe storm across selection passes', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const adapter = okAdapter();
    const model = stubModel({ id: 'stub/throwing' });
    const spy = vi.spyOn(
      validator as unknown as { performValidation: () => Promise<never> },
      'performValidation'
    );
    spy.mockRejectedValue(new Error('registry exploded'));

    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      validator.requestValidation(model, adapter);
      await vi.advanceTimersByTimeAsync(0);
      expect(spy).toHaveBeenCalledTimes(1);

      // Still within the backoff window: a later selection pass must NOT
      // schedule another probe (this is the unbounded-re-probe hole).
      validator.requestValidation(model, adapter);
      await vi.advanceTimersByTimeAsync(0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect((adapter.chatCompletion as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

      // Past the backoff window: scheduling resumes (retry is not a lockout).
      vi.setSystemTime(t0 + 16 * 60_000);
      validator.requestValidation(model, adapter);
      await vi.advanceTimersByTimeAsync(0);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a verified success clears the failure backoff', async () => {
    process.env.NODE_ENV = 'production';

    const validator = new ModelCapabilityValidator();
    const adapter = okAdapter();
    const model = stubModel({ id: 'stub/recovering' });
    const spy = vi.spyOn(
      validator as unknown as { performValidation: () => Promise<never> },
      'performValidation'
    );
    spy.mockRejectedValueOnce(new Error('transient'));

    vi.useFakeTimers();
    try {
      validator.requestValidation(model, adapter);
      await vi.advanceTimersByTimeAsync(0);
      const backoff = (
        validator as unknown as { probeBackoffUntil: Map<string, number> }
      ).probeBackoffUntil;
      expect(backoff.size).toBe(1);

      // After the backoff window, the retried probe succeeds — the backoff
      // entry must be cleared, not left to grow forever.
      vi.setSystemTime(Date.now() + 16 * 60_000);
      spy.mockRestore();
      validator.requestValidation(model, adapter);
      await vi.advanceTimersByTimeAsync(0);
      expect(validator.hasVerifiedResult(model.id)).toBe(true);
      expect(backoff.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
