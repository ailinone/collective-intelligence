// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Strategy auto-selection policy (SAC-01 / A05b §4(i)+§5, remediation I4).
 *
 * Replaces the nominal `EXPLICIT_ONLY_STRATEGIES` list that used to live in
 * orchestration-engine.ts with a per-strategy, data-driven policy table.
 * Every AUTOMATIC path (triage recommendation, configuration archive, Pareto
 * frontier, Thompson-sampling bandit pool, heuristic fallback, OI-10 archive
 * escalation, shadow challenger and the adaptive router's sibling
 * delegation) must consult this table; only an explicit `request.strategy`
 * (or the strategy_invoke tool — the deliberate composition path) may run a
 * strategy the table does not clear.
 *
 * Classification (A05b §5 — objective criteria: cost/duration multipliers,
 * minModels, C3 tier evidence, interaction mode, external effects):
 *   - auto        safety-quorum (the only "stable" tier among the former 16)
 *   - gated       cost multiplier <= 4 and no multi-turn/external-effect
 *                 contract — eligible for automatic paths WHEN the budget
 *                 pre-flight passes
 *   - strong_gate cost multiplier >= 5 with promising evidence — automatic
 *                 only with an explicit heavy-task signal (complex task AND
 *                 quality_target >= 0.9 or an explicit max_cost)
 *   - explicit    fragile evidence, extreme cost, multi-turn interaction or
 *                 tool side-effects — NEVER auto-invoked; reachable via
 *                 explicit request.strategy or strategy_invoke only
 *
 * Keys are strategy registry ids (policy keys, not model names). The table
 * intentionally enumerates exactly the 33 strategies the engine registers —
 * a name absent from the table is treated as explicit-only.
 *
 * Kill-switch: `CFM_AUTO_STRATEGY_EXPANSION=false` reverts every consumer to
 * the legacy SAC-01 behavior (the full 16-name explicit-only list below).
 */

import type { TaskType } from '@/types';
import { getStrategyTier } from './strategy-tiers';
import {
  STRATEGY_GOVERNANCE,
  effectiveAutoPolicy,
  type StrategyAutoPolicyLevel,
} from './strategy-governance';

export type { StrategyAutoPolicyLevel } from './strategy-governance';

export interface StrategyAutoPolicyEntry {
  /** Whether (and with which guard) the strategy may run on automatic paths. */
  autoPolicy: StrategyAutoPolicyLevel;
  /** Ceiling over the strategy metadata's estimatedCostMultiplier (audit reference). */
  maxCostMultiplier: number;
  /** Objective justification (A05b §5) — surfaced in policy-denial logs. */
  note: string;
}

/** The 16-name list the pre-I4 engine blocked (SAC-01, audit 2026-08-20),
 * extended by the SOTA wave-2 strategies (2026-10-22): the kill-switch is the
 * panic button, so brand-new strategies stay blocked when expansion is off
 * even though `hierarchical` is normally gated (compositor is explicit-only
 * in every mode). */
export const LEGACY_EXPLICIT_ONLY_STRATEGIES: ReadonlySet<string> = new Set([
  'massive-parallel',
  'war-room',
  'blind-debate',
  'devil-advocate-consensus',
  'safety-quorum',
  'diversity-ensemble',
  'stigmergic-refinement',
  'swarm-explore',
  'clarification-first',
  'research-synthesize',
  'double-diamond',
  'multi-hop-qa',
  'persona-exploration',
  'agentic',
  'sensitivity-consensus',
  'tri-role-collective',
  'hierarchical',
  'compositor',
  'verified-code',
]);

/**
 * Per-strategy auto-selection policy: the automatic-level view of the one
 * governance table (strategy-governance.ts, R2-11), which also carries the
 * tier. All 34 engine-registered strategies.
 */
export const STRATEGY_AUTO_POLICY: Readonly<Record<string, StrategyAutoPolicyEntry>> =
  Object.fromEntries(
    Object.entries(STRATEGY_GOVERNANCE).map(([name, entry]) => [
      name,
      { autoPolicy: entry.autoPolicy, maxCostMultiplier: entry.maxCostMultiplier, note: entry.note },
    ])
  );

