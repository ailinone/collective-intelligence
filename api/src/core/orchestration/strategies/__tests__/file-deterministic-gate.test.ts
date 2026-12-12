// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * file-deterministic-gate — pure byte-inspection tests. No toolchain (the
 * whole point: file renders are checked by magic bytes, not ffprobe), no DB,
 * no network — hermetic by construction.
 */
import { describe, it, expect } from 'vitest';
import {
  runFileDeterministicGate,
  countPdfPages,
} from '../file-deterministic-gate';

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1');
const DOCX_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const JSON_BYTES = Buffer.from('{"rows":[1,2,3]}', 'utf8');
const CSV_BYTES = Buffer.from('a,b,c\n1,2,3\n', 'utf8');
const BINARY_BYTES = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]);

const MULTIPAGE_PDF = Buffer.from(
  '%PDF-1.4\n/Type /Page\n/Type /Page\n/Type /Pages\n/Type /Page\n',
  'latin1'
);

describe('runFileDeterministicGate', () => {
  it('skips when no constraints are supplied', () => {
    expect(runFileDeterministicGate(PDF_BYTES, 'x.pdf', undefined).status).toBe(
      'skipped_no_constraints'
    );
    expect(runFileDeterministicGate(PDF_BYTES, 'x.pdf', {}).status).toBe('skipped_no_constraints');
  });

  it('skips when there are no bytes', () => {
    expect(
      runFileDeterministicGate(undefined, 'x.pdf', { format: 'pdf' }).status
    ).toBe('skipped_no_bytes');
    expect(runFileDeterministicGate(Buffer.alloc(0), 'x.pdf', { format: 'pdf' }).status).toBe(
      'skipped_no_bytes'
    );
  });

  it('passes a real PDF declared as pdf', () => {
    const result = runFileDeterministicGate(PDF_BYTES, 'doc.pdf', { format: 'pdf' });
    expect(result.status).toBe('pass');
    expect(result.violations).toEqual([]);
  });

  it('fails a non-PDF declared as pdf (magic bytes)', () => {
    const result = runFileDeterministicGate(JSON_BYTES, 'doc.pdf', { format: 'pdf' });
    expect(result.status).toBe('fail');
    expect(result.violations[0]?.constraint).toBe('format');
  });

  it('accepts ZIP-magic for docx/xlsx/pptx/zip and rejects otherwise', () => {
    for (const format of ['docx', 'xlsx', 'pptx', 'zip']) {
      expect(runFileDeterministicGate(DOCX_BYTES, `f.${format}`, { format }).status).toBe('pass');
    }
    expect(runFileDeterministicGate(PDF_BYTES, 'f.docx', { format: 'docx' }).status).toBe('fail');
  });

  it('validates JSON content, not just text-ness', () => {
    expect(runFileDeterministicGate(JSON_BYTES, 'f.json', { format: 'json' }).status).toBe('pass');
    expect(runFileDeterministicGate(Buffer.from('{nope', 'utf8'), 'f.json', { format: 'json' }).status).toBe(
      'fail'
    );
  });

  it('rejects binary bytes for csv', () => {
    expect(runFileDeterministicGate(CSV_BYTES, 'f.csv', { format: 'csv' }).status).toBe('pass');
    const result = runFileDeterministicGate(BINARY_BYTES, 'f.csv', { format: 'csv' });
    expect(result.status).toBe('fail');
    expect(result.violations.map((v) => v.constraint)).toContain('content');
  });

  it('enforces maxPages only for pdf', () => {
    const over = runFileDeterministicGate(MULTIPAGE_PDF, 'f.pdf', { format: 'pdf', maxPages: 2 });
    expect(over.status).toBe('fail');
    expect(over.violations[0]?.constraint).toBe('max_pages');
    expect(over.violations[0]?.actual).toBe('3');

    const under = runFileDeterministicGate(MULTIPAGE_PDF, 'f.pdf', { format: 'pdf', maxPages: 3 });
    expect(under.status).toBe('pass');

    // maxPages is meaningless for non-pdf — never a fail.
    expect(runFileDeterministicGate(JSON_BYTES, 'f.json', { format: 'json', maxPages: 1 }).status).toBe(
      'pass'
    );
  });
});

describe('countPdfPages', () => {
  it('counts /Type /Page markers, not /Type /Pages', () => {
    expect(countPdfPages(MULTIPAGE_PDF)).toBe(3);
    expect(countPdfPages(PDF_BYTES)).toBe(0);
  });
});
