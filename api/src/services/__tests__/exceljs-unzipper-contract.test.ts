// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * exceljs 4.4.0 depends on `unzipper` for exactly one thing: its streaming
 * reader (`ExcelJS.stream.xlsx.WorkbookReader`). `api/package.json` overrides
 * `unzipper` to >= 0.12.5 to close GHSA-2756-j7rr-9464 (Zip Slip in
 * `unzipper.Extract`, rated HIGH by OSV, which blocks the Security Scan).
 *
 * Two facts make that override safe, and this file pins both of them:
 *
 *  1. The product only WRITES xlsx (`workbook.xlsx.writeBuffer`). Reading goes
 *     through `workbook.xlsx.load`, which uses JSZip and never touches
 *     `unzipper`. So the override does not change any behaviour the API ships.
 *  2. exceljs 4.4.0's streaming reader does NOT work with unzipper >= 0.12: it
 *     stops iterating after the first worksheet entry, because unzipper emits
 *     `end` as soon as the input is written, before the consumer has drained
 *     the entries, and then fails with "Cannot read properties of undefined
 *     (reading 'sheets')". unzipper < 0.12.5 is the vulnerable range, so there
 *     is no version that is both fixed and compatible with that reader.
 *     Nothing under `src/` may start using it.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ExcelJS from 'exceljs';
import { FileGenerationService } from '../file-generation-service';

const SRC_ROOT = join(__dirname, '..', '..');
const THIS_FILE = __filename;

/** First version of `unzipper` that carries the fix for GHSA-2756-j7rr-9464. */
const FIXED_UNZIPPER: [number, number, number] = [0, 12, 5];

function parseSemver(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}

function atLeast(version: [number, number, number], floor: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== floor[i]) return version[i] > floor[i];
  }
  return true;
}

/** Version of the `unzipper` that exceljs itself resolves (not the one at the root). */
function unzipperVersionSeenByExceljs(): string {
  const fromHere = createRequire(__filename);
  const fromExceljs = createRequire(fromHere.resolve('exceljs'));
  return (fromExceljs('unzipper/package.json') as { version: string }).version;
}

function listSourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
}

describe('exceljs and the unzipper override (GHSA-2756-j7rr-9464)', () => {
  it('resolves unzipper to a version that has the Zip Slip fix', () => {
    const version = unzipperVersionSeenByExceljs();
    expect(
      atLeast(parseSemver(version), FIXED_UNZIPPER),
      `exceljs resolves unzipper@${version}; the override "unzipper@<0.12.5" in api/package.json ` +
        'is missing or was dropped (the Security Scan blocks this advisory as HIGH)'
    ).toBe(true);
  });

  it('still writes an xlsx and reads it back with xlsx.load', async () => {
    const service = new FileGenerationService();
    const result = await service.generate(
      'xlsx',
      {
        sheets: [
          {
            name: 'Sales',
            headers: ['Region', 'Revenue'],
            rows: [
              ['EMEA', 12000],
              ['São Paulo', 9000.5],
            ],
          },
          { name: 'Notes', rows: [['no header here']] },
        ],
      },
      'contract'
    );

    expect(result.buffer.subarray(0, 2).toString('utf-8')).toBe('PK');

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(result.buffer);

    const sales = workbook.getWorksheet('Sales');
    expect(sales?.getRow(1).getCell(1).value).toBe('Region');
    expect(sales?.getRow(2).getCell(2).value).toBe(12000);
    expect(sales?.getRow(3).getCell(1).value).toBe('São Paulo');
    expect(sales?.getRow(3).getCell(2).value).toBe(9000.5);
    expect(workbook.getWorksheet('Notes')?.getRow(1).getCell(1).value).toBe('no header here');
  });

  it("keeps src/ off exceljs's streaming reader and off unzipper itself", () => {
    const forbidden =
      /\bWorkbookReader\b|\bstream\.xlsx\b|from\s+['"]unzipper['"]|require\(\s*['"]unzipper['"]\s*\)/;
    const offenders: string[] = [];

    for (const file of listSourceFiles(SRC_ROOT)) {
      if (file === THIS_FILE) continue;
      const hit = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .findIndex((line) => forbidden.test(line));
      if (hit !== -1) offenders.push(`${relative(SRC_ROOT, file)}:${hit + 1}`);
    }

    expect(
      offenders,
      "exceljs 4.4.0's streaming reader is broken with unzipper >= 0.12 (see the header of this file), " +
        'and unzipper < 0.12.5 has a HIGH Zip Slip advisory. Read xlsx with workbook.xlsx.load, or ' +
        'replace exceljs, before adding a caller.'
    ).toEqual([]);
  });
});
