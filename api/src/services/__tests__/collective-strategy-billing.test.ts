// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * collective-strategy-billing — which strategies are priced when requested BY
 * STRATEGY (not by a priced alias), and at which tier. Pure, dependency-light:
 * the real pricing-tiers policy, the real strategy contract and the real alias
 * resolvers are executed, nothing is mocked.
 *
 * Route-level behaviour (402 / hold / debit through the real handler) is pinned
 * in routes/chat/__tests__/collective-strategy-billing-route.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '@/types';
import {
  STRATEGY_INPUT_VALUES,
  resolveExecutionStrategy,
} from '@/core/orchestration/strategy-contract';
import { resolveAilinVirtualModelAlias } from '@/services/ailin-virtual-model-service';
import {
  attachCollectiveStrategyBillingCarrier,
  effectiveExecutionStrategy,
  isCollectiveStrategyBillingEnabled,
  resolveCollectiveBillingCell,
} from '../collective-strategy-billing';

const req = (over: Partial<ChatRequest> = {}): ChatRequest =>
  ({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...over }) as ChatRequest;

/** execution strategy -> [pricing family, tier] — the tier the BARE composite resolves to. */
const PRICED: Array<[string, string, string]> = [
  ['consensus', 'consensus', 'medium'],
  ['quality-multipass', 'best', 'medium'],
  ['expert-panel', 'expert-panel', 'large'],
  ['debate', 'debate', 'large'],
  ['blind-debate', 'blind-debate', 'large'],
  ['devil-advocate-consensus', 'devil-advocate-consensus', 'medium'],
  ['safety-quorum', 'safety-quorum', 'medium'],
  ['war-room', 'war-room', 'large'],
  ['persona-exploration', 'persona-exploration', 'medium'],
  ['hierarchical', 'hierarchical', 'base'],
  ['compositor', 'compositor', 'large'],
  // R2-02: generate → execute → repair → select. Deliberative, medium..extra.
  ['verified-code', 'verified-code', 'medium'],
];

/**
 * Every OTHER strategy a client can request. Pinned so that adding a strategy to
 * STRATEGY_INPUT_VALUES forces a conscious pricing decision here:
 *  - SOLD-CATALOG non-collective (solo/light class): intentionally unpriced, unchanged;
 *  - NO SOLD CELL (no principled price): the documented residual — NOT priced by this fix.
 */
const UNPRICED_SOLD_NON_COLLECTIVE = ['single', 'parallel', 'auto'];
const UNPRICED_NO_SOLD_CELL = [
  'cost-cascade', // the free-tier strategy
  'sequential',
  'collaborative',
  'hybrid',
  'competitive',
  'massive-parallel',
  'adaptive',
  'contextual',
  'reinforcement',
  'diversity-ensemble',
  'stigmergic-refinement',
  'swarm-explore',
  'clarification-first',
  'research-synthesize',
  'critique-repair',
  'double-diamond',
  'multi-hop-qa',
  'agentic',
  'sensitivity-consensus',
  'tri-role-collective',
];

