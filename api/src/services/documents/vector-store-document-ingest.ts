// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Which path a vector-store file takes into the index (R3-19): a PDF goes
 * through the layout parser (isolated worker) and each chunk keeps its page,
 * box and headings; every other file is decoded as text and chunked as before.
 * `VECTOR_STORE_PDF_LAYOUT=off` sends PDFs down the text path again (where
 * they yield no chunks).
 */

import type { IngestResult, VectorStoreIngestService } from '../vector-store-ingest-service';
import { isPdfContent, type PdfLayoutParser } from './document-parser';

function pdfLayoutEnabled(): boolean {
  return (process.env.VECTOR_STORE_PDF_LAYOUT ?? '').trim().toLowerCase() !== 'off';
}

export async function ingestFileContent(
  deps: {
    ingest: Pick<VectorStoreIngestService, 'ingestFile' | 'ingestChunks'>;
    pdfParser: Pick<PdfLayoutParser, 'parse'>;
    decodeText: (content: Buffer, contentType: string) => string;
  },
  target: {
    vectorStoreId: string;
    vectorStoreFileId: string;
    fileId: string;
    organizationId: string;
  },
  file: { content: Buffer; contentType: string; filename: string }
): Promise<IngestResult> {
  if (pdfLayoutEnabled() && isPdfContent(file.contentType, file.filename)) {
    const parsed = await deps.pdfParser.parse(file.content);
    return deps.ingest.ingestChunks({
      ...target,
      metadata: {
        filename: file.filename,
        parser: parsed.parser,
        total_pages: parsed.totalPages,
      },
      chunks: parsed.chunks.map((chunk) => ({
        text: chunk.text,
        metadata: {
          page: chunk.page,
          bbox: chunk.bbox,
          headings: chunk.headings,
          block_kinds: chunk.kinds,
          source: chunk.source,
          verification: chunk.verification,
        },
      })),
    });
  }
  return deps.ingest.ingestFile({
    ...target,
    content: deps.decodeText(file.content, file.contentType),
    metadata: { filename: file.filename },
  });
}
