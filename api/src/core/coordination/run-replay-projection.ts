// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0018 (read-side, 2026-10-27) — project a persisted CollectiveRun
 * into replay wire frames.
 *
 * ci#916/#921 gave every wave-3 family a WRITE side (persistFamilyRun), but
 * the replay route `GET /v1/runs/:runId/events` reads ONLY the Redis stream
 * buffer (TTL 15 min). After expiry, "view execution" in the chat 404s for
 * exactly the runs the persistence wave made auditable. This module is the
 * fallback half of the 0018 remediation: when the buffer no longer has the
 * run, the replay route projects frames from the persisted run + signals.
 *
 * Faithfulness contract:
 *  - Frames carry the SAME shape the live observer channel emits
 *    (buildObserverChunk: `ailin_metadata.type='observer'` + toPublicNarration
 *    fields), so the chat's trace proxy (`_summarize_trace_frame`) and the
 *    ExecutionOverview rows render them with zero client changes.
 *  - Metadata-only: `delta.content` is always empty — the answer content is
 *    NOT re-served here (only the live stream ever carried it). Narrations are
 *    structural (round/role/decision type/confidence), never decision VALUE.
 *  - `model_id` is projected only when branding's hideModels is off — the
 *    same leak guard toPublicNarration applies.
 *  - Tenant isolation is the caller's job: frames are built from records the
 *    route already fetched through the org-scoped repository getters.
 */

import type { CollectiveRunRecord, CollectiveSignalRecord } from './collective-run-repository';

/** One wire frame: a complete `data: {...}\n\n` string, byte-compatible with
 * what bufferStreamEvent stores. */
export type ReplayWireFrame = string;

interface ProjectOptions {
  /** Wire `ailin_metadata.run_id` — the replay route's :runId param. */
  runId: string;
  /** First `ailin_metadata.seq` to assign (frames are ordered, seq contiguous). */
  startSeq: number;
  /** Branding hideModels — gates `model_id`, mirroring toPublicNarration. */
  hideModels: boolean;
}

function observerReplayFrame(
  opts: ProjectOptions,
  seq: number,
  meta: Record<string, unknown>
): ReplayWireFrame {
  const chunk = {
    id: `obs-replay-${seq}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'observer',
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: '' },
        finish_reason: null,
        logprobs: null,
      },
    ],
    ailin_metadata: {
      type: 'observer',
      run_id: opts.runId,
      seq,
      ts: new Date().toISOString(),
      ...meta,
    },
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function confidenceLabel(confidence: number): string {
  return Number.isFinite(confidence) && confidence > 0
    ? ` (confidence ${confidence.toFixed(2)})`
    : '';
}

/**
 * Project one run + its signals into replay frames, in signal order
 * (round asc, createdAt asc — the repository's ordering), followed by one
 * run-level summary frame. Pure: no I/O, no clock reads beyond the frame
 * timestamps.
 */
export function projectRunReplayFrames(
  run: CollectiveRunRecord,
  signals: CollectiveSignalRecord[],
  opts: ProjectOptions
): ReplayWireFrame[] {
  const frames: ReplayWireFrame[] = [];

  const participantsPerRound = new Map<number, number>();
  for (const signal of signals) {
    const index = participantsPerRound.get(signal.round) ?? 0;
    participantsPerRound.set(signal.round, index + 1);

    const role = signal.role ?? 'participant';
    frames.push(
      observerReplayFrame(opts, opts.startSeq + frames.length, {
        event: 'model_response',
        narration:
          `Participant ${index + 1} (${role}) responded in round ${signal.round}` +
          ` — decision: ${signal.decisionType}${confidenceLabel(signal.decisionConfidence)}.`,
        narration_id: signal.id,
        strategy: run.strategy,
        round: signal.round,
        participant_index: index,
        branch_id: `${signal.round}-${index}`,
        role,
        provider: signal.providerId,
        ...(!opts.hideModels && signal.modelId ? { model_id: signal.modelId } : {}),
      })
    );
  }

  const uniqueModels = new Set(signals.map((s) => s.modelId).filter(Boolean));
  frames.push(
    observerReplayFrame(opts, opts.startSeq + frames.length, {
      event: 'run_completed',
      narration:
        `Strategy ${run.strategy} completed ${run.rounds} round(s)` +
        ` (${run.stopReason}); ${signals.length} participant signal(s) recorded.`,
      strategy_used: run.strategy,
      model_count: uniqueModels.size,
      aggregation: run.finalDecisionType ?? undefined,
      ...(typeof run.finalConfidence === 'number' && run.finalConfidence > 0
        ? { final_confidence: run.finalConfidence }
        : {}),
    })
  );

  return frames;
}
