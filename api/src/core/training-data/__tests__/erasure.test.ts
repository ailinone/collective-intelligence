// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eraseTenantFromExportDir } from '../erasure';
import { tenantKeyFor } from '../tenant-key';

const KEY_A = tenantKeyFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'pepper');
const KEY_B = tenantKeyFor('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'pepper');

let dir: string;

function jsonl(rows: Array<Record<string, unknown>>): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'erasure-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('tenantKeyFor', () => {
  it('is stable, per tenant, and depends on the pepper', () => {
    expect(KEY_A).toBe(tenantKeyFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'pepper'));
    expect(KEY_A).not.toBe(KEY_B);
    expect(KEY_A).not.toBe(tenantKeyFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'other'));
    expect(KEY_A).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses to derive a key without a pepper', () => {
    expect(() => tenantKeyFor('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null)).toThrow(/PEPPER/);
  });
});

describe('eraseTenantFromExportDir', () => {
  it('removes every row of the tenant from every file and leaves the others', () => {
    const outcomes = jsonl([
      { trace_id_hash: '1', tenant_key: KEY_A },
      { trace_id_hash: '2', tenant_key: KEY_B },
      { trace_id_hash: '3', tenant_key: KEY_A },
    ]);
    const shadow = jsonl([{ trace_id_hash: '4', tenant_key: KEY_A }]);
    const untouched = jsonl([{ trace_id_hash: '5', tenant_key: KEY_B }]);
    writeFileSync(join(dir, 'feedback-outcomes-2026-11-28.jsonl'), outcomes);
    writeFileSync(join(dir, 'feedback-shadow-2026-11-28.jsonl'), shadow);
    writeFileSync(join(dir, 'feedback-other-2026-11-28.jsonl'), untouched);

    const result = eraseTenantFromExportDir(dir, KEY_A);

    expect(result).toMatchObject({ filesScanned: 3, filesRewritten: 2, rowsRemoved: 3 });
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
      expect(readFileSync(join(dir, name), 'utf8')).not.toContain(KEY_A);
    }
    expect(readFileSync(join(dir, 'feedback-outcomes-2026-11-28.jsonl'), 'utf8')).toBe(
      jsonl([{ trace_id_hash: '2', tenant_key: KEY_B }])
    );
    // a file with no row of the tenant is not even rewritten
    expect(readFileSync(join(dir, 'feedback-other-2026-11-28.jsonl'), 'utf8')).toBe(untouched);
  });

  it('patches row_count and sha256 in the manifest and records the erasure', () => {
    const outcomes = jsonl([
      { trace_id_hash: '1', tenant_key: KEY_A },
      { trace_id_hash: '2', tenant_key: KEY_B },
    ]);
    writeFileSync(join(dir, 'feedback-outcomes-2026-11-28.jsonl'), outcomes);
    writeFileSync(
      join(dir, 'extraction-manifest-2026-11-28.json'),
      JSON.stringify({
        outcomes: {
          file: 'feedback-outcomes-2026-11-28.jsonl',
          row_count: 2,
          sha256: sha(outcomes),
        },
      })
    );

    const result = eraseTenantFromExportDir(dir, KEY_A);

    expect(result.manifestsUpdated).toBe(1);
    const manifest = JSON.parse(
      readFileSync(join(dir, 'extraction-manifest-2026-11-28.json'), 'utf8')
    );
    const after = readFileSync(join(dir, 'feedback-outcomes-2026-11-28.jsonl'), 'utf8');
    expect(manifest.outcomes.row_count).toBe(1);
    expect(manifest.outcomes.sha256).toBe(sha(after));
    expect(manifest.erasures).toEqual([
      expect.objectContaining({ file: 'feedback-outcomes-2026-11-28.jsonl', rows_removed: 1 }),
    ]);
    expect(JSON.stringify(manifest)).not.toContain(KEY_A);
  });

  it('empties a file whose rows all belong to the tenant, with the checksum of nothing', () => {
    writeFileSync(
      join(dir, 'feedback-shadow-2026-11-28.jsonl'),
      jsonl([{ trace_id_hash: '1', tenant_key: KEY_A }])
    );
    writeFileSync(
      join(dir, 'extraction-manifest-2026-11-28.json'),
      JSON.stringify({
        shadow: { file: 'feedback-shadow-2026-11-28.jsonl', row_count: 1, sha256: 'x' },
      })
    );
    eraseTenantFromExportDir(dir, KEY_A);
    expect(readFileSync(join(dir, 'feedback-shadow-2026-11-28.jsonl'), 'utf8')).toBe('');
    const manifest = JSON.parse(
      readFileSync(join(dir, 'extraction-manifest-2026-11-28.json'), 'utf8')
    );
    expect(manifest.shadow).toMatchObject({ row_count: 0, sha256: sha('') });
  });

  it('removes a line it cannot parse if that line carries the key', () => {
    writeFileSync(
      join(dir, 'feedback-outcomes-2026-11-28.jsonl'),
      `{"tenant_key":"${KEY_A}", broken\n` + jsonl([{ trace_id_hash: '2', tenant_key: KEY_B }])
    );
    expect(eraseTenantFromExportDir(dir, KEY_A).rowsRemoved).toBe(1);
  });

  it('is idempotent and tolerates a missing directory', () => {
    writeFileSync(
      join(dir, 'feedback-outcomes-2026-11-28.jsonl'),
      jsonl([{ trace_id_hash: '1', tenant_key: KEY_A }])
    );
    expect(eraseTenantFromExportDir(dir, KEY_A).rowsRemoved).toBe(1);
    expect(eraseTenantFromExportDir(dir, KEY_A).rowsRemoved).toBe(0);
    expect(eraseTenantFromExportDir(join(dir, 'missing'), KEY_A).filesScanned).toBe(0);
  });

  it('does nothing for an empty key (it could match every row)', () => {
    writeFileSync(
      join(dir, 'feedback-outcomes-2026-11-28.jsonl'),
      jsonl([{ trace_id_hash: '1', tenant_key: KEY_A }])
    );
    expect(eraseTenantFromExportDir(dir, '').rowsRemoved).toBe(0);
  });
});
