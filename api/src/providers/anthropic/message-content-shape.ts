// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wire shape of plain-string chat messages sent to the Anthropic Messages API.
 *
 * The API treats `content: "x"` and `content: [{ type: 'text', text: 'x' }]`
 * as the same message, and the adapter already sends every multimodal message
 * as a block array and every other string message as a bare string. A fixed
 * list of Claude 3.x id fragments used to force the block form for matching
 * ids: a decision keyed on the model name with no vendor constraint behind it.
 * Because the bytes on the wire differ for those ids, the list is retired in
 * stages behind `ANTHROPIC_MESSAGE_CONTENT_SHAPE_MODE`, read on every call:
 *
 *   legacy (default)  unchanged: ids matching the legacy list get block arrays
 *   shadow            same payload as legacy, plus a counter of requests where
 *                     `plain` would have produced a different payload
 *   plain             bare strings for every model, no model-name check
 *
 * Once the shadow counter stays at zero over a representative window (or the
 * owner accepts the wire-level difference), make `plain` the only behavior and
 * delete this file.
 */
import promClient from 'prom-client';

export type MessageContentShapeMode = 'legacy' | 'shadow' | 'plain';

export function getMessageContentShapeMode(): MessageContentShapeMode {
  const raw = process.env.ANTHROPIC_MESSAGE_CONTENT_SHAPE_MODE?.trim().toLowerCase();
  return raw === 'shadow' || raw === 'plain' ? raw : 'legacy';
}

/** Id fragments the retired list matched. Kept only for `legacy` and `shadow`. */
const LEGACY_BLOCK_CONTENT_ID_FRAGMENTS: readonly string[] = [
  'claude-3-5',
  'claude-3.5',
  'claude-3-sonnet',
  'claude-3-opus',
  'claude-3-haiku',
];

function legacyListMatches(model: string): boolean {
  const normalized = model.toLowerCase();
  return LEGACY_BLOCK_CONTENT_ID_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

const SHADOW_COUNTER_NAME = 'ci_anthropic_string_content_shape_shadow_total';

type ShadowOutcome = 'differs' | 'same';

function shadowCounter(): promClient.Counter<'outcome'> {
  const existing = promClient.register.getSingleMetric(SHADOW_COUNTER_NAME);
  if (existing) return existing as promClient.Counter<'outcome'>;
  return new promClient.Counter({
    name: SHADOW_COUNTER_NAME,
    help: 'Requests seen in shadow mode, by whether plain string content would change the payload versus the legacy model-name list.',
    labelNames: ['outcome'],
  });
}

/**
 * Whether string-content messages must be sent as `[{ type: 'text', text }]`
 * instead of a bare string. `messages` are the non-system messages of the
 * request; array-content messages are never affected by this decision.
 */
export function shouldWrapStringContent(
  model: string,
  messages: ReadonlyArray<{ content: unknown }>
): boolean {
  const mode = getMessageContentShapeMode();
  if (mode === 'plain') return false;

  const legacyWraps = legacyListMatches(model);
  if (mode === 'shadow') {
    const hasStringContent = messages.some((m) => !Array.isArray(m.content));
    const outcome: ShadowOutcome = legacyWraps && hasStringContent ? 'differs' : 'same';
    shadowCounter().inc({ outcome });
  }
  return legacyWraps;
}
