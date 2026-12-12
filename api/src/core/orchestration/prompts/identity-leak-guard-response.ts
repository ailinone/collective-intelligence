// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Applies the identity leak scanner to a final, non-streaming `ChatResponse`
 * and owns the rollout switch, the metric, and the logging.
 *
 * IDENTITY_LEAK_GUARD_MODE (read on every call, default `off`):
 *  - off:     nothing is scanned, the response is returned untouched.
 *  - shadow:  scan, count `ci_identity_leak_guard_total`, log; the response is
 *             NEVER altered. Used to measure the false-positive rate on real
 *             traffic before enforcing.
 *  - enforce: as shadow, and `content` (string or text parts) and
 *             `reasoning_content` are rewritten with the leaked names redacted.
 *
 * `tool_calls[].function.arguments` (and the legacy `function_call`) are only
 * ever DETECTED and counted, in every mode: rewriting a string inside the
 * arguments would corrupt the JSON the caller is about to execute.
 *
 * NOT covered, by design of this change:
 *  - Streaming. The SSE path forwards chunks as the model emits them, before
 *    any full-response scan can run, and a name can be split across two
 *    chunks. Covering it needs an incremental redactor that holds back a
 *    trailing window, wired into every `sendSSEChunk` call site of
 *    chat-routes.ts; that hot path needs its own audit and is a separate
 *    piece of work.
 *  - The semantic cache. `AILIN_EXECUTION_POLICY_VERSION` (identity-policy.ts)
 *    partitions cache entries; entries written before `enforce` hold
 *    unredacted answers. The version MUST be bumped on the day the mode is
 *    flipped to `enforce`, or old leaks keep being served from the cache.
 */

import type { ChatChoice, ChatMessage, ChatResponse, MessageContent } from '@/types';
import { identityLeakGuardTotal } from '@/observability/ci-metrics';
import {
  getIdentityLeakGuardMode,
  scanAndRedactIdentityLeak,
  type IdentityLeakGuardMode,
  type IdentityLeakScanResult,
  type IdentityLeakTier,
} from './identity-leak-guard';

/** Where in the response a leak was found. Bounded: used as a metric label. */
export type IdentityLeakPath = 'content' | 'content_part' | 'reasoning' | 'tool_call_args';

export interface IdentityLeakGuardLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

interface Detection {
  path: IdentityLeakPath;
  tiers: IdentityLeakTier[];
  excerpts: string[];
}

/**
 * `ensureResponseUsage` runs more than once over the same response (before and
 * after empty-response recovery) and re-spreads it each time, which keeps the
 * `choices` array reference. Remembering scanned arrays keeps the shadow
 * counter from counting one leak twice. Redacted copies are registered too.
 */
const scannedChoices = new WeakSet<object>();

export function applyIdentityLeakGuard(
  response: ChatResponse,
  log?: IdentityLeakGuardLogger
): ChatResponse {
  const mode = getIdentityLeakGuardMode();
  if (mode === 'off') return response;

  try {
    return guardResponse(response, mode, log);
  } catch (error) {
    // Fail open: a bug in an observability-grade guard must never turn a good
    // answer into an error.
    log?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'Identity leak guard failed; returning the response unchanged'
    );
    return response;
  }
}

function guardResponse(
  response: ChatResponse,
  mode: Exclude<IdentityLeakGuardMode, 'off'>,
  log: IdentityLeakGuardLogger | undefined
): ChatResponse {
  const choices = response.choices;
  if (!Array.isArray(choices) || choices.length === 0 || scannedChoices.has(choices)) {
    return response;
  }
  scannedChoices.add(choices);

  const detections: Detection[] = [];
  let changed = false;

  const nextChoices = choices.map((choice): ChatChoice => {
    const message = choice?.message;
    if (!message) return choice;

    const nextMessage = guardMessage(message, mode === 'enforce', detections);
    if (nextMessage === message) return choice;
    changed = true;
    return { ...choice, message: nextMessage };
  });

  if (detections.length === 0) return response;

  for (const { path, tiers } of detections) {
    for (const tier of tiers) identityLeakGuardTotal.inc({ path, tier, mode });
  }
  const logBody = { requestId: response.id, mode, detections };
  if (mode === 'enforce') {
    log?.warn(logBody, 'Identity leak guard redacted a provider/model identity mention');
  } else {
    log?.info(logBody, 'Identity leak guard (shadow) detected a provider/model identity mention');
  }

  if (!changed) return response;
  const redactedChoices = nextChoices;
  scannedChoices.add(redactedChoices);
  return { ...response, choices: redactedChoices };
}

function guardMessage(
  message: ChatMessage,
  rewrite: boolean,
  detections: Detection[]
): ChatMessage {
  let next: ChatMessage = message;
  const assign = (patch: Partial<ChatMessage>): void => {
    next = { ...next, ...patch };
  };

  const content = message.content;
  if (typeof content === 'string') {
    const text = scan(content, 'content', detections);
    if (rewrite && text !== content) assign({ content: text });
  } else if (Array.isArray(content)) {
    let partsChanged = false;
    const parts = content.map((part): MessageContent => {
      if (!part || part.type !== 'text' || typeof part.text !== 'string') return part;
      const text = scan(part.text, 'content_part', detections);
      if (!rewrite || text === part.text) return part;
      partsChanged = true;
      return { ...part, text };
    });
    if (partsChanged) assign({ content: parts });
  }

  if (typeof message.reasoning_content === 'string') {
    const text = scan(message.reasoning_content, 'reasoning', detections);
    if (rewrite && text !== message.reasoning_content) assign({ reasoning_content: text });
  }

  // Detect only: see the module doc comment.
  for (const call of message.tool_calls ?? []) {
    const args = call?.function?.arguments;
    if (typeof args === 'string') scan(args, 'tool_call_args', detections);
  }
  const legacyArgs = message.function_call?.arguments;
  if (typeof legacyArgs === 'string') scan(legacyArgs, 'tool_call_args', detections);

  return next;
}

/** Scans one string, records its detections, and returns the (possibly redacted) text. */
function scan(text: string, path: IdentityLeakPath, detections: Detection[]): string {
  if (text.length === 0) return text;
  const result: IdentityLeakScanResult = scanAndRedactIdentityLeak(text);
  if (result.tiers.length > 0) {
    detections.push({ path, tiers: result.tiers, excerpts: result.excerpts });
  }
  return result.text;
}
