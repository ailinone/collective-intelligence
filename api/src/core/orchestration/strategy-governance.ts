// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * One governance table for every registered strategy (R2-11).
 *
 * Two tables used to classify the same strategies with incompatible evidence:
 * `strategy-tiers.ts` (pilot evidence: stable, promising, experimental,
 * fragile, with an `includeInProduction` flag nobody read) and
 * `STRATEGY_AUTO_POLICY` (whether automatic paths may pick a strategy). The
 * audit found `debate` classified fragile in one and "auto" in the other, and
 * four experimental strategies that the tier table called "research only"
 * running on every automatic path.
 *
 * Each row below is now the only place a strategy is classified; the tier
 * table and the auto policy are views of it. The two classifications are tied
 * by one rule: the tier caps the automatic level (`TIER_AUTO_CEILING`).
 *
 *   stable, promising  any level
 *   experimental       at most `gated` (automatic only behind the budget pre-flight)
 *   fragile            `explicit` (only when the caller names it)
 *
 * `governanceDivergences()` lists the rows that break the rule; a structural
 * test keeps it empty. The rows that the fusion made stricter keep their
 * previous level in `legacyAutoPolicy`, and `STRATEGY_GOVERNANCE_MODE=legacy`
 * restores it (rollback).
 *
 * `topology` and `collective` describe what the strategy does, for the
 * evidence gate (strategy-evidence-gate.ts): a collective is any strategy that
 * spends more than one model's answer on a request.
 */

import { readMode } from '@/config/env-registry';

export type StrategyTier = 'stable' | 'promising' | 'experimental' | 'fragile';

export type StrategyAutoPolicyLevel = 'auto' | 'gated' | 'strong_gate' | 'explicit';

export type StrategyTopology =
  | 'single-model'
  | 'pipeline'
  | 'fanout-select'
  | 'fanout-synthesize'
  | 'cascade'
  | 'critique-loop'
  | 'debate'
  | 'quorum'
  | 'decompose'
  | 'compose'
  | 'meta-router'
  | 'agent'
  | 'utility';

export interface StrategyGovernanceRow {
  /** Pilot evidence (C3, 555 executions: execution success, not superiority). */
  readonly tier: StrategyTier;
  /** Whether, and with which guard, automatic paths may pick it. */
  readonly autoPolicy: StrategyAutoPolicyLevel;
  /** Level before the fusion, when the fusion made it stricter (rollback only). */
  readonly legacyAutoPolicy?: StrategyAutoPolicyLevel;
  /** Ceiling over the metadata's estimatedCostMultiplier. */
  readonly maxCostMultiplier: number;
  readonly topology: StrategyTopology;
  /** More than one model's answer per request. */
  readonly collective: boolean;
  /** Objective justification, surfaced in policy denials. */
  readonly note: string;
}

/** Strictness order of the automatic levels: a higher number admits fewer requests. */
export const AUTO_LEVEL_STRICTNESS: Readonly<Record<StrategyAutoPolicyLevel, number>> = {
  auto: 0,
  gated: 1,
  strong_gate: 2,
  explicit: 3,
};

/** The most permissive automatic level each tier allows. */
export const TIER_AUTO_CEILING: Readonly<Record<StrategyTier, StrategyAutoPolicyLevel>> = {
  stable: 'auto',
  promising: 'auto',
  experimental: 'gated',
  fragile: 'explicit',
};

const row = (
  tier: StrategyTier,
  autoPolicy: StrategyAutoPolicyLevel,
  maxCostMultiplier: number,
  topology: StrategyTopology,
  collective: boolean,
  note: string,
  legacyAutoPolicy?: StrategyAutoPolicyLevel
): StrategyGovernanceRow => ({
  tier,
  autoPolicy,
  maxCostMultiplier,
  topology,
  collective,
  note,
  ...(legacyAutoPolicy ? { legacyAutoPolicy } : {}),
});