/** The entry in force under the governance mode (`STRATEGY_GOVERNANCE_MODE=legacy` is the rollback). */
function policyEntry(name: string): StrategyAutoPolicyEntry | undefined {
  if (!Object.prototype.hasOwnProperty.call(STRATEGY_GOVERNANCE, name)) return undefined;
  const governed = STRATEGY_GOVERNANCE[name];
  const entry = STRATEGY_AUTO_POLICY[name];
  if (!governed || !entry) return undefined;
  const level = effectiveAutoPolicy(governed);
  return level === entry.autoPolicy ? entry : { ...entry, autoPolicy: level };
}

/** `CFM_AUTO_STRATEGY_EXPANSION=false` reverts to the legacy 16-name block. */
export function isAutoPolicyExpansionEnabled(): boolean {
  return process.env.CFM_AUTO_STRATEGY_EXPANSION !== 'false';
}

/**
 * OP026-F03: strategies the tier registry classifies as 'fragile' (its own
 * evidence: under 30% success) are never chosen by an automatic path; they
 * stay available when the caller names them explicitly.
 * `STRATEGY_AUTO_EXCLUDE_FRAGILE=false` restores the previous behavior.
 */
export function isFragileExcludedFromAuto(name: string): boolean {
  if (process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE === 'false') return false;
  return getStrategyTier(name) === 'fragile';
}

export function getStrategyAutoPolicy(name: string): StrategyAutoPolicyEntry | undefined {
  return policyEntry(name);
}

/**
 * Name-level eligibility (no request context): true when SOME automatic path
 * may consider the strategy under the current expansion mode. Budget/quality
 * gates are evaluated separately by `evaluateAutoPolicy` at the call sites
 * that have the request context. Unknown names are never auto-selectable.
 */
export function isAutoSelectableStrategy(name: string): boolean {
  const entry = policyEntry(name);
  if (!entry) return false;
  if (entry.autoPolicy === 'explicit') return false;
  if (!isAutoPolicyExpansionEnabled() && LEGACY_EXPLICIT_ONLY_STRATEGIES.has(name)) {
    return false;
  }
  if (isFragileExcludedFromAuto(name)) return false;
  return true;
}

/** Minimum user quality target for strong_gate auto-selection. */
export const STRONG_GATE_MIN_QUALITY_TARGET = 0.9;

/** Triage ('low'|'medium'|'high') and engine ('simple'|'moderate'|'complex')
 * vocabularies normalized to the engine's. */
export function normalizeComplexityForPolicy(complexity?: string): 'simple' | 'moderate' | 'complex' {
  switch (complexity) {
    case 'high':
    case 'complex':
      return 'complex';
    case 'medium':
    case 'moderate':
      return 'moderate';
    default:
      return 'simple';
  }
}

export interface AutoPolicyGateInput {
  /** Request spend ceiling (context.budget / request max_cost). Undefined = unconstrained. */
  budgetUsd?: number;
  /** Pre-flight cost estimate for THIS strategy on the current pool. Only meaningful alongside budgetUsd. */
  estimatedCostUsd?: number;
  /** Task complexity (either vocabulary — normalized internally). */
  complexity?: string;
  /** User/triage quality target (0-1). */
  qualityTarget?: number;
}

export interface AutoPolicyDecision {
  allowed: boolean;
  level: StrategyAutoPolicyLevel;
  reason: string;
}

/**
 * Full policy evaluation for an automatic path. Pure; never throws.
 *
 * Gate semantics:
 *   - auto: allowed (historical behavior of the 15)
 *   - gated: allowed unless the pre-flight estimate exceeds the request budget
 *   - strong_gate: gated conditions PLUS an explicit heavy-task signal —
 *     complexity 'complex' AND (quality_target >= 0.9 OR an explicit budget)
 *   - explicit / unknown: never allowed
 */
