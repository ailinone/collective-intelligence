// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Annotation package of the gold set (R1-18): stratified sampling, blind sheets for the human
 * annotators, and the import of their ratings.
 *
 * Sampling: from a pool of (task, response) items, `perCell` items for every task type and
 * language, drawn with a seeded shuffle, so the sample is reproducible and every cell of the
 * requirement (6 types x 2 languages) is filled. Sheets: one CSV per annotator, in an order of
 * its own, without the response's author (the annotator must not know which model wrote it).
 * Import: ratings on a 1-5 scale, mapped to 0, 0.25, 0.5, 0.75 and 1, marked `human`.
 */

import type { z } from 'zod/v3';
import { seededRandom } from '@/core/experiment/bootstrap-stats';
import { GOLD_LANGUAGES, GOLD_TASK_TYPES, type GoldItem, type poolItemSchema } from './gold-set';
import { renderContent } from './judge-task-view';

export type PoolItem = z.infer<typeof poolItemSchema>;

const SHEET_COLUMNS = ['item_id', 'task_type', 'language', 'task', 'response', 'rating_1_to_5', 'rationale'] as const;

// ─── CSV (RFC 4180) ─────────────────────────────────────────────────────────

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Parses RFC 4180 CSV (quoted fields, doubled quotes, CRLF or LF) into rows of fields. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  row.push(field);
  if (row.some((cell) => cell !== '')) rows.push(row);
  return rows;
}

// ─── Sampling and sheets ────────────────────────────────────────────────────

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

interface SampleResult {
  items: PoolItem[];
  /** Cells of the pool with fewer items than asked for. */
  shortfalls: string[];
}

/** `perCell` items per task type and language, by a seeded shuffle of the pool. */
export function stratifiedSample(pool: readonly PoolItem[], perCell: number, seed: number): SampleResult {
  const random = seededRandom(seed);
  const items: PoolItem[] = [];
  const shortfalls: string[] = [];
  for (const type of GOLD_TASK_TYPES) {
    for (const language of GOLD_LANGUAGES) {
      const cell = pool.filter((p) => p.task_type === type && p.language === language).sort((a, b) => a.item_id.localeCompare(b.item_id));
      if (cell.length < perCell) shortfalls.push(`${type}/${language}: ${cell.length} in the pool, ${perCell} asked`);
      items.push(...shuffled(cell, random).slice(0, perCell));
    }
  }
  return { items, shortfalls };
}

function taskText(item: PoolItem): string {
  const parts = [item.task.system ? `[system]\n${item.task.system}` : ''];
  for (const message of item.task.messages) parts.push(`[${message.role}]\n${renderContent(message.content)}`);
  if (item.task.constraints && Object.keys(item.task.constraints).length > 0) parts.push(`[constraints]\n${JSON.stringify(item.task.constraints)}`);
  return parts.filter(Boolean).join('\n\n');
}

/** One blind sheet per annotator: same items, an order of its own, no author column. */
export function annotationSheets(items: readonly PoolItem[], annotators: readonly string[], seed: number): Map<string, string> {
  const sheets = new Map<string, string>();
  annotators.forEach((annotator, index) => {
    const order = shuffled(items, seededRandom(seed + 1 + index));
    const rows = order.map((item) => [item.item_id, item.task_type, item.language, taskText(item), item.response, '', '']);
    sheets.set(annotator, toCsv(SHEET_COLUMNS, rows));
  });
  return sheets;
}

// ─── Import ─────────────────────────────────────────────────────────────────

interface ImportedRating {
  itemId: string;
  annotatorId: string;
  score: number;
  rationale?: string;
}

/** Ratings of one annotator's filled sheet; blank ratings are skipped, invalid ones reported. */
export function parseSheet(text: string, annotatorId: string): { ratings: ImportedRating[]; errors: string[] } {
  const [header, ...rows] = parseCsv(text);
  const errors: string[] = [];
  const ratings: ImportedRating[] = [];
  const column = (name: string): number => (header ?? []).indexOf(name);
  const [idCol, ratingCol, rationaleCol] = [column('item_id'), column('rating_1_to_5'), column('rationale')];
  if (idCol < 0 || ratingCol < 0) return { ratings, errors: [`${annotatorId}: the sheet needs the columns item_id and rating_1_to_5`] };
  rows.forEach((row, index) => {
    const raw = (row[ratingCol] ?? '').trim();
    if (!raw) return;
    const rating = Number(raw);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      errors.push(`${annotatorId} row ${index + 2}: rating "${raw}" is not an integer from 1 to 5`);
      return;
    }
    const rationale = rationaleCol >= 0 ? (row[rationaleCol] ?? '').trim() : '';
    ratings.push({ itemId: row[idCol], annotatorId, score: (rating - 1) / 4, ...(rationale ? { rationale: rationale.slice(0, 2_000) } : {}) });
  });
  return { ratings, errors };
}

/** The gold set: the sampled items with every annotator's ratings, marked human. */
export function mergeAnnotations(items: readonly PoolItem[], ratings: readonly ImportedRating[]): { gold: GoldItem[]; errors: string[] } {
  const known = new Set(items.map((i) => i.item_id));
  const errors = ratings.filter((r) => !known.has(r.itemId)).map((r) => `${r.annotatorId}: item ${r.itemId} is not in the sampled items`);
  const gold = items.map((item) => ({
    ...item,
    annotations: ratings
      .filter((r) => r.itemId === item.item_id)
      .map((r) => ({ annotator_id: r.annotatorId, annotator_kind: 'human' as const, score: r.score, ...(r.rationale ? { rationale: r.rationale } : {}) })),
  }));
  return { gold, errors };
}
