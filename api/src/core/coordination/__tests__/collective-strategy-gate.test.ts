// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests — the wave-3 per-family runtime gate (collective-strategy-gate).
 *
 * Covers the contract the chat gate chain depends on (pre-hold, fail-closed):
 *   - tolerant canary parse (unknown families / non-booleans dropped);
 *   - resolution layering (post-Fase-1-flips): explicit GLOBAL env 'true'
 *     short-circuits (zero I/O), explicit 'false' denies everyone, UNSET
 *     defaults ON with the per-org canary winning in BOTH directions;
 *     non-gated families always on;
 *   - fail-safety: a DB failure reads as "no canary" (the default decides),
 *     never throws;
 *   - 60s canary cache: one DB read per TTL window; an admin write evicts;
 *   - evaluateCollectiveStrategyGate: identity + resolver-based execution
 *     derivation, 403 `strategy_gate_disabled` body shape, case/whitespace
 *     normalization.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const prismaState = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/database/client', () => ({
  prisma: {
    organization: { findUnique: prismaState.findUnique, update: prismaState.update },
  },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    child: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
  },
}));

import {
  clearCollectiveStrategyGateCache,
  collectiveStrategyEnabledFromEnv,
  evaluateCollectiveStrategyGate,
  getCollectiveStrategyConfigForOrg,
  parseOrgCollectiveStrategySettings,
  resolveCollectiveStrategyFamilyEnabled,
  setOrgCollectiveStrategyConfig,
} from '../collective-strategy-gate';
import { collectiveStrategyEnvFlagRawValue } from '@/services/strategy-family';

function orgRow(settings: unknown): { settings: unknown } {
  return { settings };
}

beforeEach(() => {
  clearCollectiveStrategyGateCache();
  prismaState.findUnique.mockReset();
  prismaState.update.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('parseOrgCollectiveStrategySettings', () => {
  it('returns empty for non-object inputs', () => {
    expect(parseOrgCollectiveStrategySettings(null)).toEqual({});
    expect(parseOrgCollectiveStrategySettings(undefined)).toEqual({});
    expect(parseOrgCollectiveStrategySettings(42)).toEqual({});
    expect(parseOrgCollectiveStrategySettings('x')).toEqual({});
    expect(parseOrgCollectiveStrategySettings([])).toEqual({});
    expect(parseOrgCollectiveStrategySettings({})).toEqual({});
    expect(parseOrgCollectiveStrategySettings({ enabled: 'yes' })).toEqual({});
    expect(parseOrgCollectiveStrategySettings({ enabled: [] })).toEqual({});
  });

  it('keeps only gated families with boolean values', () => {
    const out = parseOrgCollectiveStrategySettings({
      enabled: {
        'war-room': true,
        compositor: false,
        consensus: true, // real family but NOT gated → dropped
        'no_such_family': true, // unknown → dropped
        hierarchical: 'yes', // non-boolean → dropped
      },
    });
    expect(out).toEqual({ enabled: { 'war-room': true, compositor: false } });
  });
});

describe('collectiveStrategyEnvFlagRawValue — explicit-boolean parser matrix', () => {
  const FAMILY = 'war-room' as const;

  it("only exact 'true'/'false' (trim+lowercase) count as explicit", () => {
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, { COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED: 'TRUE' })).toBe('true');
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, { COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED: ' False ' })).toBe('false');
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, { COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED: '0' })).toBeUndefined();
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, { COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED: 'yes' })).toBeUndefined();
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, { COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED: '' })).toBeUndefined();
    expect(collectiveStrategyEnvFlagRawValue(FAMILY, {})).toBeUndefined();
  });

  it('the intentional divergence from the boolean read: junk like "yes" is non-explicit HERE but ON in the !== false reads', () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'yes');
    // Raw parser: junk is NOT explicit — canary precedence falls through to the default.
    expect(collectiveStrategyEnvFlagRawValue(FAMILY)).toBeUndefined();
    // Boolean gate read (flips 1-3 posture): ONLY exact 'false' is OFF — everything else ON.
    expect(collectiveStrategyEnabledFromEnv(FAMILY)).toBe(true);
  });

  it('" FALSE " normalizes to explicit-false in BOTH parsers (trim+lowercase first)', () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', ' FALSE ');
    expect(collectiveStrategyEnvFlagRawValue(FAMILY)).toBe('false');
    expect(collectiveStrategyEnabledFromEnv(FAMILY)).toBe(false);
  });
});

