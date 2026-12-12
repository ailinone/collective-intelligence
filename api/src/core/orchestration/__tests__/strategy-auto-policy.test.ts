// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * I4 (A05b §4(i)+§5) — STRATEGY_AUTO_POLICY table contract.
 *
 * Pure module-level tests (no engine import — see
 * strategy-reachability.wiring.test.ts for why): classification exactness,
 * kill-switch semantics, evaluateAutoPolicy gate rules and the triage routing
 * data derived from the table.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  STRATEGY_AUTO_POLICY,
  LEGACY_EXPLICIT_ONLY_STRATEGIES,
  INTENT_STRATEGY_ROUTES,
  TRIAGE_STRATEGY_CATALOG,
  evaluateAutoPolicy,
  isAutoSelectableStrategy,
  isAutoPolicyExpansionEnabled,
  routeIntentToStrategy,
  normalizeComplexityForPolicy,
} from '../strategy-auto-policy';

const LEVELS = ['auto', 'gated', 'strong_gate', 'explicit'] as const;
function namesAtLevel(level: (typeof LEVELS)[number]): string[] {
  return Object.entries(STRATEGY_AUTO_POLICY)
    .filter(([, entry]) => entry.autoPolicy === level)
    .map(([name]) => name)
    .sort();
}

afterEach(() => {
  delete process.env.CFM_AUTO_STRATEGY_EXPANSION;
});

describe('STRATEGY_AUTO_POLICY — classification (A05b §5)', () => {
  it('covers exactly the 34 engine-registered strategies', () => {
    // 33 + verified-code (R2-02).
    expect(Object.keys(STRATEGY_AUTO_POLICY)).toHaveLength(34);
  });

  // R2-11 (strategy-governance.ts): the tier caps the level. The four
  // experimental strategies of the historical auto set moved to gated and the
  // fragile debate to explicit; STRATEGY_GOVERNANCE_MODE=legacy restores them
  // (strategy-governance.test.ts).
  it('auto: the stable and promising historical auto strategies + safety-quorum', () => {
    expect(namesAtLevel('auto')).toEqual(
      [
        'single',
        'parallel',
        'sequential',
        'collaborative',
        'hybrid',
        'competitive',
        'expert-panel',
        'quality-multipass',
        'adaptive',
        'critique-repair',
        'safety-quorum',
      ].sort()
    );
  });

  it('gated: the 7 cost-bounded collectives + wave-2 hierarchical + the 4 experimental former auto', () => {
    expect(namesAtLevel('gated')).toEqual(
      [
        'consensus',
        'cost-cascade',
        'contextual',
        'reinforcement',
        'blind-debate',
        'devil-advocate-consensus',
        'diversity-ensemble',
        'stigmergic-refinement',
        'multi-hop-qa',
        'sensitivity-consensus',
        'tri-role-collective',
        'hierarchical',
      ].sort()
    );
  });

  it('strong_gate: research-synthesize and war-room', () => {
    expect(namesAtLevel('strong_gate')).toEqual(['research-synthesize', 'war-room']);
  });

  it('explicit: the 6 never-auto strategies + wave-2 compositor + verified-code + the fragile debate', () => {
    expect(namesAtLevel('explicit')).toEqual(
      [
        'debate',
        'massive-parallel',
        'swarm-explore',
        'double-diamond',
        'persona-exploration',
        'agentic',
        'clarification-first',
        'compositor',
        // Runs code in a remote sandbox: explicit requests only (R2-02).
        'verified-code',
      ].sort()
    );
  });

  it('every entry carries a positive cost ceiling and a justification note', () => {
    for (const [name, entry] of Object.entries(STRATEGY_AUTO_POLICY)) {
      expect(entry.maxCostMultiplier, name).toBeGreaterThan(0);
      expect(entry.note.length, name).toBeGreaterThan(0);
    }
  });

  it('the legacy 16-name block (+ wave-2 names) is a subset of the table', () => {
    // 16 pre-I4 names + hierarchical/compositor (SOTA wave 2): the kill-switch
    // is the panic button, so brand-new strategies stay blocked when
    // expansion is off.
    // + verified-code (R2-02): also blocked when expansion is off.
    expect(LEGACY_EXPLICIT_ONLY_STRATEGIES.size).toBe(19);
    for (const name of LEGACY_EXPLICIT_ONLY_STRATEGIES) {
      expect(STRATEGY_AUTO_POLICY[name], name).toBeDefined();
    }
  });
});

