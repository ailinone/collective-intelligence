// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wire provenance helpers (2026-11): the as-served roster and the honest
 * aggregation signal for collective runs whose synthesizer failed.
 *
 * Pure functions, no engine state, so both projections (the streaming final
 * chunk in orchestration-engine.ts and the buffered response in
 * chat-request-processor.ts) and the persistence paths share ONE definition.
 *
 * Why this module exists:
 * - `computeModelsServed` used to key its map by role, so a consensus with
 *   three voters (all role 'voter') or a debate with N debaters (all 'debater')
 *   reported ONE participant per role: the as-served roster, which the A07
 *   protocol relies on, under-reported every collective run.
 * - When a collective's synthesizer/adjudicator failed, the engine recovered a
 *   participant's answer (`recoverEmptyFinalResponse`) and stamped
 *   `metadata.empty_response_recovered`, but neither wire projection read it:
 *   the client saw `strategy_used: 'blind-debate'`, `degraded: false` and no
 *   `aggregation_method`. `degraded` is deliberately reserved for the
 *   `[DEGRADED]` placeholder (two readers key off it), so recovery gets its own
 *   explicit fields instead of overloading that flag.
 */

import type { ModelExecution, ModelRole } from '@/types';

export interface ModelServedEntry {
  role: ModelRole;
  modelId?: string;
  modelName?: string;
}

/**
 * As-served provenance (A10c item 6): the models that EFFECTIVELY served, one
 * entry per (role, model) pair, successful executions only. Later successes
 * supersede earlier ones for the SAME role+model (a retry that succeeded after
 * a substitution is the model that served), while distinct participants under
 * the same role are all kept. When nothing succeeded, the last attempt is
 * recorded so the field is still an honest "where it ended" marker.
 */
export function computeModelsServedFromExecutions(
  executions: ReadonlyArray<Pick<ModelExecution, 'role' | 'modelId' | 'modelName' | 'success'>>
): ModelServedEntry[] {
  const served = new Map<string, ModelServedEntry>();
  for (const execution of executions) {
    if (!execution.success) continue;
    const identity = execution.modelId || execution.modelName || '';
    const key = `${execution.role}\u0000${identity}`;
    // Delete-then-set keeps insertion order "last success wins" per pair.
    served.delete(key);
    served.set(key, {
      role: execution.role,
      modelId: execution.modelId,
      modelName: execution.modelName,
    });
  }
  if (served.size === 0 && executions.length > 0) {
    const last = executions[executions.length - 1];
    return [{ role: last.role, modelId: last.modelId, modelName: last.modelName }];
  }
  return [...served.values()];
}

/** Wire form of `models_served`: display names (falling back to ids), empties dropped. */
export function modelsServedNames(entries: unknown): string[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  const names = entries
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object') {
        const e = entry as { modelName?: unknown; modelId?: unknown };
        if (typeof e.modelName === 'string' && e.modelName.length > 0) return e.modelName;
        if (typeof e.modelId === 'string' && e.modelId.length > 0) return e.modelId;
      }
      return undefined;
    })
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  return names.length > 0 ? names : undefined;
}

/**
 * `aggregation_method` for the wire. An explicit value stamped by the strategy
 * (consensus: 'synthesis' | 'best_individual_fallback' | 'verified_individual'
 * | 'agreement_individual') always wins. When the engine recovered a
 * participant answer after the synthesizer failed, the honest value is
 * 'recovered_participant': the final text is ONE participant's output, not a
 * synthesis, and not necessarily the best one (first usable success).
 */
export function resolveAggregationMethod(
  metadata: Record<string, unknown> | undefined | null
): string | undefined {
  const explicit = metadata?.aggregationMethod;
  if (typeof explicit === 'string' && explicit.length > 0) return explicit;
  if (metadata?.empty_response_recovered === true) return 'recovered_participant';
  return undefined;
}

/**
 * Explicit recovery fields for the wire, present ONLY when the engine served a
 * recovered answer (so OpenAI-compatible clients that ignore `ailin_metadata`
 * see no change). Model identity is NOT included here: it already travels in
 * the branding-redacted `models_used` / `models_served` fields.
 */
export function projectAnswerRecovery(
  metadata: Record<string, unknown> | undefined | null
): { answer_recovered?: true; answer_recovery_source?: string } {
  if (metadata?.empty_response_recovered !== true) return {};
  const source = metadata.empty_response_recovery_source;
  return {
    answer_recovered: true,
    ...(typeof source === 'string' && source.length > 0
      ? { answer_recovery_source: source }
      : {}),
  };
}
