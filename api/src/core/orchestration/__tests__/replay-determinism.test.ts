// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DI-TR-01 (CFM v3): replay determinism — unit tests for the pure seed
 * derivation and the request stamping helper.
 *
 * Pins:
 * - same logical call identity (runId|strategyId|role|attempt) → same seed,
 *   across process restarts (fresh module instance via resetModules);
 * - distinct identities distribute over the 32-bit output space;
 * - applyReplayDeterminismSeed: enabled → stable seed stamped; disabled →
 *   request untouched (same reference, no seed key);
 * - CFM_REPLAY_DETERMINISM defaults OFF in config (frozen-at-import pattern,
 *   same as cost-attribution-flags.test.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '@/types';
import {
  applyReplayDeterminismSeed,
  deriveReplaySeed,
  resolveReplayRunId,
  type ReplaySeedParts,
} from '../replay-determinism';

const PARTS: ReplaySeedParts = {
  runId: 'req-abc123',
  strategyId: 'consensus',
  role: 'voter',
  attempt: 0,
};

const REQUEST: ChatRequest = {
  model: 'some-model',
  messages: [{ role: 'user', content: 'hello' }],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('deriveReplaySeed — pure FNV-1a over runId|strategyId|role|attempt', () => {
  it('same input → same seed', () => {
    expect(deriveReplaySeed(PARTS)).toBe(deriveReplaySeed(PARTS));
  });

  it('deterministic across restarts (fresh module instance)', async () => {
    const before = deriveReplaySeed(PARTS);
    const fresh = await import('../replay-determinism');
    expect(fresh.deriveReplaySeed(PARTS)).toBe(before);
  });

  it('output is a 32-bit unsigned integer', () => {
    const seed = deriveReplaySeed(PARTS);
    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBeGreaterThanOrEqual(0);
    expect(seed).toBeLessThanOrEqual(0xffffffff);
  });

  it('distinct identities distribute (≥99% unique over 2000 identities)', () => {
    const seeds = new Set<number>();
    const total = 2000;
    for (let i = 0; i < total; i++) {
      seeds.add(
        deriveReplaySeed({ runId: `run-${i % 40}`, strategyId: 's', role: `r${i % 7}`, attempt: i })
      );
    }
    // FNV-1a collisions on short distinct keys are rare; allow ≤1%.
    expect(seeds.size).toBeGreaterThanOrEqual(total * 0.99);
  });

  it('each component changes the seed', () => {
    const base = deriveReplaySeed(PARTS);
    expect(deriveReplaySeed({ ...PARTS, runId: 'other' })).not.toBe(base);
    expect(deriveReplaySeed({ ...PARTS, strategyId: 'debate' })).not.toBe(base);
    expect(deriveReplaySeed({ ...PARTS, role: 'critic' })).not.toBe(base);
    expect(deriveReplaySeed({ ...PARTS, attempt: 1 })).not.toBe(base);
  });
});

describe('applyReplayDeterminismSeed — flag-gated stamping', () => {
  it('enabled: stamps a stable seed matching deriveReplaySeed', () => {
    const seeded = applyReplayDeterminismSeed(REQUEST, PARTS, true);
    expect(seeded.seed).toBe(deriveReplaySeed(PARTS));
    expect(applyReplayDeterminismSeed(REQUEST, PARTS, true).seed).toBe(seeded.seed);
  });

  it('disabled: returns the request untouched (same reference, no seed)', () => {
    const result = applyReplayDeterminismSeed(REQUEST, PARTS, false);
    expect(result).toBe(REQUEST);
    expect('seed' in result).toBe(false);
  });

  it('never overwrites an explicitly pinned seed', () => {
    const pinned = applyReplayDeterminismSeed({ ...REQUEST, seed: 42 }, PARTS, true);
    expect(pinned.seed).toBe(42);
  });
});

describe('resolveReplayRunId — run identity fallback chain', () => {
  it('prefers the runtime-augmented requestId over the conversation id', () => {
    const both = Object.assign({}, REQUEST, {
      requestId: 'req-1',
      ailin_session_scope: { conversationId: 'conv-9' },
    });
    expect(resolveReplayRunId(both)).toBe('req-1');
  });

  it('falls back to the session conversation id', () => {
    const withConversation = {
      ...REQUEST,
      ailin_session_scope: { conversationId: 'conv-9' },
    } as ChatRequest;
    expect(resolveReplayRunId(withConversation)).toBe('conv-9');
  });

  it('ends at the documented adhoc-run constant', () => {
    expect(resolveReplayRunId(REQUEST)).toBe('adhoc-run');
  });
});

describe('CFM_REPLAY_DETERMINISM — default-off config contract', () => {
  async function loadFlag(): Promise<boolean | undefined> {
    const { config } = await import('@/config');
    return config.orchestration.replayDeterminism;
  }

  it('unset → orchestration.replayDeterminism false', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', '');
    expect(await loadFlag()).toBe(false);
  });

  it('=true → orchestration.replayDeterminism true', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', 'true');
    expect(await loadFlag()).toBe(true);
  });

  it('helper reads the flag from config (enabled by default = false)', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', '');
    const fresh = await import('../replay-determinism');
    expect(fresh.isReplayDeterminismEnabled()).toBe(false);
    expect(fresh.applyReplayDeterminismSeed(REQUEST, PARTS)).toBe(REQUEST);
  });
});