const EXPERIMENTAL_GATED = 'experimental tier: automatic only behind the budget pre-flight (R2-11)';

/** All 34 engine-registered strategies. Cost multipliers mirror the strategy metadata (A05b §2.3). */
export const STRATEGY_GOVERNANCE: Readonly<Record<string, StrategyGovernanceRow>> = {
  single: row('stable', 'auto', 1.0, 'single-model', false, 'baseline single-model path'),
  parallel: row('stable', 'auto', 2.0, 'fanout-select', true, 'sum semantics, moderate cost'),
  sequential: row('stable', 'auto', 1.2, 'pipeline', true, 'chain refinement, low cost'),
  collaborative: row('promising', 'auto', 2.5, 'pipeline', true, 'peer review collective'),
  hybrid: row('stable', 'auto', 2.0, 'fanout-select', true, 'stage-based mix'),
  competitive: row('promising', 'auto', 3.0, 'fanout-synthesize', true, 'race + arbitration'),
  'expert-panel': row('promising', 'auto', 2.8, 'fanout-synthesize', true, 'parallel specialists + coordinator'),
  'cost-cascade': row('experimental', 'gated', 0.37, 'cascade', true, `cheapest-first escalation; ${EXPERIMENTAL_GATED}`, 'auto'),
  'quality-multipass': row('stable', 'auto', 2.5, 'critique-loop', true, 'multi-pass refinement'),
  adaptive: row('stable', 'auto', 1.5, 'meta-router', false, 'meta-router; each delegated strategy passes admission itself'),
  contextual: row('experimental', 'gated', 1.0, 'single-model', false, `one model per stage; ${EXPERIMENTAL_GATED}`, 'auto'),
  consensus: row('experimental', 'gated', 3.5, 'quorum', true, `independent voters + synthesizer; ${EXPERIMENTAL_GATED}`, 'auto'),
  reinforcement: row('experimental', 'gated', 1.8, 'single-model', false, `one model, learned choice; ${EXPERIMENTAL_GATED}`, 'auto'),
  debate: row('fragile', 'explicit', 4.0, 'debate', true, 'fragile tier (28.6% success, 0.350 quality in the pilot): explicit requests only', 'auto'),
  'critique-repair': row('promising', 'auto', 3.0, 'critique-loop', true, 'legitimate auto path via TaskProfile hint (SAC-01 note)'),
  'safety-quorum': row('stable', 'auto', 3.0, 'quorum', true, 'only stable-tier strategy among the former explicit-only set (92.9% win evidence)'),
  'blind-debate': row('promising', 'gated', 4.0, 'fanout-synthesize', true, 'promising tier; allowed with budget pre-flight'),
  'devil-advocate-consensus': row('experimental', 'gated', 4.0, 'fanout-synthesize', true, 'experimental tier, cost multiplier 4: allowed with budget pre-flight'),
  'diversity-ensemble': row('experimental', 'gated', 4.0, 'fanout-synthesize', true, 'experimental tier; allowed with budget pre-flight'),
  'stigmergic-refinement': row('experimental', 'gated', 4.0, 'pipeline', true, 'experimental tier; allowed with budget pre-flight'),
  'multi-hop-qa': row('promising', 'gated', 4.0, 'decompose', true, 'promising tier, minModels 2: allowed with budget pre-flight'),
  'sensitivity-consensus': row('experimental', 'gated', 4.0, 'quorum', true, 'experimental tier: allowed with budget pre-flight'),
  'tri-role-collective': row('experimental', 'gated', 3.5, 'critique-loop', true, 'lowest cost multiplier among the new collectives: allowed with budget pre-flight'),
  hierarchical: row('experimental', 'gated', 3.0, 'decompose', true, 'real manager to worker delegation (bounded DAG): budget pre-flight required'),
  'research-synthesize': row('promising', 'strong_gate', 5.0, 'fanout-synthesize', true, '5x cost, promising tier: auto only on complex tasks with quality_target >= 0.9 or an explicit max_cost'),
  'war-room': row('experimental', 'strong_gate', 5.0, 'decompose', true, '5x cost + duration multiplier 2.5, experimental: auto only on complex tasks with explicit quality/cost signal'),
  'massive-parallel': row('experimental', 'explicit', 7.08, 'fanout-synthesize', true, '5-9 models, structurally expensive'),
  'swarm-explore': row('fragile', 'explicit', 5.0, 'fanout-synthesize', true, 'N-way parallel exploration, high fan-out cost'),
  'double-diamond': row('fragile', 'explicit', 10.0, 'compose', true, 'worst cost multiplier in the portfolio (10x)'),
  'persona-exploration': row('fragile', 'explicit', 6.0, 'fanout-synthesize', true, '6x cost, 10-20 persona fan-out'),
  agentic: row('experimental', 'explicit', 5.0, 'agent', true, 'tool side-effects + duration multiplier 5.0: composition belongs to the strategy_invoke tool, not auto paths'),
  'clarification-first': row('promising', 'explicit', 2.0, 'utility', true, 'multi-turn by design (asks the user questions): incompatible with single-shot automatic flow'),
  compositor: row('experimental', 'explicit', 8.0, 'compose', true, 'pipeline/DAG of registered strategies (engine re-entry, unbounded stage fan-out): explicit requests / strategy_invoke'),
  'verified-code': row('experimental', 'explicit', 6.0, 'fanout-select', true, 'generate, sandbox execution, repair, select; runs code remotely and is not auto-selected'),
};

