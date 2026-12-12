// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Annotation package (R1-18): sampling, blind sheets and the import of the humans' ratings. The
 * ratings below are fixtures of the import mechanics in a temporary directory; no gold set is
 * written to the repository and none of this is a calibration.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { annotationSheets, mergeAnnotations, parseCsv, parseSheet, stratifiedSample, toCsv, type PoolItem } from '../annotation-sheets';
import { GOLD_LANGUAGES, GOLD_TASK_TYPES, parseJsonl, poolItemSchema } from '../gold-set';
import { runGoldSetCli } from '../scripts/judge-gold-set';

function pool(perCell: number): PoolItem[] {
  const items: PoolItem[] = [];
  for (const type of GOLD_TASK_TYPES) {
    for (const language of GOLD_LANGUAGES) {
      for (let k = 0; k < perCell; k += 1) {
        items.push({
          schema_version: 1,
          item_id: `${type}-${language}-${k}`,
          task_type: type,
          language,
          synthetic: false,
          task: { system: 'Be brief.', messages: [{ role: 'user', content: `question, with "quotes"\nand a newline ${k}` }] },
          response: `answer ${k}`,
          response_author: { kind: 'model', model: 'gpt-4o', provider: 'openai' },
        });
      }
    }
  }
  return items;
}

describe('templates of the package', () => {
  const templates = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'reports', 'judge-calibration', 'templates');

  it('the pool example parses with the pool schema and the sheet template has the import columns', () => {
    const parsed = parseJsonl(readFileSync(path.join(templates, 'pool-item.example.jsonl'), 'utf8'), poolItemSchema, 'example');
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
    const [header] = parseCsv(readFileSync(path.join(templates, 'annotation-sheet.template.csv'), 'utf8'));
    expect(header).toEqual(['item_id', 'task_type', 'language', 'task', 'response', 'rating_1_to_5', 'rationale']);
  });
});

describe('CSV', () => {
  it('round-trips quotes, commas and newlines', () => {
    const rows = [['a,b', 'say "hi"', 'line1\nline2'], ['', 'x', '']];
    expect(parseCsv(toCsv(['c1', 'c2', 'c3'], rows))).toEqual([['c1', 'c2', 'c3'], ...rows.filter((r) => r.some(Boolean))]);
  });
});

describe('stratified sampling and blind sheets', () => {
  it('draws the same number per task type and language, reproducibly, and reports short cells', () => {
    const items = pool(30);
    const first = stratifiedSample(items, 25, 7);
    expect(first.items).toHaveLength(300);
    expect(first.shortfalls).toEqual([]);
    expect(stratifiedSample(items, 25, 7).items.map((i) => i.item_id)).toEqual(first.items.map((i) => i.item_id));
    expect(stratifiedSample(items, 25, 8).items.map((i) => i.item_id)).not.toEqual(first.items.map((i) => i.item_id));
    expect(stratifiedSample(items.filter((i) => i.language === 'en'), 25, 7).shortfalls).toHaveLength(6);
  });

  it('each annotator gets every item in an order of its own, without the author', () => {
    const items = pool(1);
    const sheets = annotationSheets(items, ['ann-01', 'ann-02'], 3);
    const ids = (csv: string) => parseCsv(csv).slice(1).map((r) => r[0]);
    expect(new Set(ids(sheets.get('ann-01') as string))).toEqual(new Set(items.map((i) => i.item_id)));
    expect(ids(sheets.get('ann-01') as string)).not.toEqual(ids(sheets.get('ann-02') as string));
    expect(sheets.get('ann-01')).not.toContain('gpt-4o');
    expect(parseCsv(sheets.get('ann-01') as string)[1][3]).toContain('[system]\nBe brief.');
  });
});

describe('import of the ratings', () => {
  it('maps the 1-5 scale to 0..1, skips blanks, reports invalid ratings and unknown items', () => {
    const csv = toCsv(['item_id', 'rating_1_to_5', 'rationale'], [['a', '5', 'fine'], ['b', '', ''], ['c', '7', ''], ['zz', '1', '']]);
    const { ratings, errors } = parseSheet(csv, 'ann-01');
    expect(ratings.map((r) => [r.itemId, r.score])).toEqual([['a', 1], ['zz', 0]]);
    expect(errors[0]).toContain('"7" is not an integer from 1 to 5');
    const merged = mergeAnnotations(pool(1).slice(0, 1).map((i) => ({ ...i, item_id: 'a' })), ratings);
    expect(merged.errors).toEqual(['ann-01: item zz is not in the sampled items']);
    expect(merged.gold[0].annotations).toEqual([{ annotator_id: 'ann-01', annotator_kind: 'human', score: 1, rationale: 'fine' }]);
  });

  describe('sample -> fill -> import -> gate through the command', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'judge-annotation-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it('writes a gold set only when it is complete, and the gate then waits for judge scores', () => {
      const poolFile = path.join(dir, 'pool.jsonl');
      writeFileSync(poolFile, pool(25).map((i) => JSON.stringify(i)).join('\n'));
      const out: string[] = [];
      const log = (l: string) => out.push(l);
      expect(runGoldSetCli(['sample', '--pool', poolFile, '--per-cell', '25', '--annotators', 'ann-01,ann-02', '--out-dir', dir], log)).toBe(0);
      const fill = (annotator: string, rating: (row: number) => string) => {
        const [header, ...rows] = parseCsv(readFileSync(path.join(dir, `sheet-${annotator}.csv`), 'utf8'));
        const filled = rows.map((r, i) => r.map((cell, c) => (header[c] === 'rating_1_to_5' ? rating(i) : cell)));
        const file = path.join(dir, `filled-${annotator}.csv`);
        writeFileSync(file, toCsv(header, filled));
        return `${annotator}=${file}`;
      };
      const items = path.join(dir, 'items.jsonl');
      const gold = path.join(dir, 'gold.jsonl');
      const onlyOne = runGoldSetCli(['import', '--items', items, '--sheet', fill('ann-01', () => '4'), '--out', gold], log);
      expect(onlyOne).toBe(1);
      expect(existsSync(gold)).toBe(false);
      expect(out.join('\n')).toContain('at least 2 required');
      const both = runGoldSetCli(['import', '--items', items, '--sheet', fill('ann-01', (i) => String((i % 5) + 1)), '--sheet', fill('ann-02', (i) => String((i % 5) + 1)), '--out', gold], log);
      expect(both).toBe(0);
      expect(runGoldSetCli(['validate', '--gold', gold], log)).toBe(0);
      expect(runGoldSetCli(['gate', '--gold', gold, '--judge-scores', path.join(dir, 'none.jsonl')], log)).toBe(3);
      expect(out.join('\n')).toContain('has no judge scores');
    });
  });
});
