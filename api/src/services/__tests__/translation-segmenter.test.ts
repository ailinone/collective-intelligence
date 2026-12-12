// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-29: the text is cut into segments the engine can hold and put back in
 * order, with the original layout, and nothing is lost on the way.
 */
import { describe, expect, it } from 'vitest';
import { reassembleTranslation, segmentForTranslation } from '../translation-segmenter';

const identity = (segments: string[]): string[] => segments;

function roundTrip(text: string, max: number): string {
  const segmented = segmentForTranslation(text, max);
  return reassembleTranslation(segmented, identity(segmented.segments));
}

const PARAGRAPH =
  'The gateway routes every request to the best model. Dr. Silva reviewed the results, ' +
  'and the numbers (3.14 on average) were stable! Did anything fail? No. ';

describe('segmentForTranslation', () => {
  it('keeps a short text as a single segment', () => {
    const s = segmentForTranslation('Hello, world.', 200);
    expect(s.segments).toEqual(['Hello, world.']);
  });

  it('is lossless: reassembling the untouched segments gives the input back byte for byte', () => {
    const inputs = [
      '',
      '   ',
      'one',
      '  indented line\n\n\tsecond\r\nthird line  \r\n\r\nlast',
      PARAGRAPH.repeat(30),
      `${PARAGRAPH.repeat(5)}\n\n${PARAGRAPH.repeat(5)}\n`,
      '日本語の文章です。これは二番目の文です。'.repeat(40),
      'x'.repeat(1000),
      `${'😀'.repeat(300)} tail`,
      'Linha com acentuação: ação, coração, não. '.repeat(20),
    ];
    for (const input of inputs) {
      for (const max of [40, 80, 200]) {
        expect(roundTrip(input, max)).toBe(input);
      }
    }
  });

  it('never sends a segment above the limit and never an empty one', () => {
    const inputs = [
      PARAGRAPH.repeat(40),
      '日本語の文章です。'.repeat(100),
      'word '.repeat(400),
      `${'a'.repeat(500)}.`,
      '😀'.repeat(500),
    ];
    for (const input of inputs) {
      const { segments } = segmentForTranslation(input, 120);
      expect(segments.length).toBeGreaterThan(0);
      for (const segment of segments) {
        expect(segment.length).toBeLessThanOrEqual(120);
        expect(segment.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it('cuts at sentence ends and does not cut at abbreviations or decimals', () => {
    const { segments } = segmentForTranslation(PARAGRAPH, 90);
    expect(segments.every((s) => !s.endsWith('Dr.'))).toBe(true);
    expect(segments.join(' ')).toContain('Dr. Silva');
    expect(segments.join(' ')).toContain('3.14');
    // Each segment but the last ends on a sentence terminator.
    for (const segment of segments.slice(0, -1)) {
      expect(segment).toMatch(/[.!?)]$/);
    }
  });

  it('does not split a surrogate pair when it has to cut a run without spaces', () => {
    const { segments } = segmentForTranslation('😀'.repeat(200), 41);
    for (const segment of segments) {
      expect(segment).toBe(segment.toWellFormed());
    }
    expect(segments.join('')).toBe('😀'.repeat(200));
  });

  it('keeps line breaks, blank lines and indentation out of the text sent to the engine', () => {
    const input = '    First line.\n\n\tSecond line.\r\nThird line.   \n';
    const segmented = segmentForTranslation(input, 200);
    expect(segmented.segments).toEqual(['First line.', 'Second line.', 'Third line.']);
    const translated = segmented.segments.map((s) => s.toUpperCase());
    expect(reassembleTranslation(segmented, translated)).toBe(
      '    FIRST LINE.\n\n\tSECOND LINE.\r\nTHIRD LINE.   \n'
    );
  });

  it('leaves fenced code blocks untouched and out of the segments', () => {
    const input = 'Before the code.\n```ts\nconst x = 1; // keep\n```\nAfter the code.';
    const segmented = segmentForTranslation(input, 200);
    expect(segmented.segments).toEqual(['Before the code.', 'After the code.']);
    const out = reassembleTranslation(
      segmented,
      segmented.segments.map((s) => `<${s}>`)
    );
    expect(out).toBe('<Before the code.>\n```ts\nconst x = 1; // keep\n```\n<After the code.>');
  });

  it('treats an unclosed fence as ordinary text', () => {
    const segmented = segmentForTranslation('Intro.\n```\nStill prose here.', 200);
    expect(segmented.segments).toContain('Still prose here.');
  });

  it('reassembles translations in the order of the segments', () => {
    const input = `${PARAGRAPH}\n${PARAGRAPH}`;
    const segmented = segmentForTranslation(input, 100);
    const tagged = segmented.segments.map((_, i) => `[${i}]`);
    const out = reassembleTranslation(segmented, tagged);
    const indexes = [...out.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
    expect(indexes).toEqual(tagged.map((_, i) => i));
  });

  it('refuses to reassemble with the wrong number of translations', () => {
    const segmented = segmentForTranslation('One. Two. Three. '.repeat(10), 40);
    expect(segmented.segments.length).toBeGreaterThan(1);
    expect(() => reassembleTranslation(segmented, ['only one'])).toThrow(/Expected/);
  });
});