describe('resolveCollectiveBillingCell', () => {
  it.each(PRICED)('%s is priced as family %s at tier %s', (strategy, family, tier) => {
    const cell = resolveCollectiveBillingCell(strategy);
    expect(cell).toMatchObject({ family, tier, alias: `${family}:${tier}` });
  });

  it.each(PRICED)(
    '%s carries EXACTLY the tier/rate the equivalent bare alias carries (principled mapping)',
    (_strategy, family, tier) => {
      const cell = resolveCollectiveBillingCell(_strategy);
      const alias = resolveAilinVirtualModelAlias(family);
      expect(alias?.tier).toBe(tier);
      expect(cell?.tier).toBe(alias?.tier);
      expect(cell?.rate).toEqual(alias?.tierRate);
    }
  );

  it('matches the billed presets: consensus == ailin-consensus, quality-multipass == ailin-best', () => {
    const consensus = resolveAilinVirtualModelAlias('ailin-consensus');
    const best = resolveAilinVirtualModelAlias('ailin-best');
    expect(resolveCollectiveBillingCell('consensus')).toMatchObject({
      tier: consensus?.tier,
      rate: consensus?.tierRate,
    });
    expect(resolveCollectiveBillingCell('quality-multipass')).toMatchObject({
      tier: best?.tier,
      rate: best?.tierRate,
    });
  });

  it.each([...UNPRICED_SOLD_NON_COLLECTIVE, ...UNPRICED_NO_SOLD_CELL])('%s is NOT priced (unchanged)', (s) => {
    expect(resolveCollectiveBillingCell(s)).toBeNull();
  });

  it.each([undefined, '', 'not-a-strategy', 'media-planner', 'cached'])('%j resolves to nothing', (s) => {
    expect(resolveCollectiveBillingCell(s as string | undefined)).toBeNull();
  });

  it('accepts every client spelling of the same strategy', () => {
    for (const spelling of ['quality', 'quality_multipass', 'quality-multi-pass', 'Quality-Multipass']) {
      expect(resolveCollectiveBillingCell(spelling)?.family).toBe('best');
    }
    expect(resolveCollectiveBillingCell('personas')?.family).toBe('persona-exploration');
    expect(resolveCollectiveBillingCell('WAR-ROOM')?.family).toBe('war-room');
  });

  it('every strategy a client can send is classified (priced, or on an explicit unpriced list) — no silent gaps', () => {
    const execNames = new Set(
      STRATEGY_INPUT_VALUES.map((v) => resolveExecutionStrategy(v)).filter((v): v is NonNullable<typeof v> => !!v)
    );
    const classified = new Set([
      ...PRICED.map(([s]) => s),
      ...UNPRICED_SOLD_NON_COLLECTIVE,
      ...UNPRICED_NO_SOLD_CELL,
    ]);
    const unclassified = [...execNames].filter((s) => !classified.has(s));
    expect(unclassified).toEqual([]);
    // and the priced set is exactly what the resolver prices
    const actuallyPriced = [...execNames].filter((s) => resolveCollectiveBillingCell(s) !== null).sort();
    expect(actuallyPriced).toEqual(PRICED.map(([s]) => s).sort());
  });
});

describe('effectiveExecutionStrategy (mirrors the engine: explicit strategy wins, alias profile fills the gap)', () => {
  it('uses the explicit strategy', () => {
    expect(effectiveExecutionStrategy(req({ strategy: 'war-room' }))).toBe('war-room');
  });
  it('falls back to the client-selectable engine alias profile when no strategy is set', () => {
    expect(effectiveExecutionStrategy(req({ ailin_alias: 'ailin-debate' }))).toBe('debate');
    expect(effectiveExecutionStrategy(req({ ailin_alias: 'ailin-safety' }))).toBe('safety-quorum');
  });
  it('an explicit strategy beats the alias profile', () => {
    expect(effectiveExecutionStrategy(req({ strategy: 'single', ailin_alias: 'ailin-debate' }))).toBe('single');
  });
  it('is undefined with neither', () => {
    expect(effectiveExecutionStrategy(req())).toBeUndefined();
  });
});

