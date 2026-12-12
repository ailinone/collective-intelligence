// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wave-3 family persistence helper (CI-CHAT-0018).
 *
 * Bridges the strategies' local `ModelExecution[]` to the normalized
 * `FamilySignalInput` the collective-run repository expects, and owns the
 * `persistAuditTrail` gate + fire-and-forget contract so each strategy's
 * wiring stays a single call.
 */

import type { ModelExecution, OrchestrationContext } from '@/types';
import {
  persistFamilyRun,
  type FamilySignalInput,
  type PersistFamilyRunInput,
} from '@/core/coordination/collective-run-repository';
import { getCollectiveConfigForOrg } from '@/core/coordination/collective-feature-flags';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'family-persist' });

export interface ExecutionSignalOptions {
  round: number;
  role: string;
  decisionType: string;
  /** Override the execution's model name (e.g. persona label as agent identity). */
  agentName?: string;
  /** 0-based position within the round's fan-out. */
  participantIndex?: number;
  /** Override the extracted response content (e.g. winning proposal text). */
  text?: string;
  decisionConfidence?: number;
  decisionRationale?: string;
  parents?: FamilySignalInput['parents'];
}

export function executionToFamilySignal(
  exec: ModelExecution,
  opts: ExecutionSignalOptions
): FamilySignalInput {
  const rawContent = exec.response?.choices?.[0]?.message?.content;
  return {
    round: opts.round,
    agentName: opts.agentName ?? exec.modelName ?? exec.modelId,
    modelId: exec.modelId,
    providerId: exec.provider ?? 'unknown',
    role: opts.role,
    decisionType: opts.decisionType,
    text: opts.text ?? (typeof rawContent === 'string' ? rawContent : ''),
    participantIndex: opts.participantIndex,
    durationMs: exec.durationMs,
    costUsd: exec.cost,
    inputTokens: exec.response?.usage?.prompt_tokens ?? undefined,
    outputTokens: exec.response?.usage?.completion_tokens ?? undefined,
    decisionConfidence: opts.decisionConfidence,
    decisionRationale: opts.decisionRationale,
    parents: opts.parents,
  };
}

export function familyRunTotals(executions: ReadonlyArray<ModelExecution>): {
  totalCostUsd: number;
  totalTokens: number;
  participatingModels: Array<{ modelId: string; modelName: string; providerId: string }>;
} {
  const seen = new Map<string, { modelId: string; modelName: string; providerId: string }>();
  let totalCostUsd = 0;
  let totalTokens = 0;
  for (const e of executions) {
    totalCostUsd += e.cost ?? 0;
    totalTokens +=
      (e.response?.usage?.prompt_tokens ?? 0) + (e.response?.usage?.completion_tokens ?? 0);
    if (!seen.has(e.modelId)) {
      seen.set(e.modelId, {
        modelId: e.modelId,
        modelName: e.modelName,
        providerId: e.provider ?? 'unknown',
      });
    }
  }
  return { totalCostUsd, totalTokens, participatingModels: [...seen.values()] };
}

/**
 * Gate on the org's `persistAuditTrail` flag and fire-and-forget the
 * persist. Never throws: flag-read failures and persist failures are
 * logged and swallowed — persistence MUST NOT affect the response path.
 */
export async function persistFamilyRunIfEnabled(
  context: OrchestrationContext,
  input: Omit<PersistFamilyRunInput, 'organizationId' | 'requestId'>
): Promise<void> {
  try {
    const config = await getCollectiveConfigForOrg(context.organizationId);
    if (!config.persistAuditTrail) return;
    void persistFamilyRun({
      organizationId: context.organizationId,
      requestId: context.requestId,
      ...input,
    }).catch(() => {
      /* audit persistence is non-critical and off the hot path */
    });
  } catch (err) {
    log.warn(
      {
        strategy: input.strategy,
        requestId: context.requestId,
        error: err instanceof Error ? err.message : String(err),
      },
      'Family persistence skipped — continuing'
    );
  }
}
