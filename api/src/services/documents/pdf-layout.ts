// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Layout analysis of a PDF page from its positioned text runs (R3-19).
 *
 * Input: the runs `getLayout` extracts in the isolated parser worker (text,
 * baseline origin, width, height, font size, in PDF user space). Output:
 * blocks in reading order, each with its page, its bounding box and a kind.
 *
 *   runs -> lines     runs on the same baseline (within half a font size) form a
 *                     line; a horizontal gap wider than three font sizes splits it,
 *                     so two columns never fuse into one line;
 *   lines -> blocks   consecutive lines of the same style whose vertical gap is
 *                     at most 1.6 line heights, and that overlap horizontally;
 *   kinds             `heading` when the font is at least 1.25 times the body
 *                     size of the document, `list_item` when the block starts
 *                     with a bullet or an enumerator, otherwise `paragraph`;
 *   reading order     top to bottom; blocks that sit wholly in the left or the
 *                     right half are read column by column between the blocks
 *                     that span the page.
 *
 * Bounding boxes are normalized to the page: `[x0, y0, x1, y1]` in [0, 1] with
 * the origin at the TOP-LEFT corner (the convention of image coordinates, so a
 * client can draw the box over a rendered page). Pure and deterministic.
 */

import type { PdfLayoutPage, PdfTextItem } from '@/services/pdf-isolated-parser';

export type LayoutBlockKind = 'heading' | 'paragraph' | 'list_item';

/** `[x0, y0, x1, y1]`, page-normalized, origin top-left. */
export type NormalizedBox = [number, number, number, number];

export interface LayoutBlock {
  page: number;
  kind: LayoutBlockKind;
  text: string;
  bbox: NormalizedBox;
  /** Dominant font size of the block, in points. */
  fontSize: number;
}

interface Line {
  text: string;
  x0: number;
  x1: number;
  /** Baseline (PDF space, grows upward). */
  baseline: number;
  top: number;
  bottom: number;
  fontSize: number;
}

interface RawBlock {
  lines: Line[];
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  fontSize: number;
}

