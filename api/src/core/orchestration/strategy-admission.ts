// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Contextual strategy admission (Fase 1 — spec 2026-10-25).
 *
 * The admission choke point for the engine's automatic paths — the
 * engine's selection cascade, the adaptive delegator AND the OI-10
 * realtime escalation all call evaluateAdmission instead of the policy
 * table directly.
 *
 * With contextual admission ON (default), admission first evaluates the
 * STRATEGY_AUTO_POLICY table verbatim, then applies the effective-cost
 * pre-flight: when an internal COGS ceiling is configured, the effective
 * spend ceiling is min(budgetUsd, cogsCeilingUsd) and a pre-flight estimate
 * above it is rejected even when the user's max_cost is generous. When
 * cogsCeilingUsd is undefined (COGS budget flag OFF — production today),
 * the extra branch is unreachable and admission is behavior-identical to
 * evaluateAutoPolicy. With contextual admission OFF the delegation stays
 * verbatim (the kill-switch also disables the pre-flight) and rejections
 * produce no metrics — intentional parity.
 *
 * Every NOT-allowed decision increments `ci_admission_rejected_total` with
 * a bounded `reason_label` derived deterministically from the decision
 * reason (see admissionReasonLabel). Remaining pre-flights (latency
 * predicate) activate here in later tasks, each behind the same flag and
 * each covered by an extended equivalence test documenting the
 * intentional divergence.
 *
 * A4-07 — paths that BYPASS this choke point, all deliberate and all
 * counted (see `ci_admission_bypass_total{strategy,path}`, emitted via
 * recordAdmissionBypass at each execution boundary):
 *   1. `explicit_request` — an explicit `request.strategy` (user
 *      composition path; selectStrategyCore's explicit branch).
 *   2. `strategy_invoke` — a quorum-authorized nested delegation chosen
 *      by the invoking agent (orchestration-engine's nested execution).
 * A third former bypass — the OI-10 archive escalation in
 * realtime-feedback-loop, which used to call evaluateAutoPolicy directly —
 * was MIGRATED into this choke point (A4-07, CFM v4): it now gets the
 * COGS-ceiling pre-flight and ci_admission_rejected_total like every other
 * automatic path, and is no longer a bypass.
 * Bypass ≠ ungoverned: every remaining path still passes the per-family
 * runtime gate and, for 1 and 2, the strategy/budget pre-flights at their
 * own boundaries. The counter exists so explicit-only strategies' prod
 * traffic is auditable rather than invisible.
 */
import {
  evaluateAutoPolicy,
  type AutoPolicyDecision,
  type AutoPolicyGateInput,
  type StrategyAutoPolicyLevel,
} from './strategy-auto-policy';
import { admissionRejectedTotal } from '@/observability/ci-metrics';
import { readMode } from '@/config/env-registry';
import { evaluateEvidenceGate } from './strategy-evidence-gate';

export interface AdmissionGateInput extends AutoPolicyGateInput {
  /** Effective (provenance-aware) cost ceiling available to this request. */
  cogsCeilingUsd?: number;
  /** Request prefers speed (deprioritizes multi-stage strategies — soft signal). */
  preferSpeed?: boolean;
  /** Task class the evidence gate looks the paired gain up for (R2-11). */
  taskType?: string;
}

export interface AdmissionOptions {
  contextualAdmission: boolean; // CFM_CONTEXTUAL_ADMISSION !== 'false'
}

/**
 * Whether the selection cascade skips the learned Pareto frontier (OI-09):
 * when the request ablates it, or when `STRATEGY_PARETO_FRONTIER=off`.
 */
export function isParetoFrontierSkipped(
  ablated: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return ablated === true || readMode('STRATEGY_PARETO_FRONTIER', env) === 'off';
}

export function isContextualAdmissionEnabled(): boolean {
  return process.env.CFM_CONTEXTUAL_ADMISSION !== 'false';
}

/** Bounded rejection taxonomy for `ci_admission_rejected_total{reason_label}`. */
export type AdmissionReasonLabel =
  | 'policy'
  | 'budget'
  | 'cogs_ceiling'
  | 'strong_gate_signal'
  | 'legacy_kill_switch'
  | 'evidence'
  | 'explicit';

/**
 * Map an AutoPolicyDecision's reason (the closed set of strings
 * evaluateAutoPolicy produces, plus this module's own cogs-ceiling reason)
 * to the bounded label taxonomy. Ordered `includes` checks over the exact
 * known phrasings; unknown reasons fall back to 'policy'.
 */
export function admissionReasonLabel(
  reason: string,
  level: StrategyAutoPolicyLevel
): AdmissionReasonLabel {
  if (reason.startsWith('evidence gate:')) return 'evidence';
  if (reason.includes('cogs ceiling')) return 'cogs_ceiling';
  if (reason.includes('CFM_AUTO_STRATEGY_EXPANSION=false')) return 'legacy_kill_switch';
  if (reason.includes('exceeds budget')) return 'budget';
  if (reason.includes('strong_gate requires')) return 'strong_gate_signal';
  if (level === 'explicit') return 'explicit';
  return 'policy';
}

function withMetric(
  name: string,
  decision: AutoPolicyDecision
): AutoPolicyDecision {
  if (!decision.allowed) {
    admissionRejectedTotal.inc({
      strategy: name,
      reason_label: admissionReasonLabel(decision.reason, decision.level),
    });
  }
  return decision;
}

export function evaluateAdmission(
  name: string,
  gate: AdmissionGateInput,
  options?: AdmissionOptions
): AutoPolicyDecision {
  const decision = evaluatePolicyAdmission(name, gate, options);
  if (!decision.allowed) return decision;
  // R2-11: a collective the table admitted still needs evidence that it pays
  // for this task class (STRATEGY_EVIDENCE_GATE, off by default).
  const evidence = evaluateEvidenceGate(name, gate.taskType);
  if (evidence.allowed) return decision;
  return withMetric(name, { allowed: false, level: decision.level, reason: evidence.reason });
}

function evaluatePolicyAdmission(
  name: string,
  gate: AdmissionGateInput,
  options?: AdmissionOptions
): AutoPolicyDecision {
  const contextual = options?.contextualAdmission ?? isContextualAdmissionEnabled();
  if (!contextual) {
    return evaluateAutoPolicy(name, gate);
  }
  const base = evaluateAutoPolicy(name, gate);
  if (!base.allowed) return withMetric(name, base);

  // Effective-cost pre-flight: an internal COGS ceiling tightens the spend
  // ceiling to min(budgetUsd, cogsCeilingUsd). The guard is what preserves
  // parity when no COGS ceiling is configured: with cogsCeilingUsd
  // undefined and a budget present, the rejection never fires (anything
  // above budgetUsd was already rejected by evaluateAutoPolicy's own
  // budget pre-flight on the gated/strong_gate paths). 'auto' entries
  // always reach this guard — with both budget and ceiling absent the
  // ceiling is Infinity and the branch is skipped.
  const ceiling = Math.min(gate.budgetUsd ?? Infinity, gate.cogsCeilingUsd ?? Infinity);
  if (
    Number.isFinite(ceiling) &&
    gate.estimatedCostUsd !== undefined &&
    gate.estimatedCostUsd > ceiling &&
    (gate.budgetUsd === undefined || gate.cogsCeilingUsd !== undefined)
  ) {
    return withMetric(name, {
      allowed: false,
      level: base.level,
      reason: `estimated cost ${gate.estimatedCostUsd.toFixed(6)} exceeds effective ceiling ${ceiling.toFixed(6)} (cogs ceiling)`,
    });
  }
  return withMetric(name, base);
}
