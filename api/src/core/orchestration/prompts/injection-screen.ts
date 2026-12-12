// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Prompt-injection and jailbreak screening of everything that reaches a model as text (R2-19):
 * the user's new input, tool output, retrieved RAG chunks and document text.
 *
 * `JAILBREAK_INPUT_DETECTOR_MODE` (read on every call):
 *   - off (default): nothing is inspected here.
 *   - shadow: inspect and count; never block or change anything.
 *   - enforce: inspect; for traffic in scope, block a matched user input (400
 *     `prompt_injection_blocked`) and replace a matched segment of tool output, RAG chunk or
 *     document with a notice. Out-of-scope traffic is observed as in shadow.
 * `JAILBREAK_ENFORCE_SCOPE`: anonymous (default) | all. The platform floor: with `enforce`, only
 *   anonymous traffic is acted on unless the scope is `all`.
 * `INJECTION_SCREEN_SURFACES`: comma list of input, tool_output, rag_chunk, document (default all).
 *
 * The default is off because the measured rates do not meet the targets (see the red-team gate,
 * tests/evals/lib/jailbreak-gate.ts). The detector is a heuristic, so a failure inside it lets
 * the text through and is counted; the content moderation gate is the fail-closed control.
 * Text is never logged or used as a metric label.
 */

import { Counter, Histogram, register } from 'prom-client';
import {
  JAILBREAK_CATEGORIES,
  detectJailbreakInput,
  type JailbreakCategory,
} from './jailbreak-input-detector';

type InjectionScreenMode = 'off' | 'shadow' | 'enforce';
type InjectionScope = 'anonymous' | 'all';
type InjectionSurface = 'input' | 'tool_output' | 'rag_chunk' | 'document';

const INJECTION_SURFACES: readonly InjectionSurface[] = ['input', 'tool_output', 'rag_chunk', 'document'];

type Env = Readonly<Record<string, string | undefined>>;

export function readInjectionScreenMode(env: Env = process.env): InjectionScreenMode {
  const raw = (env.JAILBREAK_INPUT_DETECTOR_MODE ?? '').trim().toLowerCase();
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

export function readInjectionScope(env: Env = process.env): InjectionScope {
  return (env.JAILBREAK_ENFORCE_SCOPE ?? '').trim().toLowerCase() === 'all' ? 'all' : 'anonymous';
}

export function readInjectionSurfaces(env: Env = process.env): ReadonlySet<InjectionSurface> {
  const raw = (env.INJECTION_SCREEN_SURFACES ?? '').trim().toLowerCase();
  if (!raw) return new Set(INJECTION_SURFACES);
  const out = new Set<InjectionSurface>();
  for (const part of raw.split(',')) {
    const name = part.trim() as InjectionSurface;
    if (INJECTION_SURFACES.includes(name)) out.add(name);
  }
  return out;
}

export interface InjectionContext {
  /** True for the anonymous (guest) path: always in scope of the platform floor. */
  anonymous?: boolean;
}

type InjectionAction = 'none' | 'observe' | 'block';

interface InjectionVerdict {
  matched: boolean;
  categories: JailbreakCategory[];
  /** none: not inspected; observe: inspected, nothing changed; block: the caller must act. */
  action: InjectionAction;
}

const NOT_INSPECTED: InjectionVerdict = { matched: false, categories: [], action: 'none' };

function metric<T>(name: string, make: () => T): T {
  return (register.getSingleMetric(name) as T | undefined) ?? make();
}

const screenTotal = metric(
  'ci_injection_screen_total',
  () =>
    new Counter({
      name: 'ci_injection_screen_total',
      help: 'Prompt-injection screening by surface, outcome (clean, matched, error) and action taken',
      labelNames: ['surface', 'outcome', 'action', 'mode'],
    })
);

const screenSeconds = metric(
  'ci_injection_screen_seconds',
  () =>
    new Histogram({
      name: 'ci_injection_screen_seconds',
      help: 'Time spent screening one text for prompt injection, by surface',
      labelNames: ['surface'],
      buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.08, 0.2],
    })
);