export function evaluateAutoPolicy(
  name: string,
  gate: AutoPolicyGateInput = {}
): AutoPolicyDecision {
  const entry = policyEntry(name);
  if (!entry) {
    return {
      allowed: false,
      level: 'explicit',
      reason: `strategy "${name}" is not in STRATEGY_AUTO_POLICY (unregistered names are explicit-only)`,
    };
  }
  if (entry.autoPolicy === 'explicit') {
    return { allowed: false, level: 'explicit', reason: entry.note };
  }
  if (!isAutoPolicyExpansionEnabled() && LEGACY_EXPLICIT_ONLY_STRATEGIES.has(name)) {
    return {
      allowed: false,
      level: 'explicit',
      reason: `CFM_AUTO_STRATEGY_EXPANSION=false (kill-switch): legacy explicit-only behavior`,
    };
  }
  if (isFragileExcludedFromAuto(name)) {
    return {
      allowed: false,
      level: 'explicit',
      reason: `strategy "${name}" is tier fragile: automatic paths do not select it (STRATEGY_AUTO_EXCLUDE_FRAGILE)`,
    };
  }
  if (entry.autoPolicy === 'auto') {
    return { allowed: true, level: 'auto', reason: 'auto-eligible' };
  }

  // Shared budget pre-flight for gated and strong_gate.
  if (
    gate.budgetUsd !== undefined &&
    gate.estimatedCostUsd !== undefined &&
    gate.estimatedCostUsd > gate.budgetUsd
  ) {
    return {
      allowed: false,
      level: entry.autoPolicy,
      reason: `estimated cost ${gate.estimatedCostUsd.toFixed(6)} exceeds budget ${gate.budgetUsd.toFixed(6)}`,
    };
  }

  if (entry.autoPolicy === 'gated') {
    return { allowed: true, level: 'gated', reason: 'gated: budget pre-flight passed' };
  }

  // strong_gate: additionally require an explicit heavy-task signal.
  if (normalizeComplexityForPolicy(gate.complexity) !== 'complex') {
    return {
      allowed: false,
      level: 'strong_gate',
      reason: 'strong_gate requires a complex/heavy task signal',
    };
  }
  const hasExplicitSignal =
    (gate.qualityTarget !== undefined && gate.qualityTarget >= STRONG_GATE_MIN_QUALITY_TARGET) ||
    gate.budgetUsd !== undefined;
  if (!hasExplicitSignal) {
    return {
      allowed: false,
      level: 'strong_gate',
      reason: `strong_gate requires quality_target >= ${STRONG_GATE_MIN_QUALITY_TARGET} or an explicit max_cost`,
    };
  }
  return { allowed: true, level: 'strong_gate', reason: 'strong_gate signals satisfied' };
}

// ── Triage routing data (A05b §4(i).3 — G5 fix) ─────────────────────────────

/**
 * Intent → strategy routing, derived from the frozen-benchmark heuristics that
 * used to live in triage-service's mapIntentToStrategy switch. Kept here so
 * the map and the auto policy can never drift apart again: every candidate is
 * a STRATEGY_AUTO_POLICY key (= a registered strategy), and triage validates
 * each recommendation against `isAutoSelectableStrategy` before emitting it.
 *
 * Behavior preservation notes vs the legacy switch:
 *   - all 15 historical auto recommendations are unchanged;
 *   - 'architecture' previously routed to swarm-explore, which is
 *     explicit-only under the policy — rerouted to debate (proven collective);
 *   - 'factual-qa' high keeps research-synthesize (strong_gate — the engine
 *     side gate applies the quality/cost signal check).
 */
export interface IntentStrategyRoute {
  high?: string;
  medium?: string;
  low?: string;
  default: string;
}

