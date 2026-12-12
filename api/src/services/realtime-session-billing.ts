// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Admission, duration ceiling and settlement for one realtime WebSocket session.
 *
 * A realtime session is the one provider-billed entrypoint whose cost is a
 * function of how long a socket stays open, and the gateway proxies it for up to
 * 24 h. Before this module nothing metered, capped or charged it. Now, on the
 * first upstream connect of a socket:
 *
 *   1. ADMIT   tenant -> orchestration gate -> a concurrent-session slot for the
 *              organization -> a wallet hold of the client's `max_cost` (the
 *              catalog has no per-minute price for realtime audio, so a session
 *              without `max_cost` is refused with 400 `max_cost_required`
 *              unless the operator set `PAID_ROUTE_DEFAULT_MAX_COST_USD`).
 *   2. CAP     a timer ends the session at `REALTIME_MAX_SESSION_SECONDS`.
 *   3. SETTLE  on close: the provider cost when one is reported, else the
 *              authorised ceiling (`costSource='client_ceiling'`); the slot is
 *              freed.
 *
 * FLAGS (defaults are the safe ones):
 *  - `REALTIME_MAX_SESSION_SECONDS`     default 900, hard ceiling of one session.
 *  - `REALTIME_MAX_CONCURRENT_SESSIONS` default 3 live sessions per organization.
 *  - `PAID_ROUTE_ADMISSION_MODE=off`    disables this module with the rest of S0-04.
 *
 * Composite sessions loop back into /v1/chat/completions, which bills the chat
 * leg itself; this module bills only the audio legs for them.
 */

import { nanoid } from 'nanoid';
import {
  admitPaidWork,
  releasePaidWork,
  resolvePaidRouteMode,
  settlePaidWork,
  type PaidAdmission,
} from '@/services/paid-route-admission';
import { acquireSessionSlot, releaseSessionSlot } from '@/services/paid-session-slots';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'realtime-session-billing' });

export const REALTIME_ENDPOINT = '/v1/realtime';
const DEFAULT_MAX_SESSION_SECONDS = 900;
const DEFAULT_MAX_CONCURRENT_SESSIONS = 3;

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function realtimeMaxSessionSeconds(): number {
  return positiveIntEnv('REALTIME_MAX_SESSION_SECONDS', DEFAULT_MAX_SESSION_SECONDS);
}

export function realtimeMaxConcurrentSessions(): number {
  return positiveIntEnv('REALTIME_MAX_CONCURRENT_SESSIONS', DEFAULT_MAX_CONCURRENT_SESSIONS);
}

export type RealtimeTransportKind = 'provider' | 'composite' | 'translation';

export type RealtimeAdmissionResult =
  | { ok: true }
  | { ok: false; status: number; body: unknown };

export interface RealtimeSessionBilling {
  /** Admit on the first upstream connect; later calls are no-ops that report the first outcome. */
  ensureAdmitted(model?: string | null, maxCostUsd?: number): Promise<RealtimeAdmissionResult>;
  /** The upstream connected: from here the session is billable, at this transport's rate. */
  markUpstreamLive(transport: RealtimeTransportKind): void;
  /** Idempotent: stop the timer, settle the elapsed time, free the slot. */
  close(): Promise<void>;
}

export function createRealtimeSessionBilling(args: {
  organizationId: string;
  userId: string;
  requestId: string;
  /** Called when the maximum duration is reached; the route closes the socket. */
  onDurationExceeded: () => void;
}): RealtimeSessionBilling {
  const maxSeconds = realtimeMaxSessionSeconds();
  const sessionId = `rt_${nanoid(16)}`;
  let admission: PaidAdmission | undefined;
  let admittedAt = 0;
  let slotHeld = false;
  let timer: NodeJS.Timeout | undefined;
  let transport: RealtimeTransportKind = 'provider';
  let upstreamLive = false;
  let closed = false;
  // One in-flight admission per socket: two session.update frames sent back to
  // back must not admit (and hold) twice.
  let admitting: Promise<RealtimeAdmissionResult> | undefined;

  async function admit(
    model?: string | null,
    maxCostUsd?: number
  ): Promise<RealtimeAdmissionResult> {
    if (resolvePaidRouteMode() === 'off') return { ok: true };

    const slot = await acquireSessionSlot({
      scope: 'realtime',
      organizationId: args.organizationId,
      sessionId,
      max: realtimeMaxConcurrentSessions(),
      ttlMs: maxSeconds * 1000 + 60_000,
    });
    // An org-less principal cannot own a slot; the admission below denies it with 403.
    if (!slot && args.organizationId) {
      return {
        ok: false,
        status: 429,
        body: {
          error: {
            code: 'realtime_session_limit',
            message: `At most ${realtimeMaxConcurrentSessions()} realtime sessions may be open at once for an organization.`,
          },
        },
      };
    }
    slotHeld = slot;

    const result = await admitPaidWork({
      organizationId: args.organizationId,
      userId: args.userId,
      endpoint: REALTIME_ENDPOINT,
      requestId: args.requestId,
      family: 'realtime',
      maxCostUsd,
      model,
      holdTtlMs: maxSeconds * 1000 + 5 * 60_000,
    });
    if (!result.allowed) {
      await freeSlot();
      return { ok: false, status: result.status, body: result.body };
    }
    if (closed) {
      // The socket closed while the admission was in flight: nothing will ever run.
      await releasePaidWork(result.admission, 'realtime_closed_during_admission');
      await freeSlot();
      return { ok: false, status: 409, body: { error: { code: 'session_closed' } } };
    }
    admission = result.admission;
    admittedAt = Date.now();
    timer = setTimeout(() => {
      log.warn(
        { requestId: args.requestId, organizationId: args.organizationId, maxSeconds },
        'Realtime session reached its maximum duration — closing'
      );
      args.onDurationExceeded();
    }, maxSeconds * 1000);
    timer.unref?.();
    return { ok: true };
  }

  async function freeSlot(): Promise<void> {
    if (!slotHeld) return;
    slotHeld = false;
    await releaseSessionSlot({
      scope: 'realtime',
      organizationId: args.organizationId,
      sessionId,
    });
  }

  return {
    async ensureAdmitted(model, maxCostUsd) {
      if (closed) return { ok: false, status: 409, body: { error: { code: 'session_closed' } } };
      admitting ??= admit(model, maxCostUsd);
      return admitting;
    },
    markUpstreamLive(next) {
      transport = next;
      upstreamLive = true;
    },
    async close() {
      if (closed) return;
      closed = true;
      // Let an admission that is mid-flight finish (it releases itself on seeing `closed`).
      if (admitting) await admitting.catch(() => undefined);
      if (timer) clearTimeout(timer);
      if (admission && !upstreamLive) {
        // Admitted but no upstream ever connected: nothing ran, nothing is charged.
        await releasePaidWork(admission, 'realtime_upstream_never_connected');
      } else if (admission) {
        const elapsedSeconds = Math.min(maxSeconds, Math.max(0, (Date.now() - admittedAt) / 1000));
        await settlePaidWork(admission, {
          units: Math.max(1, Math.ceil(elapsedSeconds / 60)),
          strategy: `realtime:${transport}`,
        });
      }
      await freeSlot();
    },
  };
}