describe('kill-switch — CFM_AUTO_STRATEGY_EXPANSION', () => {
  it('defaults to expansion ON', () => {
    expect(isAutoPolicyExpansionEnabled()).toBe(true);
  });

  it('=false reverts to the legacy 16-name block', () => {
    process.env.CFM_AUTO_STRATEGY_EXPANSION = 'false';
    expect(isAutoPolicyExpansionEnabled()).toBe(false);
    for (const name of LEGACY_EXPLICIT_ONLY_STRATEGIES) {
      expect(isAutoSelectableStrategy(name), name).toBe(false);
      expect(evaluateAutoPolicy(name, {}).allowed, name).toBe(false);
    }
    // The 10 legacy names that are NOT explicit-level under the new table
    // reach the kill-switch branch and say so; the 6 explicit-level ones
    // short-circuit earlier with their own justification.
    const explicitLevel = new Set(namesAtLevel('explicit'));
    for (const name of LEGACY_EXPLICIT_ONLY_STRATEGIES) {
      if (explicitLevel.has(name)) continue;
      expect(evaluateAutoPolicy(name, {}).reason, name).toContain('kill-switch');
    }
    // The historical auto strategies stay selectable under the kill-switch,
    // except the fragile tier (OP026-F03), which is excluded independently.
    for (const name of ['single', 'consensus', 'adaptive', 'critique-repair']) {
      expect(isAutoSelectableStrategy(name), name).toBe(true);
    }
    expect(isAutoSelectableStrategy('debate')).toBe(false);
  });

  it('=false still blocks an explicit-level strategy even with budget signals', () => {
    process.env.CFM_AUTO_STRATEGY_EXPANSION = 'false';
    expect(
      evaluateAutoPolicy('research-synthesize', {
        complexity: 'complex',
        qualityTarget: 0.95,
        budgetUsd: 10,
        estimatedCostUsd: 0.1,
      }).allowed
    ).toBe(false);
  });
});

describe('evaluateAutoPolicy — gate semantics', () => {
  it('unknown names are never auto-selectable', () => {
    for (const name of ['totally-made-up', 'media-planner', '']) {
      const decision = evaluateAutoPolicy(name, {});
      expect(decision.allowed, name).toBe(false);
      expect(decision.reason).toContain('not in STRATEGY_AUTO_POLICY');
    }
  });

  it('hierarchical (wave 2) is gated: budget pre-flight applies', () => {
    // Reconciliation decision (A14): real delegation is name-level
    // selectable but subject to the same budget veto as the other gated
    // collectives.
    expect(evaluateAutoPolicy('hierarchical', {}).allowed).toBe(true);
    expect(
      evaluateAutoPolicy('hierarchical', { budgetUsd: 0.01, estimatedCostUsd: 1 }).allowed
    ).toBe(false);
    expect(
      evaluateAutoPolicy('hierarchical', { budgetUsd: 2, estimatedCostUsd: 1 }).allowed
    ).toBe(true);
  });

  it('compositor (wave 2) is explicit: refused with its justification', () => {
    const decision = evaluateAutoPolicy('compositor', {});
    expect(decision.allowed).toBe(false);
    expect(decision.level).toBe('explicit');
    expect(decision.reason).toBe(STRATEGY_AUTO_POLICY.compositor.note);
  });

  it('explicit-level strategies are refused with their justification', () => {
    const decision = evaluateAutoPolicy('clarification-first', {});
    expect(decision.allowed).toBe(false);
    expect(decision.level).toBe('explicit');
    expect(decision.reason).toBe(STRATEGY_AUTO_POLICY['clarification-first']!.note);
  });

  it('auto strategies need no gate signals', () => {
    const decision = evaluateAutoPolicy('single', {});
    expect(decision).toMatchObject({ allowed: true, level: 'auto' });
  });

  it('gated: allowed without a budget; blocked when the estimate exceeds it', () => {
    expect(evaluateAutoPolicy('blind-debate', {}).allowed).toBe(true);
    expect(
      evaluateAutoPolicy('blind-debate', { budgetUsd: 0.01, estimatedCostUsd: 1 }).allowed
    ).toBe(false);
    expect(
      evaluateAutoPolicy('blind-debate', { budgetUsd: 2, estimatedCostUsd: 1 }).allowed
    ).toBe(true);
  });

  it('gated: budget without an estimate is not a veto (estimate unknown ≠ over budget)', () => {
    expect(evaluateAutoPolicy('multi-hop-qa', { budgetUsd: 0.01 }).allowed).toBe(true);
  });

  it('strong_gate: refuses non-complex tasks', () => {
    expect(evaluateAutoPolicy('war-room', { complexity: 'simple' }).allowed).toBe(false);
    expect(evaluateAutoPolicy('research-synthesize', { complexity: 'moderate' }).allowed).toBe(
      false
    );
  });

  it('strong_gate: complex + quality_target >= 0.9 passes', () => {
    expect(
      evaluateAutoPolicy('war-room', { complexity: 'complex', qualityTarget: 0.9 }).allowed
    ).toBe(true);
    expect(
      evaluateAutoPolicy('war-room', { complexity: 'complex', qualityTarget: 0.89 }).allowed
    ).toBe(false);
  });

  it('strong_gate: complex + explicit budget passes (subject to the estimate)', () => {
    expect(
      evaluateAutoPolicy('research-synthesize', {
        complexity: 'complex',
        budgetUsd: 5,
        estimatedCostUsd: 1,
      }).allowed
    ).toBe(true);
    expect(
      evaluateAutoPolicy('research-synthesize', {
        complexity: 'complex',
        budgetUsd: 0.5,
        estimatedCostUsd: 1,
      }).allowed
    ).toBe(false);
  });

  it('strong_gate: complex without any quality/cost signal is refused', () => {
    const decision = evaluateAutoPolicy('war-room', { complexity: 'complex' });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('strong_gate requires');
  });

  it('triage complexity vocabulary (low/medium/high) is normalized', () => {
    expect(normalizeComplexityForPolicy('high')).toBe('complex');
    expect(normalizeComplexityForPolicy('medium')).toBe('moderate');
    expect(normalizeComplexityForPolicy('low')).toBe('simple');
    expect(
      evaluateAutoPolicy('war-room', { complexity: 'high', qualityTarget: 0.95 }).allowed
    ).toBe(true);
  });
});

