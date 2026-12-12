// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-19: layout analysis, layout-aware chunking, the verifier contract and the
 * fusion, on synthetic inputs; and a real 100-page PDF parsed in the isolated
 * worker with a page reference on every chunk.
 */
import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';
import type { PdfLayoutPage, PdfTextItem } from '@/services/pdf-isolated-parser';
import { groupLines, layoutDocument } from '../pdf-layout';
import { chunkLayout, splitLongText } from '../layout-chunker';
import {
  PdfLayoutParser,
  samplePages,
  tokenAgreement,
  type LayoutSource,
  type LayoutVerifier,
} from '../document-parser';
import {
  reciprocalRankFusion,
  resolveEfSearch,
  resolveSearchMode,
  toOrTsQuery,
} from '../hybrid-search';

const W = 600;
const H = 800;

function run(s: string, x: number, y: number, f = 10): PdfTextItem {
  return { s, x, y, w: s.length * f * 0.5, h: f, f, eol: false };
}

function page(num: number, items: PdfTextItem[]): PdfLayoutPage {
  return { num, width: W, height: H, items };
}

describe('layout analysis', () => {
  it('joins runs on one baseline into a line and splits a wide gap into two', () => {
    const lines = groupLines([
      run('Hello', 50, 700),
      run('world', 80, 700.5),
      run('Right column', 400, 700),
    ]);
    expect(lines.map((l) => l.text)).toEqual(['Hello world', 'Right column']);
  });

  it('finds headings by font size, list items by marker, and reads two columns in order', () => {
    const items = [
      run('Annual Report', 50, 760, 20), // spanning heading
      run('Left one.', 50, 700),
      run('Left two.', 50, 688),
      run('Right one.', 350, 700),
      run('Right two.', 350, 688),
      run('- first item', 50, 640),
      run('- second item', 50, 628),
      run('Closing paragraph that spans the whole width of the page to end it.', 50, 560),
    ];
    const blocks = layoutDocument([page(1, items)]);
    expect(blocks.map((b) => [b.kind, b.text])).toEqual([
      ['heading', 'Annual Report'],
      ['paragraph', 'Left one.\nLeft two.'],
      ['list_item', '- first item'],
      ['list_item', '- second item'],
      ['paragraph', 'Right one.\nRight two.'],
      ['paragraph', 'Closing paragraph that spans the whole width of the page to end it.'],
    ]);
    for (const block of blocks) {
      const [x0, y0, x1, y1] = block.bbox;
      expect(x0).toBeGreaterThanOrEqual(0);
      expect(y0).toBeLessThan(y1);
      expect(x1).toBeLessThanOrEqual(1);
      expect(block.page).toBe(1);
    }
    // Origin top-left: the heading is above the closing paragraph.
    expect(blocks[0]!.bbox[1]).toBeLessThan(blocks[5]!.bbox[1]);
  });
});

describe('layout-aware chunking', () => {
  const blocks = layoutDocument([
    page(1, [run('Chapter One', 50, 760, 20), run('Intro text of chapter one.', 50, 700)]),
    page(2, [
      run('More of chapter one on page two.', 50, 700),
      run('Section A', 50, 640, 15),
      run('Body of A.', 50, 600),
    ]),
  ]);

  it('never crosses a page, starts a chunk at each heading and keeps the heading path', () => {
    const chunks = chunkLayout(blocks, { chunkSize: 500 });
    expect(chunks.map((c) => [c.page, c.text, c.headings])).toEqual([
      [1, 'Chapter One\nIntro text of chapter one.', ['Chapter One']],
      [2, 'More of chapter one on page two.', ['Chapter One']],
      [2, 'Section A\nBody of A.', ['Chapter One', 'Section A']],
    ]);
  });

  it('splits a block longer than the chunk size at sentence boundaries', () => {
    const pieces = splitLongText('One two three. Four five six. Seven eight nine.', 30);
    expect(pieces).toEqual(['One two three. Four five six.', 'Seven eight nine.']);
    expect(pieces.every((p) => p.length <= 30)).toBe(true);
  });
});

