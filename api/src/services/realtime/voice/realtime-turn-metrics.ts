// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-turn latency of realtime voice, measured where it can be measured
 * (R3-17).
 *
 *   server   `ailin.turn.marks` (voice-turn-controller.ts): end of turn, the
 *            silence waited plus speech-to-text, from the audio itself;
 *   client   `ailin.turn.client_marks`: the client's own clock, so the network,
 *            the jitter buffer and the playback are inside the number:
 *              voice to voice  first assistant audio PLAYED - end of user speech
 *              interruption    playback STOPPED - user speech detected over it
 *            Only differences of the client's timestamps are used; client and
 *            server clocks are never compared.
 *
 * The acceptance of R3-17 (end of turn <= 1 s in 95% of 50 samples,
 * interruption <= 300 ms, voice to voice p50 <= 800 ms and p95 <= 1200 ms) is
 * read from these histograms on real sessions.
 */

import promClient from 'prom-client';

const BUCKETS = [100, 200, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 3000, 5000, 10000];

function histogram(name: string, help: string): promClient.Histogram<string> {
  return (
    (promClient.register.getSingleMetric(name) as promClient.Histogram<string> | undefined) ??
    new promClient.Histogram({ name, help, labelNames: ['transport'], buckets: BUCKETS })
  );
}

const endOfTurn = histogram(
  'ci_realtime_end_of_turn_ms',
  'Realtime voice: end of user speech to the turn being answered (server, audio time plus speech-to-text)'
);
const voiceToVoice = histogram(
  'ci_realtime_voice_to_voice_ms',
  'Realtime voice: end of user speech to first assistant audio played (client clock)'
);
const interruption = histogram(
  'ci_realtime_interruption_ms',
  'Realtime voice: user speech detected over the assistant to playback stopped (client clock)'
);

function observe(metric: promClient.Histogram<string>, transport: string, value: number): void {
  try {
    metric.observe({ transport }, value);
  } catch {
    // Metrics never affect the session.
  }
}

function boundedDelta(later: unknown, earlier: unknown, maxMs: number): number | undefined {
  if (typeof later !== 'number' || typeof earlier !== 'number') return undefined;
  if (!Number.isFinite(later) || !Number.isFinite(earlier)) return undefined;
  const delta = later - earlier;
  return delta >= 0 && delta <= maxMs ? delta : undefined;
}

export function recordServerTurnMarks(transport: string, marks: unknown): void {
  const value = (marks as { end_of_turn_ms?: unknown } | null)?.end_of_turn_ms;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 60_000) {
    observe(endOfTurn, transport, value);
  }
}

interface ClientTurnMarks {
  turnId: string;
  voiceToVoiceMs?: number;
  interruptionMs?: number;
}

/** The latencies a client reported for one turn, or null when the message is unusable. */
export function parseClientTurnMarks(message: unknown): ClientTurnMarks | null {
  if (!message || typeof message !== 'object') return null;
  const m = message as Record<string, unknown>;
  if (typeof m.turn_id !== 'string' || m.turn_id.length === 0 || m.turn_id.length > 64) return null;
  const voiceToVoiceMs = boundedDelta(m.first_audio_played_ms, m.user_speech_end_ms, 60_000);
  const interruptionMs = boundedDelta(m.playback_stopped_ms, m.interruption_detected_ms, 10_000);
  if (voiceToVoiceMs === undefined && interruptionMs === undefined) return null;
  return {
    turnId: m.turn_id,
    ...(voiceToVoiceMs !== undefined ? { voiceToVoiceMs } : {}),
    ...(interruptionMs !== undefined ? { interruptionMs } : {}),
  };
}

export function recordClientTurnMarks(transport: string, marks: ClientTurnMarks): void {
  if (marks.voiceToVoiceMs !== undefined) observe(voiceToVoice, transport, marks.voiceToVoiceMs);
  if (marks.interruptionMs !== undefined) observe(interruption, transport, marks.interruptionMs);
}
