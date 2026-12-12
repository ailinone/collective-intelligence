// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Search results are what the provider CITED, nothing else (R1-28).
 *
 * A model-based web search answers in prose and attaches `url_citation`
 * annotations to the passages that came from a page. Those annotations are the
 * only evidence that a source exists. A result list built any other way (a model
 * asked to "return JSON with results and urls", a synthetic entry holding the
 * answer text with an empty url) shows invented sources as if they had been
 * retrieved, which poisons every downstream fact check that trusts the list.
 *
 * This module reads the annotations of a Responses-API style payload and
 * nothing more.
 */

export interface CitedResult {
  title: string;
  url: string;
  /** The passage of the answer the citation points at, when the offsets allow it. */
  content: string;
  /** Provider citations carry no relevance score; this is a neutral constant, not a ranking. */
  score: number;
}

export interface CitedSearchOutput {
  text: string;
  results: CitedResult[];
}

/** Neutral score for a citation: the provider gives none, and none is made up. */
const CITATION_SCORE = 0.5;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** An http(s) URL, or null. Anything else (relative, javascript:, empty) is not a source. */
function citedUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * The answer text and the cited sources of a Responses-API payload. A source is
 * listed once, at its first citation; an annotation without a usable URL is not
 * a source. With no citations the list is empty, which is the honest result.
 */
export function extractCitedSearchOutput(payload: unknown): CitedSearchOutput {
  const root = asRecord(payload);
  const texts: string[] = [];
  const results: CitedResult[] = [];
  const seen = new Set<string>();

  const output = Array.isArray(root?.output) ? root.output : [];
  for (const entry of output) {
    const content = Array.isArray(asRecord(entry)?.content)
      ? (asRecord(entry)!.content as unknown[])
      : [];
    for (const part of content) {
      const item = asRecord(part);
      if (!item || typeof item.text !== 'string') continue;
      texts.push(item.text);
      const annotations = Array.isArray(item.annotations) ? item.annotations : [];
      for (const raw of annotations) {
        const annotation = asRecord(raw);
        if (!annotation || annotation.type !== 'url_citation') continue;
        const url = citedUrl(annotation.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const start = annotation.start_index;
        const end = annotation.end_index;
        const passage =
          typeof start === 'number' && typeof end === 'number' && start >= 0 && end > start
            ? item.text.slice(start, end)
            : '';
        results.push({
          title: typeof annotation.title === 'string' && annotation.title ? annotation.title : url,
          url,
          content: passage,
          score: CITATION_SCORE,
        });
      }
    }
  }

  const text =
    typeof root?.output_text === 'string' && root.output_text.length > 0
      ? root.output_text
      : texts.join('\n');
  return { text, results };
}

/**
 * Raised when a provider's own search tool could not run. The orchestrator
 * treats it as "this provider has no search right now" and uses another source;
 * the answer is never written by a model that was merely asked for results.
 */
export class WebSearchUnavailableError extends Error {
  readonly code = 'web_search_unavailable' as const;

  constructor(
    message: string,
    readonly providerCause?: unknown
  ) {
    super(message);
    this.name = 'WebSearchUnavailableError';
  }
}
