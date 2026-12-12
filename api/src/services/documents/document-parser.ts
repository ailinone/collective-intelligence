// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Document parsing for ingestion (R3-19): a specialized parser is the primary
 * source of text and layout; a vision-language model, when configured, is the
 * verifier, never the primary.
 *
 *   PRIMARY   `PdfLayoutParser`: the positioned text runs of the PDF, read in
 *             the isolated parser worker (`pdf-isolated-parser.ts`, lot
 *             `safety`), laid out into blocks and chunked with page and box.
 *   VERIFIER  `LayoutVerifier` (optional): reads a sample of pages and returns
 *             its own transcript. The AGREEMENT is computed here (token F1
 *             between the transcript and the parsed text of the page), never
 *             taken from the verifier. Outcomes per verified page:
 *               - agreement >= threshold  chunks marked `verified`;
 *               - agreement <  threshold  chunks marked `disputed` (kept, so
 *                                         retrieval still works, and flagged);
 *               - the parser found no text (a scanned page) and the verifier
 *                 did: the verifier's transcript becomes the page's chunk,
 *                 marked `source: 'verifier'`.
 *
 * The verifier is an interface the caller injects: no client for a vision
 * model is wired here, so ingestion runs the parser alone until one is.
 */

import {
  openPdfSession,
  resolvePdfMaxPages,
  type PdfLayoutPage,
} from '@/services/pdf-isolated-parser';
import { layoutDocument } from './pdf-layout';
import { chunkLayout, type LayoutChunk, type LayoutChunkOptions } from './layout-chunker';

type ChunkVerification = 'verified' | 'disputed' | 'unverified';

interface ParsedChunk extends LayoutChunk {
  source: 'parser' | 'verifier';
  verification: ChunkVerification;
}

interface ParsedDocument {
  parser: string;
  verifier?: string;
  totalPages: number;
  pagesParsed: number;
  chunks: ParsedChunk[];
  /** Per verified page: the agreement measured between parser and verifier. */
  verifiedPages: Array<{ page: number; agreement: number }>;
}

export interface LayoutVerifier {
  readonly id: string;
  /** The verifier's own reading of one page. Throwing skips the page. */
  transcribePage(input: {
    page: number;
    parsedText: string;
    document: Buffer;
  }): Promise<{ transcript: string }>;
}

interface DocumentParseOptions extends LayoutChunkOptions {
  maxPages?: number;
  verifier?: LayoutVerifier;
  /** Pages the verifier reads, spread over the document (default 3). */
  verifySamplePages?: number;
  /** Below this token F1 a page is disputed (default 0.6). */
  minAgreement?: number;
}

/** Source of positioned text runs; the PDF parser worker in production, a stub in tests. */
export interface LayoutSource {
  (document: Buffer, maxPages: number): Promise<{ total: number; pages: PdfLayoutPage[] }>;
}

const isolatedPdfLayoutSource: LayoutSource = async (document, maxPages) => {
  const session = await openPdfSession(document);
  try {
    return await session.getLayout({ maxPages });
  } finally {
    await session.destroy();
  }
};

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Token-level F1 between two readings of the same page, in [0, 1]. */
export function tokenAgreement(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  if (left.length === 0 && right.length === 0) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
  let common = 0;
  for (const token of right) {
    const n = counts.get(token) ?? 0;
    if (n > 0) {
      common += 1;
      counts.set(token, n - 1);
    }
  }
  if (common === 0) return 0;
  const precision = common / right.length;
  const recall = common / left.length;
  return (2 * precision * recall) / (precision + recall);
}

/** `count` page numbers spread evenly over 1..total (first and last included). */
export function samplePages(total: number, count: number): number[] {
  if (total <= 0 || count <= 0) return [];
  if (count >= total) return Array.from({ length: total }, (_, i) => i + 1);
  if (count === 1) return [1];
  const pages = new Set<number>();
  for (let i = 0; i < count; i += 1) pages.add(1 + Math.round((i * (total - 1)) / (count - 1)));
  return [...pages];
}

async function verifyPages(
  document: Buffer,
  chunks: ParsedChunk[],
  pagesParsed: number,
  options: DocumentParseOptions & { verifier: LayoutVerifier }
): Promise<ParsedDocument['verifiedPages']> {
  const minAgreement = options.minAgreement ?? 0.6;
  const verified: ParsedDocument['verifiedPages'] = [];
  for (const page of samplePages(pagesParsed, options.verifySamplePages ?? 3)) {
    const own = chunks.filter((chunk) => chunk.page === page);
    const parsedText = own.map((chunk) => chunk.text).join('\n');
    let transcript: string;
    try {
      ({ transcript } = await options.verifier.transcribePage({ page, parsedText, document }));
    } catch {
      continue;
    }
    if (own.length === 0 && transcript.trim()) {
      // The parser saw nothing on this page (a scan): the verifier's reading is all there is.
      chunks.push({
        text: transcript.trim(),
        page,
        bbox: [0, 0, 1, 1],
        headings: [],
        kinds: ['paragraph'],
        source: 'verifier',
        verification: 'unverified',
      });
      verified.push({ page, agreement: 0 });
      continue;
    }
    const agreement = Math.round(tokenAgreement(parsedText, transcript) * 1000) / 1000;
    for (const chunk of own)
      chunk.verification = agreement >= minAgreement ? 'verified' : 'disputed';
    verified.push({ page, agreement });
  }
  chunks.sort((a, b) => a.page - b.page);
  return verified;
}

export class PdfLayoutParser {
  readonly id = 'pdf-layout@1';

  constructor(private readonly source: LayoutSource = isolatedPdfLayoutSource) {}

  async parse(document: Buffer, options: DocumentParseOptions = {}): Promise<ParsedDocument> {
    const maxPages = Math.min(options.maxPages ?? resolvePdfMaxPages(), resolvePdfMaxPages());
    const layout = await this.source(document, maxPages);
    const chunks: ParsedChunk[] = chunkLayout(layoutDocument(layout.pages), options).map(
      (chunk) => ({ ...chunk, source: 'parser', verification: 'unverified' })
    );
    const verifiedPages = options.verifier
      ? await verifyPages(document, chunks, layout.pages.length, {
          ...options,
          verifier: options.verifier,
        })
      : [];
    return {
      parser: this.id,
      ...(options.verifier ? { verifier: options.verifier.id } : {}),
      totalPages: layout.total,
      pagesParsed: layout.pages.length,
      chunks,
      verifiedPages,
    };
  }
}

export function isPdfContent(contentType: string, filename: string): boolean {
  return (
    (contentType || '').toLowerCase().includes('application/pdf') ||
    (filename || '').toLowerCase().endsWith('.pdf')
  );
}