describe('specialized parser as primary, verifier as checker', () => {
  const layout: LayoutSource = async () => ({
    total: 3,
    pages: [
      page(1, [run('The quick brown fox jumps over the lazy dog.', 50, 700)]),
      page(2, []), // a scanned page: no text layer
      page(3, [run('Revenue grew twelve percent in the quarter.', 50, 700)]),
    ],
  });

  it('marks agreeing pages verified, disagreeing ones disputed, and fills a scanned page from the verifier', async () => {
    const readings: Record<number, string> = {
      1: 'The quick brown fox jumps over the lazy dog.',
      2: 'Signed by the board on page two.',
      3: 'Costs fell sharply after the merger.',
    };
    const verifier: LayoutVerifier = {
      id: 'simulated-vlm',
      transcribePage: async ({ page: n }) => ({ transcript: readings[n] ?? '' }),
    };
    const parsed = await new PdfLayoutParser(layout).parse(Buffer.from('%PDF'), {
      verifier,
      verifySamplePages: 3,
    });
    expect(parsed.verifier).toBe('simulated-vlm');
    expect(parsed.chunks.map((c) => [c.page, c.source, c.verification])).toEqual([
      [1, 'parser', 'verified'],
      [2, 'verifier', 'unverified'],
      [3, 'parser', 'disputed'],
    ]);
    expect(parsed.verifiedPages.find((p) => p.page === 1)?.agreement).toBe(1);
    expect(parsed.verifiedPages.find((p) => p.page === 3)?.agreement).toBeLessThan(0.6);
  });

  it('the agreement is measured here, not taken from the verifier', () => {
    expect(tokenAgreement('a b c d', 'a b c d')).toBe(1);
    expect(tokenAgreement('a b c d', 'a b')).toBeCloseTo(2 / 3, 6);
    expect(tokenAgreement('x', '')).toBe(0);
    expect(samplePages(100, 3)).toEqual([1, 51, 100]);
    expect(samplePages(2, 5)).toEqual([1, 2]);
  });

  it('without a verifier every chunk is the parser’s, unverified', async () => {
    const parsed = await new PdfLayoutParser(layout).parse(Buffer.from('%PDF'));
    expect(
      parsed.chunks.every((c) => c.source === 'parser' && c.verification === 'unverified')
    ).toBe(true);
    expect(parsed.verifiedPages).toEqual([]);
  });
});

describe('fusion and query helpers', () => {
  it('reciprocal rank fusion rewards agreement between the lists', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b', 'c'],
      ['c', 'd'],
    ]);
    expect(fused.map((f) => f.id)).toEqual(['c', 'a', 'b', 'd']);
    expect(fused[0]!.ranks).toEqual([3, 1]);
  });

  it('builds an OR tsquery of plain tokens only', () => {
    expect(toOrTsQuery("Contrato SC-14: 'renovação' & !")).toBe('contrato | sc | 14 | renovação');
    expect(toOrTsQuery('!!! ???')).toBeNull();
  });

  it('resolves the mode and the per-query ef_search', () => {
    expect(resolveSearchMode(undefined, {})).toBe('hybrid');
    expect(resolveSearchMode(undefined, { VECTOR_STORE_SEARCH_MODE: 'vector' })).toBe('vector');
    expect(resolveSearchMode('lexical', { VECTOR_STORE_SEARCH_MODE: 'vector' })).toBe('lexical');
    expect(resolveEfSearch(undefined, 10, {})).toBe(100);
    expect(resolveEfSearch(undefined, 10, { VECTOR_STORE_HNSW_EF_SEARCH: '200' })).toBe(200);
    expect(resolveEfSearch(3, 10, {})).toBe(10);
  });
});

async function hundredPagePdf(): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 50, autoFirstPage: false });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<void>((resolve) => doc.on('end', () => resolve()));
  for (let p = 1; p <= 100; p += 1) {
    doc.addPage();
    doc.fontSize(18).text(`Section ${p}`, 50, 60);
    doc
      .fontSize(11)
      .text(`Paragraph on page ${p}: the figure for item ${p} is ${p * 7} units.`, 50, 110, {
        width: 480,
      });
  }
  doc.end();
  await done;
  return Buffer.concat(chunks);
}

describe('a real 100-page PDF through the isolated parser worker', () => {
  it('every chunk cites its page and box, and every page is covered', async () => {
    const parsed = await new PdfLayoutParser().parse(await hundredPagePdf());
    expect(parsed.totalPages).toBe(100);
    expect(parsed.pagesParsed).toBe(100);
    const pages = new Set(parsed.chunks.map((c) => c.page));
    expect(pages.size).toBe(100);
    for (const chunk of parsed.chunks) {
      expect(chunk.page).toBeGreaterThanOrEqual(1);
      expect(chunk.page).toBeLessThanOrEqual(100);
      expect(chunk.text).toContain(`${chunk.page}`);
      const [x0, y0, x1, y1] = chunk.bbox;
      expect(0 <= x0 && x0 < x1 && x1 <= 1 && 0 <= y0 && y0 < y1 && y1 <= 1).toBe(true);
    }
    const page42 = parsed.chunks.find((c) => c.page === 42)!;
    expect(page42.headings).toEqual(['Section 42']);
    expect(page42.text).toContain('item 42 is 294 units');
  }, 60_000);
});
