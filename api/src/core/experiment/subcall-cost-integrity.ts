// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cost integrity of an experiment row's subcalls (R1-06).
 *
 * A collective arm's cost is the sum of its subcalls. The July runs had 487 of 887 subcalls at
 * $0 and 0 ms: a successful provider call that cost nothing and took no time is not a measurement,
 * it is a hole in the accounting, and an arm built on it cannot be compared on cost with anything.
 * A row with such a subcall is recorded as `failureMode = 'cost-unattributed'` and `success = false`,
 * so cost and quality aggregates (which filter on `success`) exclude it; the findings stay in the
 * row's metadata for inspection.
 *
 * Exemptions, and nothing else: a subcall whose cost was normalized as `genuinely_free`
 * (self-hosted, or priced $0 with evidence) may cost $0; a cost-only record (the judge and a quorum
 * tool, which the strategy books as a synthetic execution with the cost of calls it did not time
 * one by one) carries no tokens or duration of its own but must still carry a cost.
 *
 * `EXPERIMENT_SUBCALL_COST_INTEGRITY=off` records the findings without gating the row.
 */

import type { FailureMode } from './experiment-types';

export interface SubcallCostRecord {
  readonly model_id: string;
  readonly role: string;
  readonly cost_usd: number | null | undefined;
  readonly latency_ms: number | null | undefined;
  readonly success: boolean;
  readonly tokens?: Record<string, number> | null;
  readonly cost_source?: string | null;
}

type SubcallCostDefect = 'zero_cost' | 'zero_latency' | 'missing_tokens';

interface SubcallCostFinding {
  readonly index: number;
  readonly modelId: string;
  readonly role: string;
  readonly defects: readonly SubcallCostDefect[];
}

/** Roles booked as a cost without a provider call of their own. */
const COST_ONLY_ROLES: ReadonlySet<string> = new Set(['judge', 'quorum_tool']);

function isSubcallCostIntegrityEnforced(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.EXPERIMENT_SUBCALL_COST_INTEGRITY ?? 'enforce').trim().toLowerCase() !== 'off';
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function tokenTotal(tokens: Record<string, number> | null | undefined): number {
  if (!tokens) return 0;
  if (positive(tokens.total_tokens)) return tokens.total_tokens;
  return Object.values(tokens).reduce((sum, value) => sum + (positive(value) ? value : 0), 0);
}

/**
 * Successful subcalls that carry no cost, no duration or no tokens. Failed subcalls are not
 * checked (a call that failed before the provider answered legitimately has no tokens).
 */
export function findSubcallCostDefects(subcalls: readonly SubcallCostRecord[]): SubcallCostFinding[] {
  const findings: SubcallCostFinding[] = [];
  subcalls.forEach((subcall, index) => {
    if (!subcall.success) return;
    const defects: SubcallCostDefect[] = [];
    if (!positive(subcall.cost_usd) && subcall.cost_source !== 'genuinely_free') defects.push('zero_cost');
    if (!COST_ONLY_ROLES.has(subcall.role)) {
      if (!positive(subcall.latency_ms)) defects.push('zero_latency');
      if (tokenTotal(subcall.tokens) <= 0) defects.push('missing_tokens');
    }
    if (defects.length > 0) findings.push({ index, modelId: subcall.model_id, role: subcall.role, defects });
  });
  return findings;
}

/** The verdict for a row: gated when enforcement is on and a successful subcall is a hole. */
export function subcallCostVerdict(subcalls: readonly SubcallCostRecord[] | undefined): {
  readonly findings: SubcallCostFinding[];
  readonly gate: boolean;
} {
  const findings = findSubcallCostDefects(subcalls ?? []);
  return { findings, gate: findings.length > 0 && isSubcallCostIntegrityEnforced() };
}

/** The findings as row metadata: nothing when there are none, at most 20 otherwise. */
export function subcallCostMetadata(findings: readonly SubcallCostFinding[]): Record<string, unknown> {
  return findings.length > 0 ? { subcallCostDefects: findings.slice(0, 20) } : {};
}

/**
 * A row whose subcall cost is a hole is not a clean success: it is
 * excluded from cost and quality aggregates the same way a policy-invalid row is. A row that
 * already failed keeps its own failure mode.
 */
export function applySubcallCostGate(
  outcome: { success: boolean; failureMode: FailureMode | null },
  costHole: boolean
): { success: boolean; failureMode: FailureMode | null } {
  if (costHole && outcome.success) return { success: false, failureMode: 'cost-unattributed' };
  return outcome;
}