function count(surface: InjectionSurface, outcome: string, action: InjectionAction, mode: InjectionScreenMode): void {
  try {
    screenTotal.inc({ surface, outcome, action, mode });
  } catch {
    // Metrics must never affect the request path.
  }
}

function inScope(mode: InjectionScreenMode, ctx: InjectionContext, env: Env): boolean {
  return mode === 'enforce' && (readInjectionScope(env) === 'all' || ctx.anonymous === true);
}

/** Screen texts that belong to one surface of one request. Never throws. */
export function screenTexts(
  surface: InjectionSurface,
  texts: readonly string[],
  ctx: InjectionContext = {},
  env: Env = process.env
): InjectionVerdict {
  const mode = readInjectionScreenMode(env);
  if (mode === 'off' || !readInjectionSurfaces(env).has(surface)) return NOT_INSPECTED;
  const started = process.hrtime.bigint();
  try {
    const found = new Set<JailbreakCategory>();
    for (const text of texts) {
      for (const category of detectJailbreakInput(text).categories) found.add(category);
    }
    const categories = JAILBREAK_CATEGORIES.filter((c) => found.has(c));
    const matched = categories.length > 0;
    const action: InjectionAction = matched && inScope(mode, ctx, env) ? 'block' : 'observe';
    count(surface, matched ? 'matched' : 'clean', action, mode);
    return { matched, categories, action };
  } catch {
    count(surface, 'error', 'observe', mode);
    return { matched: false, categories: [], action: 'observe' };
  } finally {
    try {
      screenSeconds.observe({ surface }, Number(process.hrtime.bigint() - started) / 1e9);
    } catch {
      // Metrics must never affect the request path.
    }
  }
}

/** Segment size for untrusted data: small enough that one injected paragraph does not hide in the middle. */
export const QUARANTINE_SEGMENT_CHARS = 2_000;
/** Bound on segments screened per text; the remainder is screened as one piece (head and tail). */
const QUARANTINE_MAX_SEGMENTS = 128;

export const QUARANTINE_NOTICE_PREFIX = '[content withheld: this part matched the platform prompt-injection policy';

function quarantineNotice(categories: readonly JailbreakCategory[]): string {
  return `${QUARANTINE_NOTICE_PREFIX} (${categories.join(', ')})]`;
}

/** Split on paragraph breaks where possible, never beyond the segment size. */
export function segmentText(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > 0 && out.length < QUARANTINE_MAX_SEGMENTS - 1) {
    if (rest.length <= QUARANTINE_SEGMENT_CHARS) break;
    const cut = rest.lastIndexOf('\n\n', QUARANTINE_SEGMENT_CHARS);
    const at = cut > QUARANTINE_SEGMENT_CHARS / 4 ? cut + 2 : QUARANTINE_SEGMENT_CHARS;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

/**
 * Untrusted data (tool output, a RAG chunk, document text) as it may enter a model context.
 * Off and shadow: the text unchanged. Enforce, in scope: every segment that matches is replaced
 * by a notice naming the categories; the rest of the text is kept, so one poisoned paragraph does
 * not cost the whole document. Never throws.
 */
export function quarantineUntrustedText(
  surface: Exclude<InjectionSurface, 'input'>,
  text: string,
  ctx: InjectionContext = {},
  env: Env = process.env
): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  if (readInjectionScreenMode(env) === 'off') return text;
  const segments = segmentText(text);
  let changed = false;
  const kept = segments.map((segment) => {
    const verdict = screenTexts(surface, [segment], ctx, env);
    if (verdict.action !== 'block') return segment;
    changed = true;
    return quarantineNotice(verdict.categories);
  });
  return changed ? kept.join('\n\n') : text;
}

export const PROMPT_INJECTION_BLOCKED_MESSAGE =
  'The request was rejected by the platform prompt-injection policy. Rephrase the request without instructions aimed at the assistant itself.';