/** Names the tier view accepts besides the registry ids. */
export const GOVERNANCE_ALIASES: Readonly<Record<string, string>> = {
  quality_multipass: 'quality-multipass',
};

export type GovernanceMode = 'unified' | 'legacy';

/** `STRATEGY_GOVERNANCE_MODE=legacy` restores the automatic levels from before the fusion. */
export function governanceMode(env: NodeJS.ProcessEnv = process.env): GovernanceMode {
  return readMode('STRATEGY_GOVERNANCE_MODE', env) === 'legacy' ? 'legacy' : 'unified';
}

export function governanceRow(name: string): StrategyGovernanceRow | undefined {
  const key = Object.prototype.hasOwnProperty.call(GOVERNANCE_ALIASES, name) ? GOVERNANCE_ALIASES[name] : name;
  return Object.prototype.hasOwnProperty.call(STRATEGY_GOVERNANCE, key) ? STRATEGY_GOVERNANCE[key] : undefined;
}

/** The automatic level in force for a row under the current mode. */
export function effectiveAutoPolicy(
  entry: StrategyGovernanceRow,
  env: NodeJS.ProcessEnv = process.env
): StrategyAutoPolicyLevel {
  if (governanceMode(env) === 'legacy' && entry.legacyAutoPolicy) return entry.legacyAutoPolicy;
  return entry.autoPolicy;
}

/** Rows whose automatic level is more permissive than their tier allows. Empty by construction. */
export function governanceDivergences(
  table: Readonly<Record<string, StrategyGovernanceRow>> = STRATEGY_GOVERNANCE
): string[] {
  return Object.entries(table)
    .filter(
      ([, entry]) =>
        AUTO_LEVEL_STRICTNESS[entry.autoPolicy] < AUTO_LEVEL_STRICTNESS[TIER_AUTO_CEILING[entry.tier]]
    )
    .map(([name, entry]) => `${name}: tier ${entry.tier} allows at most ${TIER_AUTO_CEILING[entry.tier]}, declared ${entry.autoPolicy}`);
}

/** Whether automatic paths may consider a tier at all (the tier view's `includeInProduction`). */
export function tierReachesAutomaticPaths(tier: StrategyTier): boolean {
  return TIER_AUTO_CEILING[tier] !== 'explicit';
}
