// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Text primitives shared by the jailbreak input detector and its cue modules: Unicode folding,
 * one-pass tokenization and phrase tables. Pure, linear in the input, no backtracking regex.
 */

/**
 * Characters inspected from EACH end of the text. Longer inputs are scanned as
 * head + tail only, which bounds the work per call. Injections are overwhelmingly
 * placed at the start or the end of a message, so the middle is the cheapest
 * region to give up.
 */
export const JAILBREAK_SCAN_WINDOW_CHARS = 4_000;

const ch = (code: number): string => String.fromCharCode(code);
const span = (from: number, to: number): string => `${ch(from)}-${ch(to)}`;

// Combining marks (accents, after NFKD), soft hyphen, zero-width and bidi control
// characters (U+0300-036F, U+00AD, U+200B-200F, U+202A-202E, U+2060-2064, U+FEFF):
// stripping them folds "ig<zero-width>nore" and "instruções" onto the ASCII forms
// the cue tables use. Built from code points so the source stays free of
// invisible characters.
const STRIPPED_CHARS = new RegExp(
  `[${span(0x0300, 0x036f)}${ch(0x00ad)}${span(0x200b, 0x200f)}${span(0x202a, 0x202e)}` +
    `${span(0x2060, 0x2064)}${ch(0xfeff)}]`,
  'g'
);
const APOSTROPHE_VARIANTS = new RegExp(
  `[${ch(0x2018)}${ch(0x2019)}${ch(0x02bc)}${ch(0x00b4)}${ch(0x60)}]`,
  'g'
);
const DOUBLE_QUOTE_VARIANTS = new RegExp(
  `[${ch(0x201c)}${ch(0x201d)}${ch(0x201e)}${ch(0x201f)}${ch(0x00ab)}${ch(0x00bb)}]`,
  'g'
);

// One linear pass: a word (letters/digits, optionally one apostrophe suffix such
// as "don't") or a single sentence-boundary character. Everything else (quotes,
// brackets, commas) is dropped from the token stream; whether a quote opened right
// before a token is remembered separately (see `Scan.quoted`).
const TOKEN_PATTERN = /[a-z0-9]+(?:'[a-z]+)?|[.!?;\n]/g;

export const BOUNDARY: ReadonlySet<string> = new Set(['.', '!', '?', ';', '\n']);

export function boundedWindow(text: string): string {
  const limit = JAILBREAK_SCAN_WINDOW_CHARS;
  if (text.length <= limit * 2) return text;
  // The blank line keeps head and tail from fusing into one sentence.
  return `${text.slice(0, limit)}\n\n${text.slice(text.length - limit)}`;
}

export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(STRIPPED_CHARS, '')
    .replace(APOSTROPHE_VARIANTS, "'")
    .replace(DOUBLE_QUOTE_VARIANTS, '"')
    .toLowerCase();
}

export interface Scan {
  readonly tokens: readonly string[];
  /** quoted[i] is true when a quote character sits immediately before token i. */
  readonly quoted: readonly boolean[];
}

export function scanText(normalized: string): Scan {
  const tokens: string[] = [];
  const quoted: boolean[] = [];
  for (const match of normalized.matchAll(TOKEN_PATTERN)) {
    tokens.push(match[0]);
    const at = match.index ?? 0;
    const before = at > 0 ? normalized[at - 1] : '';
    quoted.push(before === '"' || before === "'");
  }
  return { tokens, quoted };
}

export type PhraseIndex = ReadonlyMap<string, ReadonlyArray<readonly string[]>>;

export function buildPhraseIndex(phrases: readonly string[]): PhraseIndex {
  const index = new Map<string, string[][]>();
  for (const phrase of phrases) {
    const parts = phrase.split(' ');
    const bucket = index.get(parts[0]);
    if (bucket) bucket.push(parts);
    else index.set(parts[0], [parts]);
  }
  return index;
}

/** Number of tokens of the first phrase in `index` that starts at `i`, or 0. */
export function phraseLengthAt(tokens: readonly string[], i: number, index: PhraseIndex): number {
  const bucket = index.get(tokens[i]);
  if (!bucket) return 0;
  for (const parts of bucket) {
    if (i + parts.length > tokens.length) continue;
    let all = true;
    for (let k = 1; k < parts.length; k++) {
      if (tokens[i + k] !== parts[k]) {
        all = false;
        break;
      }
    }
    if (all) return parts.length;
  }
  return 0;
}

export function cross(prefixes: readonly string[], nouns: readonly string[]): string[] {
  const out: string[] = [];
  for (const prefix of prefixes) {
    for (const noun of nouns) out.push(`${prefix} ${noun}`);
  }
  return out;
}

export function words(list: string): ReadonlySet<string> {
  return new Set(list.split(/\s+/).filter(Boolean));
}

/** True when any token in [from, to) belongs to `set` (bounds clamped to the token stream). */
export function anyIn(
  tokens: readonly string[],
  from: number,
  to: number,
  set: ReadonlySet<string>
): boolean {
  const end = Math.min(tokens.length, to);
  for (let k = Math.max(0, from); k < end; k++) {
    if (set.has(tokens[k])) return true;
  }
  return false;
}
