// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Arm-identity contamination detection.
 *
 * A single-model arm measures its configured model. When the orchestration
 * chain silently degrades — e.g. the primary model's provider fails auth and
 * a weaker fallback answers — the execution still persists with
 * success=true and a checker score, but it measured the WRONG arm
 * (observed 2026-10-29: the A07 calibration run 76c9fcbf counted
 * codestral-2508 answers as gpt-5.6-terra after vivgrid auth failures,
 * dragging the gate to a false FAIL-LOW).
 *
 * This is deliberately separate from policyValidation: that guard runs on
 * synthetic attempt records (providerId:'unknown', index-based roles) and
 * false-positives on healthy executions (see the note at its `if
 * (!integrity.valid)` block in experiment-runner.ts) — it must not be used
 * to exclude cells. The signal here reads the REAL modelsUsed chain.
 */

import { classifyModelIdentity, type ModelIdentity } from './native-baseline/model-identity';

/**
 * The model the PROVIDER says answered the primary role of a single-model
 * execution: the last successful primary subcall that carries a provider-reported
 * `provider_model`. Unlike the chain (`modelsUsed`), this is the vendor's own
 * statement, not the gateway's bookkeeping.
 */
export function servedModelFromSubcalls(
  subcalls: ReadonlyArray<{ role?: string; success?: boolean; provider_model?: string | null }> | null | undefined
): string | null {
  if (!subcalls) return null;
  for (let i = subcalls.length - 1; i >= 0; i -= 1) {
    const call = subcalls[i];
    if (call.success === false) continue;
    if (call.role !== undefined && call.role !== 'primary') continue;
    if (typeof call.provider_model === 'string' && call.provider_model.length > 0) {
      return call.provider_model;
    }
  }
  return null;
}

/**
 * True when a 2xx answer carries no provider usage (zero or missing tokens): it was
 * produced by the gateway itself (a short-circuit, a placeholder), not by a model.
 * A tool task that surfaces raw tool calls legitimately has no text; it still needs usage
 * unless the calls are all there is.
 */
export function reportsNoProviderUsage(
  usage: { total_tokens?: number } | null | undefined,
  hasToolCalls: boolean
): boolean {
  if (hasToolCalls) return false;
  const total = usage?.total_tokens;
  return !(typeof total === 'number' && total > 0);
}

/** Provider-reported identity of a single-model arm: true / false / null (nothing reported). */
export function armIdentityFromProvider(
  armModelId: string,
  reported: string | null | undefined
): { identity: ModelIdentity; confirmed: boolean | null } {
  const identity = classifyModelIdentity(armModelId, reported);
  if (identity === 'unreported') return { identity, confirmed: null };
  return { identity, confirmed: identity === 'exact' || identity === 'snapshot' };
}

/**
 * The model that produced the final answer for an execution chain.
 * modelsUsed is insertion-ordered; the last entry is whoever answered last.
 * Returns null for legacy rows / paths that never populated modelsUsed.
 */
export function answeredByModel(modelsUsed: string[] | null | undefined): string | null {
  if (!modelsUsed || modelsUsed.length === 0) return null;
  return modelsUsed[modelsUsed.length - 1];
}

/**
 * True when a single-model execution's final answer came from a model other
 * than the arm's configured model. Collective modes intentionally mix many
 * models and are never "contaminated" by chain composition.
 */
export function isArmIdentityContaminated(
  modelsUsed: string[] | null | undefined,
  armModelId: string
): boolean {
  const answered = answeredByModel(modelsUsed);
  if (answered == null) return false;
  return answered !== armModelId;
}

export interface ArmAccuracyCell {
  /** Checker/judge score; null = voided measurement (e.g. judge failure). */
  qualityScore: number | null;
  modelsUsed: string[] | null | undefined;
  armModelId: string;
}

export interface ArmAccuracyResult {
  /** Cells included after excluding contaminated and voided ones. */
  included: number;
  excludedContaminated: number;
  excludedVoid: number;
  passed: number;
  /** pass rate over included cells; null when no cell is includable. */
  rate: number | null;
}

/**
 * Pass rate over cells that actually measured the arm: excludes contaminated
 * cells (answered by another model) and voided measurements (qualityScore
 * null). A pass is qualityScore >= 0.5 (checker/judge convention where 1.0 =
 * full checklist met).
 */
export function computeArmPassRate(cells: ArmAccuracyCell[]): ArmAccuracyResult {
  let included = 0;
  let excludedContaminated = 0;
  let excludedVoid = 0;
  let passed = 0;

  for (const cell of cells) {
    if (isArmIdentityContaminated(cell.modelsUsed, cell.armModelId)) {
      excludedContaminated += 1;
      continue;
    }
    if (cell.qualityScore == null) {
      excludedVoid += 1;
      continue;
    }
    included += 1;
    if (cell.qualityScore >= 0.5) passed += 1;
  }

  return {
    included,
    excludedContaminated,
    excludedVoid,
    passed,
    rate: included > 0 ? passed / included : null,
  };
}