const LIST_MARKER = /^\s*(?:[•●▪◦‣\-–*]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/i;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function round4(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;
}

function lineFrom(items: PdfTextItem[]): Line {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  let text = '';
  let previousEnd = Number.NEGATIVE_INFINITY;
  for (const item of sorted) {
    const gap = item.x - previousEnd;
    const needsSpace =
      text.length > 0 && !/\s$/.test(text) && !/^\s/.test(item.s) && gap > item.f * 0.15;
    text += (needsSpace ? ' ' : '') + item.s;
    previousEnd = item.x + item.w;
  }
  const fontSize = median(sorted.map((i) => i.f));
  const baseline = median(sorted.map((i) => i.y));
  return {
    text: text.replace(/\s+/g, ' ').trim(),
    x0: Math.min(...sorted.map((i) => i.x)),
    x1: Math.max(...sorted.map((i) => i.x + i.w)),
    baseline,
    top: Math.max(...sorted.map((i) => i.y + (i.h || i.f))),
    bottom: baseline - fontSize * 0.25,
    fontSize,
  };
}

/** Runs of one page grouped into lines, a wide horizontal gap splitting a line in two. */
export function groupLines(items: PdfTextItem[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: PdfTextItem[][] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    const anchor = row?.[0];
    if (row && anchor && Math.abs(anchor.y - item.y) <= 0.5 * Math.max(anchor.f, item.f, 1)) {
      row.push(item);
    } else {
      rows.push([item]);
    }
  }
  const lines: Line[] = [];
  for (const row of rows) {
    const byX = [...row].sort((a, b) => a.x - b.x);
    let segment: PdfTextItem[] = [];
    for (const item of byX) {
      const last = segment[segment.length - 1];
      if (last && item.x - (last.x + last.w) > 3 * Math.max(last.f, item.f, 1)) {
        lines.push(lineFrom(segment));
        segment = [];
      }
      segment.push(item);
    }
    if (segment.length > 0) lines.push(lineFrom(segment));
  }
  return lines.filter((line) => line.text.length > 0);
}

function sameBlock(block: RawBlock, line: Line, bodySize: number): boolean {
  const last = block.lines[block.lines.length - 1]!;
  const isHeading = (size: number) => size >= bodySize * 1.25;
  if (isHeading(block.fontSize) !== isHeading(line.fontSize)) return false;
  if (Math.abs(block.fontSize - line.fontSize) > Math.max(1, block.fontSize * 0.15)) return false;
  const gap = last.baseline - line.baseline;
  if (gap <= 0 || gap > 1.6 * Math.max(last.fontSize, line.fontSize) * 1.2) return false;
  // A new list item starts its own block.
  if (LIST_MARKER.test(line.text)) return false;
  const overlap = Math.min(block.x1, line.x1) - Math.max(block.x0, line.x0);
  return overlap > 0;
}

function toBlocks(lines: Line[], bodySize: number): RawBlock[] {
  const blocks: RawBlock[] = [];
  // Lines arrive top to bottom per column segment; sort so the grouping sees neighbours.
  const ordered = [...lines].sort((a, b) => b.baseline - a.baseline || a.x0 - b.x0);
  for (const line of ordered) {
    const host = blocks.find(
      (block) =>
        block.lines.length > 0 && sameBlock(block, line, bodySize) && !blockClosed(block, line)
    );
    if (host) {
      host.lines.push(line);
      host.x0 = Math.min(host.x0, line.x0);
      host.x1 = Math.max(host.x1, line.x1);
      host.bottom = Math.min(host.bottom, line.bottom);
    } else {
      blocks.push({
        lines: [line],
        x0: line.x0,
        x1: line.x1,
        top: line.top,
        bottom: line.bottom,
        fontSize: line.fontSize,
      });
    }
  }
  return blocks;
}

/** A block only grows downward from its own last line (never skips a line of another block). */
function blockClosed(block: RawBlock, line: Line): boolean {
  const last = block.lines[block.lines.length - 1]!;
  return line.baseline >= last.baseline;
}

function kindOf(block: RawBlock, bodySize: number): LayoutBlockKind {
  if (block.fontSize >= bodySize * 1.25 && block.lines.length <= 3) return 'heading';
  return LIST_MARKER.test(block.lines[0]!.text) ? 'list_item' : 'paragraph';
}

/** Reading order: spanning blocks separate bands; inside a band, the left column, then the right. */
function readingOrder(blocks: RawBlock[], pageWidth: number): RawBlock[] {
  const byTop = [...blocks].sort((a, b) => b.top - a.top || a.x0 - b.x0);
  const side = (b: RawBlock): 'left' | 'right' | 'span' =>
    b.x1 <= pageWidth * 0.55 ? 'left' : b.x0 >= pageWidth * 0.45 ? 'right' : 'span';
  const ordered: RawBlock[] = [];
  let band: RawBlock[] = [];
  const flush = () => {
    ordered.push(
      ...band.filter((b) => side(b) === 'left'),
      ...band.filter((b) => side(b) === 'right')
    );
    band = [];
  };
  for (const block of byTop) {
    if (side(block) === 'span') {
      flush();
      ordered.push(block);
    } else {
      band.push(block);
    }
  }
  flush();
  return ordered;
}

/** The body font size of a document: the median size, weighted by characters. */
function bodyFontSize(pages: PdfLayoutPage[]): number {
  const sizes: number[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      const weight = Math.min(200, Math.max(1, item.s.trim().length));
      for (let i = 0; i < weight; i += 1) sizes.push(item.f);
    }
  }
  return median(sizes) || 10;
}

function layoutPage(page: PdfLayoutPage, bodySize: number): LayoutBlock[] {
  const width = page.width > 0 ? page.width : 1;
  const height = page.height > 0 ? page.height : 1;
  const blocks = readingOrder(toBlocks(groupLines(page.items), bodySize), width);
  return blocks.map((block) => ({
    page: page.num,
    kind: kindOf(block, bodySize),
    text: block.lines.map((line) => line.text).join('\n'),
    bbox: [
      round4(block.x0 / width),
      round4((height - block.top) / height),
      round4(block.x1 / width),
      round4((height - block.bottom) / height),
    ],
    fontSize: Math.round(block.fontSize * 100) / 100,
  }));
}

/** Every page of a document laid out, in reading order. */
export function layoutDocument(pages: PdfLayoutPage[]): LayoutBlock[] {
  const bodySize = bodyFontSize(pages);
  return pages.flatMap((page) => layoutPage(page, bodySize));
}
