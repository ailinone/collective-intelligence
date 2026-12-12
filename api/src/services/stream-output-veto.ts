// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * ADR-029 — windowed output-moderation veto for streamed responses, on the
 * single-model fast path and (R0-22) on the collective SSE path.
 *
 * Streams cannot withhold delivered text, so the veto is prospective: a window
 * that trips cuts the stream AT that point (refusal chunk + iterator close) and
 * text streamed before the trip has already reached the client — the same
 * accepted limitation as the anonymous streaming tripwire. When the moderation
 * service cannot answer, the platform fails closed like every other surface
 * (`MODERATION_FAIL_MODE`, default `closed`); a tenant on a `flag`-only policy
 * keeps streaming only if the operator opened the platform mode.
 *
 * The windowing and the policy resolution live in `StreamOutputModerator`
 * (`inference-moderation-gate.ts`); this module keeps the stable import path.
 *
 * See api/docs/adr/ADR-029-streaming-output-moderation.md.
 */

export {
  StreamOutputModerator,
  STREAM_MODERATION_REFUSAL,
  STREAM_MODERATION_TAIL_OVERLAP_CHARS,
  STREAM_MODERATION_WINDOW_CHARS,
  type StreamVetoOutcome,
} from '@/services/inference-moderation-gate';
