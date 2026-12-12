// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Gold set of the judge calibration (R1-18): schema, loader and validator.
 *
 * The gold set is what HUMANS said about a response to a task. One JSONL row per item:
 *
 *   { "schema_version": 1, "item_id": "...", "task_type": "code", "language": "pt-BR",
 *     "synthetic": false,
 *     "task": { "system": "...", "messages": [{ "role": "user", "content": "..." }], "constraints": {} },
 *     "response": "...", "response_author": { "kind": "model", "model": "...", "provider": "..." },
 *     "annotations": [{ "annotator_id": "ann-01", "annotator_kind": "human", "score": 0.75, "rationale": "..." }] }
 *
 * Requirements (R1-18): at least 300 items over the 6 task types, English and Brazilian
 * Portuguese, 2 or more human annotators per item. The validator enforces them and, in `human`
 * mode, refuses any item or annotation that is not marked human: a set labelled by a model would
 * calibrate the judge against another judge. The `synthetic` mode exists only for the tests of the
 * arithmetic; a synthetic set is never a calibration.
 *
 * Judge scores live in a separate file (one row per item and judge), so the human labels never
 * change when a judge is re-run.
 */

import { readFileSync } from 'node:fs';
import { z } from 'zod/v3';

export const GOLD_TASK_TYPES = ['code', 'math', 'reasoning', 'factual-qa', 'writing', 'summarization'] as const;
type GoldTaskType = (typeof GOLD_TASK_TYPES)[number];
export const GOLD_LANGUAGES = ['en', 'pt-BR'] as const;
type GoldLanguage = (typeof GOLD_LANGUAGES)[number];

const GOLD_REQUIREMENTS = {
  minItems: 300,
  minItemsPerType: 50,
  minItemsPerTypeAndLanguage: 20,
  minAnnotatorsPerItem: 2,
} as const;

const scoreSchema = z.number().min(0).max(1);

const annotationSchema = z
  .object({
    annotator_id: z.string().min(1).max(64),
    annotator_kind: z.enum(['human', 'synthetic']),
    score: scoreSchema,
    rationale: z.string().max(2_000).optional(),
    annotated_at: z.string().max(40).optional(),
  })
  .strict();

const messageSchema = z.object({ role: z.string().min(1).max(20), content: z.unknown(), name: z.string().max(64).optional() }).strict();

const authorSchema = z.union([
  z.object({ kind: z.literal('human') }).strict(),
  z.object({ kind: z.literal('model'), model: z.string().min(1).max(200), provider: z.string().max(80).optional() }).strict(),
]);

