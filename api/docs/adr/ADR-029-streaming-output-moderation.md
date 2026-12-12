<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# ADR-029: Streaming Output Moderation — Accepted Risk (0015) + Chunk-Veto Path

**Status**: Accepted (owner GO "C+B", 2026-10-27)
**Date**: 2026-10-27
**Context**: Audit finding CI-CHAT-0015 (P1, re-audit 2026-10-23) — streamed model output is never post-hoc moderated; only the non-streaming path screens output (`screenChatOutput`, `api/src/routes/chat/chat-routes.ts:1870-1884`). This was the last open P1 in the canonical audit CSVs and blocked DONE criterion #2.
**Related**: `api/src/routes/chat/chat-routes.ts`, `api/src/services/chat-output-moderation-gate.ts`, `api/src/services/inline-moderation-service.ts`, `api/src/services/anonymous-output-tripwire.ts`

## Context

Output moderation runs on the non-streaming surface only: the full response text is
screened against the tenant's `ModerationPolicy` **before** the response is returned or
billed. On the streaming surface, chunks are relayed to the client as they arrive and
historically could not be withheld post-hoc — the code comment at the non-streaming gate
says exactly this ("the streaming path relays chunks as they arrive and cannot withhold
post-hoc").

The exposure is a surface gap, not a new content class: the input gate
(`screenChatInput`, run before the streaming/non-streaming split) covers both paths, the
anonymous streaming tripwire already vetoes violating anonymous streams mid-flight
(`chat-routes.ts:3281-3323`), providers upstream apply their own moderation, and the full
streamed text is persisted for audit. What was missing is the tenant-policy output check
on streamed text.

## Decision

Two-part decision, owner-approved 2026-10-27:

1. **Part C — accepted risk, formalized now.** Until Part B is flag-on, streaming output
   is knowingly not screened against tenant output policy. The compensating controls are
   the ones listed above (input gate on both paths, anonymous tripwire, upstream provider
   moderation, full persistence for audit/abuse review). This ADR is the formal risk
   acceptance required by DONE criterion #2 ("0015 implementado OU aceite formalmente
   como risco"). Re-evaluation trigger: any confirmed abuse incident that reached a
   client via the streaming surface reopens this decision.

2. **Part B — chunk-veto, shipped flag-off.** The single-streaming fast path gains a
   windowed output-moderation veto behind `CHAT_STREAM_OUTPUT_MODERATION` (default
   **off**), mirroring the existing anonymous tripwire mechanics:

   - Streamed deltas accumulate in a window buffer. When the buffer reaches
     `STREAM_MODERATION_WINDOW_CHARS` (512), the window is screened via
     `inlineModerationService.screen({ surface: 'output' })` and the buffer keeps a small
     tail overlap so a violation split across the boundary is still seen whole by the
     next screen.
   - **Policy violation** (`allowed: false`, real policy): the in-flight chunk is
     replaced by a refusal chunk with `finish_reason: 'stop'`, the provider iterator is
     closed and the loop breaks (identical termination pattern to the anonymous
     tripwire), and the trip is logged with policy/category context.
   - **Infra fail-closed** (`reason: 'moderation_fail_closed'` — the moderation
     provider/policy store is unreachable): the stream is **not** cut. Availability
     comes first on a streaming wire; the failure is logged and screening resumes on the
     next window. This deliberately diverges from the non-streaming gate, where blocking
     the whole response on infra failure is cheap because nothing was delivered yet.
   - The final sub-window tail is screened after the stream ends (detection +
     audit-log only — the text is already delivered; nothing can be withheld).
   - Flag off ⇒ byte-identical behavior to today (zero added latency, zero calls).

### Deliberately out of scope (this ADR)

- **Collective SSE path** — the veto ships on the single-streaming fast path first (the
  default surface for interactive streaming). Wiring a mid-flight veto into the
  multi-strategy collective loop is a follow-up; until then the collective surface
  remains under Part C's accepted risk.
- **Replay redaction** — rewriting persisted stream-event frames after a trip. The full
  original text remains persisted (as it is today for the anonymous tripwire), which is
  the audit posture we want.
- **Hold-and-release** (buffer the entire stream, screen, then release) was evaluated and
  rejected: it makes TTFT equal to full generation time and defeats the purpose of
  streaming.

## Consequences

- DONE criterion #2 unblocks immediately (acceptance is formal), with a concrete,
  flag-gated path to full parity already merged.
- When the owner flips `CHAT_STREAM_OUTPUT_MODERATION=on`, streaming tenants with an
  enabled policy get per-window output screening at the cost of one moderation call per
  ~512 output characters (added latency amortized across the window, not per token).
- Flag-on semantics are availability-first on infra failure (fail-open for the window)
  and fail-closed on real policy violations. Operators flipping the flag should do so
  knowing the collective path is not yet covered.

## Amendment (R0-22, 2026-11-27): one gate, fail-closed, collective stream covered

The accepted risk (Part C) and the two deliberate carve-outs above are withdrawn.

- **One gate.** Input moderation is `screenInferenceInput` (`services/inference-moderation-gate.ts`),
  applied by chat, responses, extended-thinking, capabilities, agents, threads, collective
  intelligence, the media prompt routes, realtime text items, and by the batch, thread-run and
  queued-chat workers where the content reaches the engine. It reads every role and every content
  shape (string, part arrays, tool-call arguments, Responses items); images go to an image-capable
  classifier; audio, video and file parts are refused for a tenant whose policy blocks
  (`MODERATION_UNSCREENABLE_MEDIA`).
- **Floor plus tenant.** The effective policy is the platform floor (`MODERATION_PLATFORM_FLOOR`,
  default `all`, input surface, a conservative category set) layered with the tenant's policy. The
  tenant can only harden it.
- **Fail-closed.** A classifier or policy-store failure is a 503 `moderation_unavailable`
  (`MODERATION_FAIL_MODE=closed` by default). On a stream it vetoes at the window where the failure
  happened; the availability-first behaviour recorded above applies only with
  `MODERATION_FAIL_MODE=open` and a tenant policy that does not block.
- **Streaming.** The windowed veto is on unless `CHAT_STREAM_OUTPUT_MODERATION=false`, runs only for
  streams a policy covers, and now also covers the collective SSE path, which also carries the
  anonymous tripwire.

