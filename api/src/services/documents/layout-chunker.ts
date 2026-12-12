// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Layout-aware chunking (R3-19): blocks in reading order -> retrieval chunks
 * that each carry the page they come from, the box that encloses them and the
 * section headings above them.
 *
 * Rules:
 *  - a chunk never crosses a page, so every chunk cites exactly one page;
 *  - a heading closes the running chunk and opens the next one, so a chunk
 *    starts at a section boundary and its heading travels with it;
 *  - blocks are packed up to `chunkSize` characters; a block longer than that
 *    is split at sentence boundaries (or by window when a sentence is longer),
 *    each piece keeping the block's box;
 *  - the heading path (outer to inner section) is kept per chunk.
 */

import type { LayoutBlock, LayoutBlockKind, NormalizedBox } from './pdf-layout';

export interface LayoutChunk {
  text: string;
  page: number;
  bbox: NormalizedBox;
  headings: string[];
  kinds: LayoutBlockKind[];
}

export interface LayoutChunkOptions {
  chunkSize?: number;
  maxChunks?: number;
}

const DEFAULT_CHUNK_SIZE = 1_000;

function unionBox(a: NormalizedBox, b: NormalizedBox): NormalizedBox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** Split text longer than `size` at sentence ends, falling back to a fixed window. */
export function splitLongText(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const sentences = text.match(/[^.!?\n]+(?:[.!?]+|\n|$)/g) ?? [text];
  const pieces: string[] = [];
  let current = '';
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.length > size) {
      if (current) pieces.push(current);
      current = '';
      for (let i = 0; i < sentence.length; i += size) pieces.push(sentence.slice(i, i + size));
      continue;
    }
    if (current && current.length + 1 + sentence.length > size) {
      pieces.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

interface Pending {
  parts: string[];
  page: number;
  bbox: NormalizedBox;
  headings: string[];
  kinds: LayoutBlockKind[];
  length: number;
}

/** The heading path after `heading`: deeper (smaller) headings replace those at its level or below. */
function nextHeadingPath(
  path: Array<{ text: string; size: number }>,
  heading: LayoutBlock
): Array<{ text: string; size: number }> {
  const kept = path.filter((entry) => entry.size > heading.fontSize + 0.5);
  return [...kept, { text: heading.text.replace(/\s+/g, ' ').trim(), size: heading.fontSize }];
}

export function chunkLayout(
  blocks: LayoutBlock[],
  options: LayoutChunkOptions = {}
): LayoutChunk[] {
  const size = Math.max(50, options.chunkSize ?? DEFAULT_CHUNK_SIZE);
  const maxChunks = Math.max(1, options.maxChunks ?? 1_000);
  const chunks: LayoutChunk[] = [];
  let path: Array<{ text: string; size: number }> = [];
  let pending: Pending | null = null;

  const flush = () => {
    if (pending && pending.parts.length > 0 && chunks.length < maxChunks) {
      chunks.push({
        text: pending.parts.join('\n'),
        page: pending.page,
        bbox: pending.bbox,
        headings: pending.headings,
        kinds: [...new Set(pending.kinds)],
      });
    }
    pending = null;
  };

  for (const block of blocks) {
    if (chunks.length >= maxChunks) break;
    if (block.kind === 'heading') {
      flush();
      path = nextHeadingPath(path, block);
    }
    for (const piece of splitLongText(block.text, size)) {
      const current: Pending | null = pending;
      const fits =
        current !== null &&
        current.page === block.page &&
        current.length + 1 + piece.length <= size;
      if (!fits) {
        flush();
        pending = {
          parts: [],
          page: block.page,
          bbox: block.bbox,
          headings: path.map((entry) => entry.text),
          kinds: [],
          length: 0,
        };
      }
      const target = pending!;
      target.parts.push(piece);
      target.kinds.push(block.kind);
      target.bbox = target.parts.length === 1 ? block.bbox : unionBox(target.bbox, block.bbox);
      target.length += piece.length + (target.parts.length > 1 ? 1 : 0);
    }
  }
  flush();
  return chunks;
}
