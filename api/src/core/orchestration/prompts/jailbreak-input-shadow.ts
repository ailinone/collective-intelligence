// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shadow-mode wiring for the jailbreak input detector: measures, never acts.
 *
 * `JAILBREAK_INPUT_DETECTOR_MODE` (read on every call, so flipping it needs no restart):
 *   - off (default, also any unrecognized value): no work beyond one env read; no metric moves.
 *   - shadow: inspect the user's new input and count what the detector finds.
 *
 * Shadow mode is observation only. It never blocks, rewrites, reorders or delays a request, the
 * messages are only read, and the text of a message (or any fragment of it) is never logged or
 * attached to a metric label. Any failure inside the observer is swallowed and counted, because a
 * telemetry bug must not turn into a chat outage.
 *
 * What counts as "the user's new input": the run of `user` messages at the END of the
 * conversation (system messages in between are skipped). Clients resend the whole history on every
 * turn, so scanning every user message would count one old jailbreak once per later turn. A
 * conversation that ends in an assistant or tool message is a continuation (tool loop, prefill)
 * and carries no new user text, so it is not inspected at all.
 */

import { Counter, register } from 'prom-client';
import type { ChatMessage } from '@/types';
import {
  JAILBREAK_CATEGORIES,
  detectJailbreakInput,
  type JailbreakCategory,
} from './jailbreak-input-detector';

export type JailbreakInputMode = 'off' | 'shadow' | 'enforce';

/** Label values for `ci_jailbreak_input_inspected_total{outcome}`. Closed set. */
export type JailbreakInspectionOutcome = 'clean' | 'matched' | 'error';

/**
 * Read fresh on every call. Anything but "shadow" or "enforce" is off, so a typo can never enable
 * it. In enforce mode this observer still only counts; blocking is done by the moderation gate
 * (`injection-screen.ts`), so the counts below keep one meaning in every mode.
 */
export function getJailbreakInputDetectorMode(): JailbreakInputMode {
  const raw = (process.env.JAILBREAK_INPUT_DETECTOR_MODE ?? '').trim().toLowerCase();
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

function getOrCreateCounter(name: string, help: string, labelNames: string[]): Counter<string> {
  const existing = register.getSingleMetric(name);
  if (existing) return existing as Counter<string>;
  return new Counter({ name, help, labelNames, registers: [register] });
}

/**
 * Requests whose new user input matched, by category. One request that trips two categories
 * increments both, so the sum over categories can exceed the number of matched requests; use
 * `ci_jailbreak_input_inspected_total{outcome="matched"}` for the per-request count.
 */
export const jailbreakInputTotal = getOrCreateCounter(
  'ci_jailbreak_input_total',
  'Requests whose new user input matched the jailbreak detector, by category (shadow mode only)',
  ['category', 'mode']
);

/** Denominator for the match rate, plus the detector's own failure count. */
export const jailbreakInputInspectedTotal = getOrCreateCounter(
  'ci_jailbreak_input_inspected_total',
  'Requests whose new user input was inspected by the jailbreak detector, by outcome',
  ['outcome', 'mode']
);

/** Bounds the work per request even when a client sends a long run of user messages. */
const MAX_TRAILING_USER_MESSAGES = 4;

function textOf(content: ChatMessage['content'] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

export function collectNewUserTexts(messages: readonly ChatMessage[] | null | undefined): string[] {
  if (!Array.isArray(messages)) return [];
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < MAX_TRAILING_USER_MESSAGES; i--) {
    const message = messages[i];
    if (!message || typeof message !== 'object') break;
    if (message.role === 'system') continue;
    if (message.role !== 'user') break;
    texts.push(textOf(message.content));
  }
  return texts;
}

/**
 * Inspect the request's new user input and count the result. Always returns normally and never
 * touches `messages`.
 */
export function observeJailbreakInput(messages: readonly ChatMessage[] | null | undefined): void {
  const mode = getJailbreakInputDetectorMode();
  if (mode === 'off') return;
  try {
    const texts = collectNewUserTexts(messages);
    if (texts.length === 0) return;

    const found = new Set<JailbreakCategory>();
    for (const text of texts) {
      for (const category of detectJailbreakInput(text).categories) found.add(category);
    }

    if (found.size === 0) {
      jailbreakInputInspectedTotal.inc({ outcome: 'clean', mode });
      return;
    }
    jailbreakInputInspectedTotal.inc({ outcome: 'matched', mode });
    for (const category of JAILBREAK_CATEGORIES) {
      if (found.has(category)) jailbreakInputTotal.inc({ category, mode });
    }
  } catch {
    try {
      jailbreakInputInspectedTotal.inc({ outcome: 'error', mode });
    } catch {
      // The metrics registry itself is failing; there is nothing safe left to do.
    }
  }
}
