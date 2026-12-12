// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DI-TR-01 (CFM v3): replay determinism for model invocations.
 *
 * Replaying (or A/B-ing) an orchestration run requires the sampling of each
 * model call to be reproducible. This module derives a stable seed from the
 * call's logical identity — runId|strategyId|role|attempt — so the same
 * logical call site in the same run always produces the same seed, across
 * process restarts.
 *
 * Hash choice: FNV-1a (32-bit). Dependency-free, pure 32-bit integer
 * arithmetic (Math.imul — no BigInt, no floats), deterministic across
 * JS runtimes and Node versions, with good avalanche behavior for the short
 * pipe-delimited ASCII keys used here. 32 bits also fits every
 * OpenAI-compatible `seed` field (spec allows up to 2^64, but 32-bit
 * unsigned is the intersection every hub provider accepts).
 *
 * Gated by CFM_REPLAY_DETERMINISM (default false) — see config/index.ts.
 */

import { config } from '@/config';
import type { ChatRequest, ModelRole } from '@/types';

/** Logical identity of one model invocation. Same parts → same seed, always. */
export interface ReplaySeedParts {
  /** Run identity (engine's per-execute requestId). */
  runId: string;
  /** Strategy name (`BaseStrategy.getMetadata().name`). */
  strategyId: string;
  /** Role the model plays in the strategy ('primary', 'voter', ...). */
  role: ModelRole | string;
  /** Retry/fallback ordinal within the (runId, strategyId, role) slot. 0 = first try. */
  attempt: number;
}

/**
 * Derive the replay seed for one model invocation. Pure: same input → same
 * 32-bit unsigned integer, in every process, on every restart.
 */
export function deriveReplaySeed(parts: ReplaySeedParts): number {
  const key = `${parts.runId}|${parts.strategyId}|${parts.role}|${parts.attempt}`;
  // FNV-1a 32-bit: offset basis 2166136261 (0x811c9dc5), prime 16777619 (0x01000193).
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Whether CFM_REPLAY_DETERMINISM is enabled (config is frozen at import). */
export function isReplayDeterminismEnabled(): boolean {
  return config.orchestration.replayDeterminism === true;
}

/**
 * Stamp the derived seed onto a request when replay determinism is enabled.
 * Returns the request UNCHANGED when disabled (or when the caller already
 * pinned a seed — never overwrite an explicit one). `enabled` is injectable
 * for tests because the config object is frozen at module-import time.
 */
export function applyReplayDeterminismSeed(
  request: ChatRequest,
  parts: ReplaySeedParts,
  enabled: boolean = isReplayDeterminismEnabled()
): ChatRequest {
  if (!enabled || request.seed !== undefined) return request;
  return { ...request, seed: deriveReplaySeed(parts) };
}

/**
 * Resolve the run-identity component for the executeModel chokepoint.
 * The engine's requestId reaches strategies as a runtime augmentation on the
 * request (see the identical cast in executeModel's feedback collector);
 * session affinity's conversationId is the next-best stable identity. The
 * final 'adhoc-run' fallback collapses seeds for anonymous direct calls —
 * acceptable under an explicitly opt-in experimental flag, and noted here so
 * it is a known tradeoff, not a silent one.
 */
export function resolveReplayRunId(request: ChatRequest): string {
  const requestId = (request as { requestId?: string }).requestId;
  if (typeof requestId === 'string' && requestId.length > 0) return requestId;
  const conversationId = request.ailin_session_scope?.conversationId;
  if (typeof conversationId === 'string' && conversationId.length > 0) return conversationId;
  return 'adhoc-run';
}