export const INTENT_STRATEGY_ROUTES: Readonly<Partial<Record<TaskType, IntentStrategyRoute>>> = {
  'code-generation': { high: 'debate', medium: 'debate', default: 'single' },
  debugging: { default: 'debate' },
  refactoring: { high: 'debate', default: 'quality-multipass' },
  testing: { default: 'debate' },
  'code-review': { high: 'devil-advocate-consensus', default: 'debate' },
  analysis: { high: 'debate', medium: 'blind-debate', default: 'single' },
  documentation: { high: 'stigmergic-refinement', default: 'single' },
  creative: { default: 'diversity-ensemble' },
  'factual-qa': { high: 'research-synthesize', default: 'blind-debate' },
  reasoning: { default: 'blind-debate' },
  adversarial: { default: 'safety-quorum' },
  'document-understanding': { high: 'debate', default: 'single' },
  qa: { default: 'consensus' },
  general: { default: 'single' },
  'decision-making': { default: 'devil-advocate-consensus' },
  architecture: { default: 'debate' },
  // R2-12: the new classes start on the single path. No experiment has shown a collective gain
  // for any of them; moving one off `single` is a decision of the evidence gate (R2-11), with
  // the class's own measurement, not a default. Media classes are dispatched by the media gate.
  cybersecurity: { default: 'single' },
  'agentic-tool-use': { default: 'single' },
  translation: { default: 'single' },
  math: { default: 'single' },
  'realtime-voice': { default: 'single' },
  'media-image': { default: 'single' },
  'media-audio': { default: 'single' },
  'media-video': { default: 'single' },
};

/** Resolve the route candidate for an intent/complexity pair (may be explicit-blocked upstream). */
export function routeIntentToStrategy(
  intent: string,
  complexity?: 'low' | 'medium' | 'high'
): string | undefined {
  const route = INTENT_STRATEGY_ROUTES[intent as TaskType];
  if (!route) return undefined;
  if (complexity === 'high' && route.high) return route.high;
  if (complexity === 'medium' && route.medium) return route.medium;
  if (complexity === 'low' && route.low) return route.low;
  return route.default;
}

// ── Triage prompt catalog (G6 fix) ──────────────────────────────────────────

/**
 * One line per REGISTERED strategy for the triage LLM prompt — derived from
 * the policy table so the advertised set can never include a name that fails
 * at dispatch. `hierarchical` and `compositor` are registered since SOTA
 * wave 2 (2026-10-22): both are advertised (explicit names appear here the
 * same way `massive-parallel`/`agentic` always have — recommendations are
 * validated against `isAutoSelectableStrategy` before being emitted, so an
 * explicit-level name can be named by the LLM but never auto-recommended).
 * Order is stable and mirrors the legacy hand-written list; blurbs carry the
 * same guidance text the LLM saw before.
 */
