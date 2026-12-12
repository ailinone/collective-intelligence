// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Layered evidence vocabulary (deer-flow transfer, CFM v3 item m).
 *
 * Grounds ci#861 (decision honesty): an agent's report can attest that
 * something EXECUTED or that answers AGREE, and neither attestation is
 * acceptance of the underlying claim. This module is the canonical
 * vocabulary so every evidence surface uses the same layers:
 *
 *   - ADVISORY layer — `supported` / `unsupported` / `unverified`
 *     (also `citationResolved` for receipt citations). Always declares
 *     its limit; a summary that carries advisory evidence MUST end with
 *     the limitation line.
 *   - GATE layer — `satisfied` / `verified` are RESERVED for objective
 *     acceptance checks (runtime hard gate, oracle-backed checker).
 *     An advisory surface must never emit them; a gate surface should
 *     state the method that earned the strong word.
 *
 * Anti-automation-bias rule (deer-flow): the model never gets to confuse
 * "the tool ran and the citation matches the ledger" with "the claim is
 * true", because the vocabulary itself never offers a strong-positive
 * word at the advisory layer.
 */

/** Strong-positive words reserved exclusively for the gate layer. */
export const GATE_RESERVED_TERMS = ['satisfied', 'verified', 'passed'] as const;
export type GateReservedTerm = (typeof GATE_RESERVED_TERMS)[number];

/** Advisory evidence status — encodes what the evidence shows, never acceptance. */
export type AdvisoryEvidenceStatus = 'supported' | 'unsupported' | 'unverified';

/** Kinds of advisory evidence the orchestration layer currently emits. */
export type EvidenceKind = 'execution' | 'agreement';

/**
 * Mandatory limitation line per evidence kind. Every advisory summary must
 * end with one — reviewers and models read the limit, not just the count.
 */
const EVIDENCE_LIMITATIONS: Record<EvidenceKind, string> = {
  execution: 'execution evidence only, does not validate claim correctness',
  agreement: 'agreement evidence only, does not validate correctness; acceptance needs an objective checker',
};

/** The canonical execution-evidence limitation (consumed by receipt-citation-verifier). */
export const EVIDENCE_LIMITATION: string = EVIDENCE_LIMITATIONS.execution;

export function limitOf(kind: EvidenceKind): string {
  return EVIDENCE_LIMITATIONS[kind];
}

/**
 * Append the mandatory limitation to an advisory summary. Idempotent: a
 * summary already carrying the limitation is returned unchanged.
 */
export function withEvidenceLimitation(summary: string, kind: EvidenceKind): string {
  const limit = EVIDENCE_LIMITATIONS[kind];
  return summary.includes(limit) ? summary : `${summary} — ${limit}`;
}

/**
 * For gate-layer surfaces: state the method that earned the strong word,
 * so "verified" is never unscoped. Pure formatting — the caller supplies
 * the objective method identifier.
 */
export function withGateMethod(summary: string, method: string): string {
  return method ? `${summary} (method: ${method})` : summary;
}