export const goldItemSchema = z
  .object({
    schema_version: z.literal(1),
    item_id: z.string().min(1).max(120),
    task_type: z.enum(GOLD_TASK_TYPES),
    language: z.enum(GOLD_LANGUAGES),
    synthetic: z.boolean(),
    task: z
      .object({
        system: z.string().max(50_000).optional(),
        messages: z.array(messageSchema).min(1).max(200),
        constraints: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    response: z.string().max(100_000),
    response_author: authorSchema,
    annotations: z.array(annotationSchema).max(20),
  })
  .strict();

export type GoldItem = z.infer<typeof goldItemSchema>;

/** An item before annotation: the pool the sample is drawn from. */
export const poolItemSchema = goldItemSchema.omit({ annotations: true });
type GoldAnnotation = z.infer<typeof annotationSchema>;

export const judgeScoreSchema = z
  .object({
    item_id: z.string().min(1).max(120),
    judge: z.object({ model: z.string().min(1).max(200), provider: z.string().max(80).optional() }).strict(),
    score: scoreSchema,
    run_id: z.string().max(80).optional(),
  })
  .strict();

export type JudgeScore = z.infer<typeof judgeScoreSchema>;

interface ParsedJsonl<T> {
  rows: T[];
  errors: string[];
}

export function parseJsonl<T>(text: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, label: string): ParsedJsonl<T> {
  const rows: T[] = [];
  const errors: string[] = [];
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      errors.push(`${label} line ${index + 1}: not JSON`);
      return;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) rows.push(parsed.data);
    else errors.push(`${label} line ${index + 1}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(row)'} ${i.message}`).join('; ')}`);
  });
  return { rows, errors };
}

/** Reads a JSONL file; null when the file does not exist (the gate reports that as blocked). */
export function readJsonlFile<T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, label: string): ParsedJsonl<T> | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return parseJsonl(text, schema, label);
}

export type GoldMode = 'human' | 'synthetic';

function provenanceErrors(item: GoldItem, mode: GoldMode): string[] {
  const errors: string[] = [];
  const wantSynthetic = mode === 'synthetic';
  if (item.synthetic !== wantSynthetic) {
    errors.push(`${item.item_id}: ${wantSynthetic ? 'the synthetic set contains a non-synthetic item' : 'a synthetic item cannot calibrate a judge'}`);
  }
  const wrongKind = item.annotations.filter((a) => a.annotator_kind !== (wantSynthetic ? 'synthetic' : 'human'));
  if (wrongKind.length > 0) {
    errors.push(`${item.item_id}: ${wrongKind.length} annotation(s) not marked ${wantSynthetic ? 'synthetic' : 'human'}`);
  }
  const annotators = new Set(item.annotations.map((a) => a.annotator_id));
  if (annotators.size !== item.annotations.length) errors.push(`${item.item_id}: an annotator rated the item twice`);
  if (annotators.size < GOLD_REQUIREMENTS.minAnnotatorsPerItem) {
    errors.push(`${item.item_id}: ${annotators.size} annotator(s), at least ${GOLD_REQUIREMENTS.minAnnotatorsPerItem} required`);
  }
  return errors;
}

function coverageErrors(items: readonly GoldItem[]): string[] {
  const errors: string[] = [];
  if (items.length < GOLD_REQUIREMENTS.minItems) errors.push(`${items.length} items, at least ${GOLD_REQUIREMENTS.minItems} required`);
  for (const type of GOLD_TASK_TYPES) {
    const ofType = items.filter((i) => i.task_type === type);
    if (ofType.length < GOLD_REQUIREMENTS.minItemsPerType) {
      errors.push(`task type ${type}: ${ofType.length} items, at least ${GOLD_REQUIREMENTS.minItemsPerType} required`);
    }
    for (const language of GOLD_LANGUAGES) {
      const cell = ofType.filter((i) => i.language === language).length;
      if (cell < GOLD_REQUIREMENTS.minItemsPerTypeAndLanguage) {
        errors.push(`task type ${type}, ${language}: ${cell} items, at least ${GOLD_REQUIREMENTS.minItemsPerTypeAndLanguage} required`);
      }
    }
  }
  return errors;
}

/** Every reason the set cannot serve as the gold set of `mode`; empty when it can. */
export function validateGoldSet(items: readonly GoldItem[], mode: GoldMode = 'human'): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.item_id)) errors.push(`${item.item_id}: duplicate item_id`);
    ids.add(item.item_id);
    errors.push(...provenanceErrors(item, mode));
  }
  errors.push(...coverageErrors(items));
  return errors;
}

/** Mean human score of an item; null without annotations. */
export function humanMean(item: GoldItem): number | null {
  if (item.annotations.length === 0) return null;
  return item.annotations.reduce((acc, a) => acc + a.score, 0) / item.annotations.length;
}

/** Ratings as Krippendorff units: one row per item, one column per annotator, null where absent. */
export function ratingUnits(items: readonly GoldItem[]): Array<Array<number | null>> {
  const annotators = [...new Set(items.flatMap((i) => i.annotations.map((a) => a.annotator_id)))].sort();
  return items.map((item) => annotators.map((id) => item.annotations.find((a) => a.annotator_id === id)?.score ?? null));
}
