// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Learning admission: how much one observation may move shared learned state
 * (R1-26, findings CI7-F02 and SO082-F02).
 *
 * The strategy bandit's posterior is shared by every organization. Without a
 * limit, one tenant could pin a strategy and a task type, send trivial or
 * impossible prompts and drag the posterior for everyone (five observations
 * were enough for the bandit to take over). Each observation now passes three
 * controls before it is counted:
 *
 *  1. a contribution cap: at most `maxUpdatesPerOrgPerNiche` updates per
 *     organization and niche in a fixed window; the rest are dropped;
 *  2. a trust weight: organizations default to `defaultOrgWeight`, requests
 *     with no organization to `anonymousWeight`, and the calibration may list
 *     per-organization weights (0 excludes an organization entirely);
 *  3. outlier damping: once an organization has `minOrgSamples` updates in a
 *     niche with at least `minGlobalSamples` observations, an organization
 *     whose mean success differs from the niche's by more than
 *     `maxDeviation` contributes with `outlierWeight`.
 *
 * The same rules run in memory (single process) and inside one Redis script
 * (shared, atomic across replicas): see strategy-bandit-store.ts.
 */

import { getSelectionCalibration } from '@/config/selection-calibration';

export const ANONYMOUS_ORG = '__anonymous__';

export interface AdmissionParams {
  cap: number;
  windowMs: number;
  weight: number;
  minOrgSamples: number;
  minGlobalSamples: number;
  maxDeviation: number;
  outlierWeight: number;
}

export type AdmissionOutcome = 'admitted' | 'capped' | 'zero_weight' | 'outlier';

export interface AdmissionResult {
  outcome: AdmissionOutcome;
  /** Pseudo-counts actually added to the niche. */
  alphaDelta: number;
  betaDelta: number;
}

/** Trust weights by organization: `LEARNING_ORG_WEIGHTS` = `org1=0.5,org2=0`. */
function parseOrgWeights(raw: string | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of (raw ?? '').split(',')) {
    const [org, w] = part.split('=').map((s) => s.trim());
    const weight = Number(w);
    if (org && Number.isFinite(weight) && weight >= 0 && weight <= 1) out.set(org, weight);
  }
  return out;
}

export function orgKeyOf(organizationId: string | undefined | null): string {
  return organizationId && organizationId.length > 0 ? organizationId : ANONYMOUS_ORG;
}

export function admissionParamsFor(organizationId: string | undefined | null): AdmissionParams {
  const cal = getSelectionCalibration().learningAdmission;
  const org = orgKeyOf(organizationId);
  const explicit = parseOrgWeights(process.env.LEARNING_ORG_WEIGHTS).get(org);
  const weight =
    explicit !== undefined
      ? explicit
      : org === ANONYMOUS_ORG
        ? cal.anonymousWeight
        : cal.defaultOrgWeight;
  return {
    cap: cal.maxUpdatesPerOrgPerNiche,
    windowMs: cal.windowMs,
    weight,
    minOrgSamples: cal.outlier.minOrgSamples,
    minGlobalSamples: cal.outlier.minGlobalSamples,
    maxDeviation: cal.outlier.maxDeviation,
    outlierWeight: cal.outlier.outlierWeight,
  };
}

/**
 * Pure admission arithmetic shared by the in-memory store and mirrored by the
 * Redis script. `windowCount` already includes this update; `orgN`/`orgSum`
 * already include this update's success fraction.
 */
export function decideAdmission(input: {
  successFraction: number;
  params: AdmissionParams;
  windowCount: number;
  orgN: number;
  orgSum: number;
  nicheAlpha: number;
  nicheBeta: number;
}): AdmissionResult {
  const { successFraction: s, params, windowCount, orgN, orgSum, nicheAlpha, nicheBeta } = input;
  if (windowCount > params.cap) return { outcome: 'capped', alphaDelta: 0, betaDelta: 0 };
  let weight = params.weight;
  let outcome: AdmissionOutcome = 'admitted';
  const total = nicheAlpha + nicheBeta;
  if (orgN >= params.minOrgSamples && total >= params.minGlobalSamples) {
    const orgMean = orgSum / orgN;
    const nicheMean = nicheAlpha / total;
    if (Math.abs(orgMean - nicheMean) > params.maxDeviation) {
      weight *= params.outlierWeight;
      outcome = 'outlier';
    }
  }
  if (!(weight > 0)) return { outcome: 'zero_weight', alphaDelta: 0, betaDelta: 0 };
  return { outcome, alphaDelta: s * weight, betaDelta: (1 - s) * weight };
}