describe('INTENT_STRATEGY_ROUTES — every advertised route is a registered key', () => {
  it('contains only STRATEGY_AUTO_POLICY keys', () => {
    for (const [intent, route] of Object.entries(INTENT_STRATEGY_ROUTES)) {
      for (const candidate of [route.high, route.medium, route.low, route.default]) {
        if (candidate !== undefined) {
          expect(STRATEGY_AUTO_POLICY[candidate], `${intent}→${candidate}`).toBeDefined();
        }
      }
    }
  });

  it('architecture no longer routes to the explicit-only swarm-explore', () => {
    expect(INTENT_STRATEGY_ROUTES.architecture?.default).toBe('debate');
    expect(INTENT_STRATEGY_ROUTES.architecture?.default).not.toBe('swarm-explore');
  });

  it('routeIntentToStrategy resolves the historical 15 auto recommendations', () => {
    expect(routeIntentToStrategy('code-generation', 'high')).toBe('debate');
    expect(routeIntentToStrategy('debugging')).toBe('debate');
    expect(routeIntentToStrategy('refactoring', 'high')).toBe('debate');
    expect(routeIntentToStrategy('testing')).toBe('debate');
    expect(routeIntentToStrategy('code-review', 'high')).toBe('devil-advocate-consensus');
    expect(routeIntentToStrategy('analysis', 'high')).toBe('debate');
    expect(routeIntentToStrategy('documentation', 'high')).toBe('stigmergic-refinement');
    expect(routeIntentToStrategy('creative')).toBe('diversity-ensemble');
    expect(routeIntentToStrategy('factual-qa', 'high')).toBe('research-synthesize');
    expect(routeIntentToStrategy('reasoning')).toBe('blind-debate');
    expect(routeIntentToStrategy('adversarial')).toBe('safety-quorum');
    expect(routeIntentToStrategy('qa')).toBe('consensus');
    expect(routeIntentToStrategy('general')).toBe('single');
  });

  it('unknown intents resolve to undefined (caller falls back)', () => {
    expect(routeIntentToStrategy('nonexistent-intent', 'high')).toBeUndefined();
  });
});

describe('TRIAGE_STRATEGY_CATALOG (G6) — advertised set matches the registry', () => {
  it('advertises exactly the policy-table strategies', () => {
    const catalogNames = TRIAGE_STRATEGY_CATALOG.map((s) => s.name).sort();
    expect(catalogNames).toEqual(Object.keys(STRATEGY_AUTO_POLICY).sort());
  });

  it('wave-2 names are REGISTERED now: hierarchical (gated) and compositor (explicit) are advertised', () => {
    // Reconciliation decision (A14, supersedes the wave1 tombstone): both
    // are real registered strategies. Advertising an explicit-level name is
    // the existing pattern (massive-parallel/agentic always were) — the
    // triage recommendation path validates via isAutoSelectableStrategy, so
    // compositor can be NAMED by the LLM but never auto-recommended.
    const names = TRIAGE_STRATEGY_CATALOG.map((s) => s.name);
    expect(names).toContain('hierarchical');
    expect(names).toContain('compositor');
  });

  it('every entry has a non-empty blurb and names are unique', () => {
    const seen = new Set<string>();
    for (const entry of TRIAGE_STRATEGY_CATALOG) {
      expect(entry.blurb.length, entry.name).toBeGreaterThan(0);
      expect(seen.has(entry.name), entry.name).toBe(false);
      seen.add(entry.name);
    }
  });
});
