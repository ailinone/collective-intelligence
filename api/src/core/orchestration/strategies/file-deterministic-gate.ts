// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * file-deterministic-gate — objective, pre-judge constraint checking for
 * `file_generation` candidates (universal planner, 2026-10-19). Sibling of
 * `media-deterministic-gate.ts` (ffprobe-backed) and
 * `image-deterministic-gate.ts`, but PURE byte inspection — file renders
 * come from `FileGenerationService` deterministically, so the checks that
 * matter are magic-byte/format identity, JSON/CSV sanity, and (for PDF) a
 * coarse page count. No toolchain dependency, no network I/O, never throws:
 * every failure mode resolves to a `skipped_*` status (fail-open on unknown
 * data — an absent check is never a manufactured `pass` OR `fail`).
 */

export type FileGateStatus =
  | 'pass'
  | 'fail'
  /** No constraints were supplied (nothing objective to check). */
  | 'skipped_no_constraints'
  /** Empty/absent bytes. */
  | 'skipped_no_bytes';

export interface FileGateViolation {
  readonly constraint: 'format' | 'max_pages' | 'content';
  readonly expected: string;
  readonly actual: string;
}

export interface FileGateResult {
  readonly status: FileGateStatus;
  readonly violations: readonly FileGateViolation[];
  readonly notes?: string;
}

export interface FileGateConstraints {
  readonly format?: string;
  readonly maxPages?: number;
}

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // 'PK\x03\x04'
const PDF_MAGIC = '%PDF-';

/** Formats whose bytes must be a ZIP container (OOXML family + zip). */
const ZIP_FORMATS: ReadonlySet<string> = new Set(['docx', 'xlsx', 'pptx', 'zip']);

/**
 * Coarse PDF page count via object markers. `/Type /Page` (without the `s`)
 * appears once per page object in a well-formed PDF; compressed object
 * streams can hide pages from this count (an undercount FAILS OPEN — the
 * gate only reports what the bytes plainly show, per the module doc).
 */
export function countPdfPages(buffer: Buffer): number {
  const latin = buffer.toString('latin1');
  const matches = latin.match(/\/Type\s*\/Page[^s]/g);
  return matches ? matches.length : 0;
}

export function runFileDeterministicGate(
  buffer: Buffer | undefined,
  filename: string | undefined,
  constraints: FileGateConstraints | undefined
): FileGateResult {
  if (!constraints || Object.keys(constraints).length === 0) {
    return { status: 'skipped_no_constraints', violations: [] };
  }
  if (!buffer || buffer.length === 0) {
    return {
      status: 'skipped_no_bytes',
      violations: [],
      notes: 'file render produced no bytes',
    };
  }

  const violations: FileGateViolation[] = [];
  const declaredFormat = constraints.format;

  if (declaredFormat) {
    if (!fileMatchesFormat(buffer, declaredFormat)) {
      violations.push({
        constraint: 'format',
        expected: declaredFormat,
        actual: `magic bytes do not match ${declaredFormat}${filename ? ` (${filename})` : ''}`,
      });
    }
    if (declaredFormat === 'json' && !isParsableJson(buffer)) {
      violations.push({
        constraint: 'content',
        expected: 'valid JSON document',
        actual: 'JSON.parse failed',
      });
    }
    if (declaredFormat === 'csv' && !looksLikeText(buffer)) {
      violations.push({
        constraint: 'content',
        expected: 'text (csv)',
        actual: 'bytes contain NUL/binary markers',
      });
    }
  }

  if (
    constraints.maxPages !== undefined &&
    declaredFormat === 'pdf'
  ) {
    const pages = countPdfPages(buffer);
    if (pages > constraints.maxPages) {
      violations.push({
        constraint: 'max_pages',
        expected: `<= ${constraints.maxPages}`,
        actual: `${pages}`,
      });
    }
  }

  return {
    status: violations.length > 0 ? 'fail' : 'pass',
    violations,
  };
}

/** Magic-byte identity for the declared format. Text formats (csv, json,
 *  markdown, code) only get a coarse binary-content rejection — a stricter
 *  structural check would duplicate `FileGenerationService`'s own
 *  `assert*Content` validation. */
function fileMatchesFormat(buffer: Buffer, format: string): boolean {
  if (format === 'pdf') {
    return buffer.subarray(0, PDF_MAGIC.length).toString('latin1') === PDF_MAGIC;
  }
  if (ZIP_FORMATS.has(format)) {
    return buffer.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC);
  }
  // Text-rendered formats: fail only on obvious binary content.
  return looksLikeText(buffer);
}

function isParsableJson(buffer: Buffer): boolean {
  try {
    JSON.parse(buffer.toString('utf8'));
    return true;
  } catch {
    return false;
  }
}

function looksLikeText(buffer: Buffer): boolean {
  // NUL bytes never occur in legitimately rendered text formats.
  return !buffer.includes(0);
}