describe('attachCollectiveStrategyBillingCarrier', () => {
  it('attaches the carrier + composite alias for the exact attack body shape', () => {
    const r = req({ strategy: 'war-room' });
    const cell = attachCollectiveStrategyBillingCarrier(r);
    expect(cell?.family).toBe('war-room');
    expect(r).toMatchObject({
      ailin_tier: 'large',
      ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
      ailin_alias: 'war-room:large',
    });
  });

  it('never mutates the shared static rate card (the attached rate is a copy)', () => {
    const r = req({ strategy: 'debate' });
    attachCollectiveStrategyBillingCarrier(r);
    r.ailin_tier_rate!.inputPer1MUsd = 0;
    const again = req({ strategy: 'debate' });
    attachCollectiveStrategyBillingCarrier(again);
    expect(again.ailin_tier_rate).toEqual({ inputPer1MUsd: 4, outputPer1MUsd: 20 });
  });

  it('NEVER overrides an existing carrier (sold alias / ailin-auto auto:base / credits-continue)', () => {
    const r = req({
      strategy: 'war-room',
      ailin_tier: 'base',
      ailin_tier_rate: { inputPer1MUsd: 1, outputPer1MUsd: 4 },
      ailin_alias: 'ailin-auto',
    });
    expect(attachCollectiveStrategyBillingCarrier(r)).toBeNull();
    expect(r).toMatchObject({ ailin_tier: 'base', ailin_alias: 'ailin-auto' });
  });

  it.each(['single', 'parallel', 'cost', 'cost-cascade', 'dynamic', 'auto', 'hybrid'])(
    'strategy %s leaves the request untouched (no carrier)',
    (strategy) => {
      const r = req({ strategy: strategy as ChatRequest['strategy'] });
      expect(attachCollectiveStrategyBillingCarrier(r)).toBeNull();
      expect(r.ailin_tier).toBeUndefined();
      expect(r.ailin_tier_rate).toBeUndefined();
      expect(r.ailin_alias).toBeUndefined();
    }
  );

  it('no strategy and no alias profile: untouched (auto-selected collectives are out of scope here)', () => {
    const r = req();
    expect(attachCollectiveStrategyBillingCarrier(r)).toBeNull();
    expect(r.ailin_tier).toBeUndefined();
  });

  it('an engine alias profile that resolves to a collective is priced, and the alias is preserved for the engine', () => {
    const r = req({ ailin_alias: 'ailin-debate' });
    expect(attachCollectiveStrategyBillingCarrier(r)?.family).toBe('debate');
    expect(r.ailin_tier).toBe('large');
    expect(r.ailin_alias).toBe('ailin-debate'); // engine still applies its profile
  });

  it('an alias profile that names no pricing family is preserved', () => {
    const r = req({ ailin_alias: 'ailin-safety' });
    expect(attachCollectiveStrategyBillingCarrier(r)?.family).toBe('safety-quorum');
    expect(r.ailin_alias).toBe('ailin-safety');
  });

  it('a client alias naming a DIFFERENT family is replaced (cannot relabel the policy/TTL family)', () => {
    for (const spoof of ['fast:base', 'ailin-fast', 'single:tiny', 'ailin-parallel']) {
      const r = req({ strategy: 'war-room', ailin_alias: spoof });
      attachCollectiveStrategyBillingCarrier(r);
      expect(r.ailin_alias).toBe('war-room:large');
    }
  });

  it('a client alias naming the SAME family is kept', () => {
    const r = req({ strategy: 'war-room', ailin_alias: 'war-room:extra' });
    attachCollectiveStrategyBillingCarrier(r);
    expect(r.ailin_alias).toBe('war-room:extra'); // same family; tier comes from the server carrier only
    expect(r.ailin_tier).toBe('large');
  });

  it('kill switch COLLECTIVE_STRATEGY_BILLING_ENABLED=false disables the derivation', () => {
    const r = req({ strategy: 'war-room' });
    expect(attachCollectiveStrategyBillingCarrier(r, undefined, { COLLECTIVE_STRATEGY_BILLING_ENABLED: 'false' })).toBeNull();
    expect(r.ailin_tier).toBeUndefined();
  });

  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['garbage', true],
    ['false', false],
    [' FALSE ', false],
  ])('kill switch value %j => enabled=%s (default ON; only an explicit false disables)', (value, enabled) => {
    expect(isCollectiveStrategyBillingEnabled({ COLLECTIVE_STRATEGY_BILLING_ENABLED: value })).toBe(enabled);
  });
});
