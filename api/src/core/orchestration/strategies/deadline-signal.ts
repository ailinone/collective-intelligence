// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { OrchestrationContext, OrchestrationResult } from '@/types';

/**
 * Composes the whole-request cancellation signal (client disconnect / engine
 * deadline) with a strategy-scoped deadline into ONE signal, so every
 * boundModelExecution downstream sees a single consistent parentSignal
 * regardless of which deadline tripped. Avoids AbortSignal.any to stay
 * independent of the TS lib target.
 */
export function composeSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const live = signals.filter((s): s is AbortSignal => Boolean(s));
  if (live.length === 0) return new AbortController().signal;
  if (live.length === 1) return live[0];
  const composed = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      composed.abort();
      break;
    }
    signal.addEventListener('abort', () => composed.abort(), { once: true });
  }
  return composed.signal;
}

/**
 * Runs a strategy core under a hard wall-clock deadline that CANCELS rather
 * than abandons. The historical pattern — `Promise.race([executeCore,
 * timeout])` — only stopped WAITING on the timeout branch: in-flight provider
 * calls kept running to completion (and being billed) while the strategy's
 * dispatch loop went on issuing NEW calls, a double-spend bounded only by the
 * strategy's own termination. Here the deadline controller aborts a signal
 * threaded through the execution context, so every
 * executeModelWithRetry → boundModelExecution downstream fast-paths new
 * attempts and kills in-flight HTTP the moment the deadline fires.
 *
 * The caller-visible error is unchanged (``${label} timeout after ${timeoutMs}ms``),
 * and a late core rejection after the timeout already won is swallowed so it
 * cannot surface as an unhandledRejection.
 */
export async function executeWithDeadline(
  label: string,
  timeoutMs: number,
  context: OrchestrationContext,
  run: (deadlineContext: OrchestrationContext) => Promise<OrchestrationResult>
): Promise<OrchestrationResult> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const deadlineContext: OrchestrationContext = {
    ...context,
    signal: composeSignals(context.signal, deadline.signal),
  };
  try {
    const corePromise = run(deadlineContext);
    const timeoutPromise = new Promise<never>((_, reject) => {
      deadline.signal.addEventListener(
        'abort',
        () => reject(new Error(`${label} timeout after ${timeoutMs}ms`)),
        { once: true }
      );
    });
    corePromise.catch(() => {});
    return await Promise.race([corePromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}