export const TRIAGE_STRATEGY_CATALOG: ReadonlyArray<{ name: string; blurb: string }> = [
  { name: 'single', blurb: 'One model, direct execution. Best for: simple tasks, low latency' },
  { name: 'parallel', blurb: 'Multiple models simultaneously, best response wins. Best for: quick comparisons' },
  { name: 'sequential', blurb: 'Models in series, each refining the previous output' },
  { name: 'collaborative', blurb: 'Models work together, reviewing and improving each other' },
  { name: 'hybrid', blurb: 'Combines strategies based on stage requirements' },
  { name: 'competitive', blurb: 'Models race, fastest quality response wins' },
  { name: 'expert-panel', blurb: 'Domain experts analyze in parallel, coordinator synthesizes. Best for: multi-domain analysis' },
  { name: 'massive-parallel', blurb: '5-9 models for maximum coverage' },
  { name: 'cost-cascade', blurb: 'Start cheap, escalate to expensive only if needed. Best for: budget-sensitive tasks' },
  { name: 'quality-multipass', blurb: 'Multiple passes refining quality' },
  { name: 'adaptive', blurb: 'Strategy adjusts based on intermediate results and learning' },
  { name: 'contextual', blurb: 'Strategy chosen per-stage based on context' },
  { name: 'consensus', blurb: 'Models vote, majority wins. Best for: factual-QA, verification (independent-voter convergence)' },
  { name: 'reinforcement', blurb: 'Learn from outcomes to improve selection' },
  { name: 'debate', blurb: 'Models argue positions in structured rounds, moderator synthesizes. Best for: complex analysis, debugging, creative tasks' },
  { name: 'war-room', blurb: 'Commander decomposes → specialists → critic → synthesizer. Best for: complex multi-part tasks' },
  { name: 'blind-debate', blurb: 'All models respond independently in parallel (blind), then adjudicator synthesizes best answer. Preserves independence (anti-cascade). Best for: reasoning, factual-QA, adversarial tasks' },
  { name: 'devil-advocate-consensus', blurb: 'N-1 models propose independently, 1 model is forced to find flaws, synthesizer incorporates valid criticisms. Prevents groupthink. Best for: strategic analysis, risk assessment, code review' },
  { name: 'safety-quorum', blurb: 'N models independently assess safety via majority vote. Best for: adversarial inputs, guardrails, content moderation' },
  { name: 'diversity-ensemble', blurb: 'Selects models maximizing cross-provider architectural diversity. Best for: creative tasks, general analysis' },
  { name: 'stigmergic-refinement', blurb: 'Sequential: draft → refine → critique → synthesize. Each model builds on prior work without destroying it. Best for: documentation, technical writing, scientific synthesis' },
  { name: 'swarm-explore', blurb: 'N models explore N different angles/perspectives in parallel, aggregator synthesizes composite answer. Best for: open-ended analysis, brainstorming, scenario planning' },
  { name: 'clarification-first', blurb: 'Assesses prompt ambiguity, generates clarification questions if unclear, then delegates. Best for: vague/ambiguous requests, discovery, requirements gathering' },
  { name: 'research-synthesize', blurb: 'Parallel research from multiple models with evidence ranking by confidence. Best for: factual analysis, comparisons, deep research, due diligence' },
  { name: 'critique-repair', blurb: 'Adaptive loop: generate → critique → repair until quality target met. Plateau detection stops when no more improvement. Best for: high-quality code, documentation, analysis where quality_target >= 0.9' },
  { name: 'double-diamond', blurb: 'Four-phase macro: Discover→Define→Develop→Deliver. Best for: ill-defined problems, product design, strategic planning, complex analysis requiring structured exploration' },
  { name: 'multi-hop-qa', blurb: 'Decomposes complex questions into sub-questions with dependency DAG, executes in topological order with context accumulation. Best for: multi-step reasoning, complex factual analysis, questions requiring intermediate calculations' },
  { name: 'persona-exploration', blurb: '10-20 diverse personas (CTO, security auditor, economist, UX designer...) each analyze from their perspective, aggregator synthesizes. Best for: creative, product decisions, stakeholder analysis, brainstorming' },
  { name: 'agentic', blurb: 'Autonomous workflow: plans multi-step execution (tool calls + LLM), executes in dependency order. Best for: complex tasks requiring action (refactoring, code generation + testing, multi-file changes)' },
  { name: 'sensitivity-consensus', blurb: 'Iterative coordination: models declare decisions + sensitivities, system aggregates into a collective state, models revise until convergence. Best for: tasks needing agreed parameters or tradeoffs' },
  { name: 'tri-role-collective', blurb: 'Cyclical Planner → Solver → Auditor with a revise loop until acceptance; three-role separation prevents self-review bias. Best for: verified, self-audited answers' },
  { name: 'hierarchical', blurb: 'Manager decomposes the task into a sub-task dependency DAG, workers execute in parallel topological waves, manager synthesizes. Best for: large multi-part deliverables with independent subtasks' },
  { name: 'compositor', blurb: 'Pipeline/DAG composition of multiple registered strategies with output-passing between stages. Best for: explicit multi-stage workflows' },
  { name: 'verified-code', blurb: 'N diverse code candidates executed against tests in an isolated sandbox, repaired from real failures, the passing one selected (abstains when none passes). Best for: function-level code generation and bug fixing with checkable behaviour' },
];
