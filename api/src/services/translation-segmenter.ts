// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Segmentation of text for the translation engines.
 *
 * The NLLB sidecar tokenizes with `truncation=True` and decodes at most 256
 * tokens, so a long input comes back as a partial translation with HTTP 200.
 * The service therefore cuts the input into segments the engine can hold,
 * translates them, and puts them back in order.
 *
 * Properties that callers and tests rely on:
 *
 *   - Lossless: `reassembleTranslation(s, s.segments)` returns the input byte
 *     for byte (line endings, indentation, blank lines, tabs, trailing spaces).
 *   - Only the text between the gaps is sent to the engine; whitespace between
 *     segments never is, so the layout of the original survives the translation.
 *   - Fenced code blocks (``` or ~~~) are kept verbatim and not translated.
 *   - A text that fits in `maxChars` on a line is one segment (no splitting for
 *     short inputs).
 *   - Cuts prefer sentence ends, then clauses, then words, then (for runs with no
 *     spaces, such as CJK) a hard cut that never splits a surrogate pair.
 */

export type TextPart =
  { type: 'gap'; text: string } | { type: 'segment'; text: string; index: number };

export interface SegmentedText {
  /** Everything of the input, in order: gaps are kept verbatim, segments get translated. */
  parts: TextPart[];
  /** The segments to translate, in order of appearance. */
  segments: string[];
}

interface Unit {
  text: string;
  /** Whitespace that followed the unit in the input (may be empty). */
  gap: string;
}

const MIN_SEGMENT_CHARS = 40;
const CLOSERS = new Set(['"', "'", '”', '’', ')', ']', '»', '」', '』', '）', '】']);
const LATIN_TERMINATORS = new Set(['.', '!', '?', '…']);
const CJK_TERMINATORS = new Set(['。', '！', '？', '｡']);
const CLAUSE_LATIN = new Set([',', ';', ':']);
const CLAUSE_CJK = new Set(['，', '、', '；', '：']);
const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'sra',
  'srta',
  'jr',
  'st',
  'vs',
  'etc',
  'inc',
  'ltd',
  'no',
  'fig',
  'cf',
  'eg',
  'ie',
  'vol',
  'dept',
  'approx',
]);

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function precedingWord(text: string, end: number): string {
  let start = end;
  while (start > 0 && /[\p{L}\p{N}]/u.test(text[start - 1])) start -= 1;
  return text.slice(start, end);
}

function consumeWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && isWhitespace(text[i])) i += 1;
  return i;
}

/** Sentences of a single line, each with the whitespace that followed it. */
function splitSentences(line: string): Unit[] {
  const units: Unit[] = [];
  const n = line.length;
  let start = 0;
  let i = 0;
  while (i < n) {
    const ch = line[i];
    const isLatin = LATIN_TERMINATORS.has(ch);
    const isCjk = CJK_TERMINATORS.has(ch);
    if (!isLatin && !isCjk) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < n && (LATIN_TERMINATORS.has(line[j]) || CJK_TERMINATORS.has(line[j]))) j += 1;
    while (j < n && CLOSERS.has(line[j])) j += 1;
    const followedBySpace = j >= n || isWhitespace(line[j]);
    let boundary = isCjk ? true : followedBySpace;
    if (boundary && ch === '.' && i + 1 === j) {
      const word = precedingWord(line, i);
      // "Dr. Silva", "e.g. this", "U. S." are not sentence ends.
      if (word.length === 1 || ABBREVIATIONS.has(word.toLowerCase())) boundary = false;
    }
    if (!boundary) {
      i = j;
      continue;
    }
    const gapEnd = consumeWhitespace(line, j);
    units.push({ text: line.slice(start, j), gap: line.slice(j, gapEnd) });
    start = gapEnd;
    i = gapEnd;
  }
  if (start < n) units.push({ text: line.slice(start), gap: '' });
  return units;
}

function splitClauses(text: string): Unit[] {
  const units: Unit[] = [];
  const n = text.length;
  let start = 0;
  for (let i = 0; i < n; i += 1) {
    const ch = text[i];
    const latin = CLAUSE_LATIN.has(ch) && (i + 1 >= n || isWhitespace(text[i + 1]));
    const cjk = CLAUSE_CJK.has(ch);
    if (!latin && !cjk) continue;
    const gapEnd = consumeWhitespace(text, i + 1);
    units.push({ text: text.slice(start, i + 1), gap: text.slice(i + 1, gapEnd) });
    start = gapEnd;
    i = gapEnd - 1;
  }
  if (start < n) units.push({ text: text.slice(start), gap: '' });
  return units;
}

function splitWords(text: string): Unit[] {
  const units: Unit[] = [];
  const re = /(\S+)(\s*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) units.push({ text: m[1], gap: m[2] });
  return units;
}

function hardSplit(text: string, max: number): Unit[] {
  const units: Unit[] = [];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + max);
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    units.push({ text: text.slice(pos, end), gap: '' });
    pos = end;
  }
  return units;
}

/** Pieces of an over-long unit, each at most `max`, the last one carrying the unit's gap. */
function refine(unit: Unit, max: number, level: 'clause' | 'word' | 'hard'): Unit[] {
  const pieces =
    level === 'clause'
      ? splitClauses(unit.text)
      : level === 'word'
        ? splitWords(unit.text)
        : hardSplit(unit.text, max);
  const next = level === 'clause' ? 'word' : 'hard';
  const packed =
    level === 'hard' ? pieces : pack(pieces, max, (u) => refine(u, max, next as 'word' | 'hard'));
  if (packed.length === 0) return [unit];
  packed[packed.length - 1] = { text: packed[packed.length - 1].text, gap: unit.gap };
  return packed;
}

/** Greedy packing of consecutive units into chunks of at most `max`, keeping inner gaps. */
function pack(units: Unit[], max: number, split: (u: Unit) => Unit[]): Unit[] {
  const out: Unit[] = [];
  let cur: Unit | null = null;
  for (const unit of units) {
    const pieces = unit.text.length > max ? split(unit) : [unit];
    for (const piece of pieces) {
      if (cur === null) {
        cur = { text: piece.text, gap: piece.gap };
      } else if (cur.text.length + cur.gap.length + piece.text.length <= max) {
        cur = { text: cur.text + cur.gap + piece.text, gap: piece.gap };
      } else {
        out.push(cur);
        cur = { text: piece.text, gap: piece.gap };
      }
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

function splitLine(core: string, max: number): Unit[] {
  if (core.length <= max) return [{ text: core, gap: '' }];
  return pack(splitSentences(core), max, (u) => refine(u, max, 'clause'));
}

/** Lines that sit inside a closed ``` / ~~~ fence, fence lines included. */
function fencedLineIndexes(lines: string[]): Set<number> {
  const fences: number[] = [];
  lines.forEach((line, i) => {
    if (/^\s{0,3}(```|~~~)/.test(line)) fences.push(i);
  });
  const inside = new Set<number>();
  for (let k = 0; k + 1 < fences.length; k += 2) {
    for (let i = fences[k]; i <= fences[k + 1]; i += 1) inside.add(i);
  }
  return inside;
}

export function segmentForTranslation(text: string, maxChars: number): SegmentedText {
  const max = Math.max(MIN_SEGMENT_CHARS, Math.floor(maxChars));
  const pieces = text.split(/(\r\n|\n|\r)/);
  const contentLines: string[] = [];
  for (let i = 0; i < pieces.length; i += 2) contentLines.push(pieces[i]);
  const fenced = fencedLineIndexes(contentLines);

  const parts: TextPart[] = [];
  const segments: string[] = [];
  const pushGap = (gap: string): void => {
    if (gap.length === 0) return;
    const last = parts[parts.length - 1];
    if (last && last.type === 'gap') last.text += gap;
    else parts.push({ type: 'gap', text: gap });
  };

  contentLines.forEach((line, lineIndex) => {
    const separator = pieces[lineIndex * 2 + 1] ?? '';
    const trimmed = line.trim();
    if (trimmed.length === 0 || fenced.has(lineIndex)) {
      pushGap(line);
    } else {
      const lead = line.length - line.trimStart().length;
      const tail = line.length - line.trimEnd().length;
      pushGap(line.slice(0, lead));
      const core = line.slice(lead, line.length - tail);
      for (const unit of splitLine(core, max)) {
        parts.push({ type: 'segment', text: unit.text, index: segments.length });
        segments.push(unit.text);
        pushGap(unit.gap);
      }
      pushGap(line.slice(line.length - tail));
    }
    pushGap(separator);
  });

  return { parts, segments };
}

/** Put translated segments back between the original gaps, in order. */
export function reassembleTranslation(
  segmented: SegmentedText,
  translations: readonly string[]
): string {
  if (translations.length !== segmented.segments.length) {
    throw new Error(
      `Expected ${segmented.segments.length} translated segments, received ${translations.length}`
    );
  }
  return segmented.parts
    .map((part) => (part.type === 'gap' ? part.text : translations[part.index]))
    .join('');
}