describe('resolveCollectiveStrategyFamilyEnabled — layering', () => {
  it('non-gated families are always on and never touch the DB', async () => {
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'consensus');
    expect(on).toBe(true);
    expect(prismaState.findUnique).not.toHaveBeenCalled();
  });

  it('gated family with env flag explicitly ON short-circuits before any DB read', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'true');
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(true);
    expect(prismaState.findUnique).not.toHaveBeenCalled();
  });

  it('explicit env ON beats a canary false (legacy zero-I/O posture preserved)', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'true');
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(true);
    expect(prismaState.findUnique).not.toHaveBeenCalled();
  });

  it('explicit env OFF denies regardless of the org canary', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'false');
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(false);
  });

  it('flag UNSET (default ON), no organizationId → true', async () => {
    const on = await resolveCollectiveStrategyFamilyEnabled(undefined, 'war-room');
    expect(on).toBe(true);
    expect(prismaState.findUnique).not.toHaveBeenCalled();
  });

  it('flag UNSET, org canary enabled → true (canary agrees with the default)', async () => {
    prismaState.findUnique.mockResolvedValue(
      orgRow({ collectiveStrategyConfig: { enabled: { 'war-room': true } } })
    );
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(true);
    expect(prismaState.findUnique).toHaveBeenCalledTimes(1);
  });

  it('CRITICAL: flag UNSET (default ON), org canary explicitly FALSE → false (canary wins both ways)', async () => {
    prismaState.findUnique.mockResolvedValue(
      orgRow({ collectiveStrategyConfig: { enabled: { 'war-room': false } } })
    );
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(false);
  });

  it('flag UNSET + no canary entry for the family → true (default ON)', async () => {
    prismaState.findUnique.mockResolvedValue(
      orgRow({ collectiveStrategyConfig: { enabled: { debate: true } } })
    );
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(true);
  });

  it('DB failure is fail-safe → the default (ON), never throws', async () => {
    prismaState.findUnique.mockRejectedValue(new Error('db down'));
    const on = await resolveCollectiveStrategyFamilyEnabled('org-1', 'war-room');
    expect(on).toBe(true);
  });

  it('org not found → default ON', async () => {
    prismaState.findUnique.mockResolvedValue(null);
    const on = await resolveCollectiveStrategyFamilyEnabled('org-ghost', 'war-room');
    expect(on).toBe(true);
  });
});

describe('canary cache + admin write', () => {
  it('caches the org read for the TTL window (one DB read across calls)', async () => {
    prismaState.findUnique.mockResolvedValue(
      orgRow({ collectiveStrategyConfig: { enabled: { debate: true } } })
    );
    await getCollectiveStrategyConfigForOrg('org-1');
    await getCollectiveStrategyConfigForOrg('org-1');
    expect(prismaState.findUnique).toHaveBeenCalledTimes(1);
  });

  it('empty organizationId short-circuits without a DB read', async () => {
    expect(await getCollectiveStrategyConfigForOrg('')).toEqual({});
    expect(prismaState.findUnique).not.toHaveBeenCalled();
  });

  it('setOrgCollectiveStrategyConfig deep-merges, persists, and evicts the cache', async () => {
    prismaState.findUnique
      .mockResolvedValueOnce(
        orgRow({ other: 'kept', collectiveStrategyConfig: { enabled: { debate: true } } })
      )
      .mockResolvedValue(
        orgRow({
          other: 'kept',
          collectiveStrategyConfig: { enabled: { debate: true, compositor: false } },
        })
      );
    prismaState.update.mockResolvedValue({});

    const merged = await setOrgCollectiveStrategyConfig('org-1', { enabled: { compositor: false } });
    expect(merged).toEqual({ enabled: { debate: true, compositor: false } });
    expect(prismaState.update).toHaveBeenCalledTimes(1);
    const updateArg = prismaState.update.mock.calls[0][0];
    expect(updateArg.where).toEqual({ id: 'org-1' });
    // The sibling `other` key in settings is preserved, not clobbered.
    expect(updateArg.data.settings.other).toBe('kept');
    expect(updateArg.data.settings.collectiveStrategyConfig).toEqual({
      enabled: { debate: true, compositor: false },
    });

    // Cache was evicted: the next read re-queries (call count grows past the
    // single write-path read).
    await getCollectiveStrategyConfigForOrg('org-1');
    expect(prismaState.findUnique).toHaveBeenCalledTimes(2);
  });

  it('setOrgCollectiveStrategyConfig returns null for a missing org (no write)', async () => {
    prismaState.findUnique.mockResolvedValue(null);
    const out = await setOrgCollectiveStrategyConfig('org-ghost', { enabled: { debate: true } });
    expect(out).toBeNull();
    expect(prismaState.update).not.toHaveBeenCalled();
  });

  it('setOrgCollectiveStrategyConfig throws on DB failure (admin writes never lie)', async () => {
    prismaState.findUnique.mockRejectedValue(new Error('db down'));
    await expect(
      setOrgCollectiveStrategyConfig('org-1', { enabled: { debate: true } })
    ).rejects.toThrow('db down');
  });
});

describe('canary cache re-arm race (epoch + in-flight dedupe)', () => {
  it('a read that started before an admin write does NOT re-arm the cache with its stale snapshot', async () => {
    let call = 0;
    let releaseRead!: (v: { settings: unknown }) => void;
    const staleRead = new Promise<{ settings: unknown }>((resolve) => {
      releaseRead = resolve;
    });
    prismaState.findUnique.mockImplementation(() => {
      call += 1;
      if (call === 1) return staleRead; // get #1: pre-write read, pending
      if (call === 2) return Promise.resolve(orgRow({})); // set: current settings read
      // post-write read: the revoked canary is now visible
      return Promise.resolve(
        orgRow({ collectiveStrategyConfig: { enabled: { debate: false } } })
      );
    });
    prismaState.update.mockResolvedValue({});

    const pending = getCollectiveStrategyConfigForOrg('org-1');
    // Admin revocation lands WHILE the pre-write read is still in flight.
    await setOrgCollectiveStrategyConfig('org-1', { enabled: { debate: false } });
    releaseRead(orgRow({})); // pre-revocation snapshot resolves late
    expect(await pending).toEqual({}); // the reader itself still sees its own snapshot

    // The stale snapshot must NOT have re-armed the cache: the next read
    // goes back to the DB and sees the revoked canary (kill-switch wins).
    expect(await getCollectiveStrategyConfigForOrg('org-1')).toEqual({
      enabled: { debate: false },
    });
    expect(prismaState.findUnique).toHaveBeenCalledTimes(3);
  });

  it('concurrent missers share one in-flight DB read (no herd re-arm)', async () => {
    let releaseRead!: (v: { settings: unknown }) => void;
    const read = new Promise<{ settings: unknown }>((resolve) => {
      releaseRead = resolve;
    });
    prismaState.findUnique.mockReturnValue(read as never);

    const a = getCollectiveStrategyConfigForOrg('org-1');
    const b = getCollectiveStrategyConfigForOrg('org-1');
    releaseRead(orgRow({ collectiveStrategyConfig: { enabled: { debate: true } } }));
    const [va, vb] = await Promise.all([a, b]);

    expect(va).toEqual({ enabled: { debate: true } });
    expect(vb).toEqual(va);
    expect(prismaState.findUnique).toHaveBeenCalledTimes(1);
  });
});

describe('evaluateCollectiveStrategyGate', () => {
  it('no strategy field → not applied', async () => {
    expect(await evaluateCollectiveStrategyGate('org-1', {})).toEqual({
      applied: false,
      allowed: true,
    });
    expect(await evaluateCollectiveStrategyGate('org-1', { strategy: '   ' })).toEqual({
      applied: false,
      allowed: true,
    });
  });

  it('non-gated execution names pass through unapplied (consensus, unknown)', async () => {
    expect(await evaluateCollectiveStrategyGate('org-1', { strategy: 'consensus' })).toEqual({
      applied: false,
      allowed: true,
    });
    expect(await evaluateCollectiveStrategyGate('org-1', { strategy: 'gpt-4o' })).toEqual({
      applied: false,
      allowed: true,
    });
  });

  it('gated family, flag explicitly off → 403 fail-closed with the strategy_gate_disabled body', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'false');
    const result = await evaluateCollectiveStrategyGate('org-1', { strategy: 'war-room' });
    expect(result).toMatchObject({
      applied: true,
      allowed: false,
      family: 'war-room',
      status: 403,
      body: {
        code: 'strategy_gate_disabled',
        family: 'war-room',
      },
    });
  });

  it('gated family, env flag ON → allowed', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_COMPOSITOR_ENABLED', 'true');
    const result = await evaluateCollectiveStrategyGate('org-1', { strategy: 'compositor' });
    expect(result).toEqual({ applied: true, allowed: true, family: 'compositor' });
  });

  it('gated family, env off, org canary ON → allowed', async () => {
    prismaState.findUnique.mockResolvedValue(
      orgRow({ collectiveStrategyConfig: { enabled: { hierarchical: true } } })
    );
    const result = await evaluateCollectiveStrategyGate('org-1', { strategy: 'hierarchical' });
    expect(result).toEqual({ applied: true, allowed: true, family: 'hierarchical' });
  });

  it('derives the execution name through the injected resolver (composite carrier path)', async () => {
    // A composite `war-room:large` request carries strategy 'war-room' AFTER
    // normalization, but simulate resolver drift/aliasing to prove the hook:
    // the resolver maps a preset alias onto the gated execution name.
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'false');
    const result = await evaluateCollectiveStrategyGate(
      'org-1',
      { strategy: 'ailin-deliberative' },
      (s) => (s === 'ailin-deliberative' ? 'war-room' : s)
    );
    expect(result).toMatchObject({ applied: true, allowed: false, family: 'war-room' });
  });

  it('case and whitespace are normalized before the gated check', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_WAR_ROOM_ENABLED', 'false');
    const result = await evaluateCollectiveStrategyGate('org-1', { strategy: '  War-Room  ' });
    expect(result).toMatchObject({ applied: true, allowed: false, family: 'war-room' });
  });

  it('resolver returning undefined falls back to the raw strategy name', async () => {
    vi.stubEnv('COLLECTIVE_STRATEGY_DEBATE_ENABLED', 'false');
    const result = await evaluateCollectiveStrategyGate(
      'org-1',
      { strategy: 'debate' },
      () => undefined
    );
    expect(result).toMatchObject({ applied: true, allowed: false, family: 'debate' });
  });
});
