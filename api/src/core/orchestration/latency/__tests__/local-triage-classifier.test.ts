// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-13: the local classifier on the versioned synthetic set.
 *
 * The set (`__fixtures__/triage-synthetic-v1.json`) is SYNTHETIC: written by
 * hand by the author of the classifier, not sampled from traffic and not
 * labelled independently. Even indexes are the dev split the lexicon was
 * adjusted on; the odd indexes (test split) were read once, after the lexicon
 * was frozen. The thresholds below are the acceptance of R2-13 measured on
 * that split, and say nothing about production traffic (shadow mode is how
 * that is measured).
 */
import { describe, expect, it } from 'vitest';
import set from '../__fixtures__/triage-synthetic-v1.json';
import { classifyLocally, estimateComplexity, normalizeForTriage, type LocalTriageInput } from '../local-triage-classifier';

const MIN_MARGIN = 0.4;

function input(text: string, extra: Partial<LocalTriageInput> = {}): LocalTriageInput {
  return { lastUserText: text, totalChars: text.length, hasStructuredContent: false, hasTools: false, mediaRequested: false, ...extra };
}

function measure(split: 'dev' | 'test'): { n: number; covered: number; agreed: number } {
  let n = 0;
  let covered = 0;
  let agreed = 0;
  set.items.forEach((item, index) => {
    if ((index % 2 === 0) !== (split === 'dev')) return;
    n += 1;
    const result = classifyLocally(input(item.text));
    if (result.verdict !== 'classified' || result.margin < MIN_MARGIN) return;
    covered += 1;
    if (result.intent === item.intent) agreed += 1;
  });
  return { n, covered, agreed };
}

describe('local triage classifier on the synthetic set (R2-13)', () => {
  it('declares itself synthetic', () => {
    expect(set.synthetic).toBe(true);
    expect(set.provenance).toMatch(/not sampled from traffic/);
    expect(set.items.length).toBeGreaterThanOrEqual(180);
  });

  it('held-out split: at least 80% of the requests skip the triage LLM, with more than 90% agreement', () => {
    const { n, covered, agreed } = measure('test');
    expect(n).toBe(93);
    expect(covered / n).toBeGreaterThanOrEqual(0.8);
    expect(agreed / covered).toBeGreaterThan(0.9);
    // The measured values, pinned so a lexicon change that moves them is seen.
    expect({ covered, agreed }).toEqual({ covered: 83, agreed: 79 });
  });

  it('dev split stays above the same bar', () => {
    const { n, covered, agreed } = measure('dev');
    expect(covered / n).toBeGreaterThanOrEqual(0.8);
    expect(agreed / covered).toBeGreaterThan(0.9);
  });
});

describe('what the classifier decides and what it leaves to the LLM', () => {
  it('a strong keyword wins with a wide margin', () => {
    const result = classifyLocally(input('Traduza para o inglês: bom dia'));
    expect(result).toMatchObject({ verdict: 'classified', intent: 'translation' });
    expect(result.margin).toBeGreaterThan(0.8);
  });

  it('a single weak keyword ties with "unknown" and defers', () => {
    const result = classifyLocally(input('could you fix my day with some ideas for the weekend in the city'));
    expect(result.margin).toBeLessThan(MIN_MARGIN);
  });

  it('a long text with no lexical evidence abstains', () => {
    expect(classifyLocally(input('the weather and the train and the long walk home yesterday evening')).verdict).toBe('abstain');
  });

  it('abstains for tools, media parts and media intents', () => {
    expect(classifyLocally(input('translate this', { hasTools: true })).reason).toBe('tools');
    expect(classifyLocally(input('translate this', { hasStructuredContent: true })).reason).toBe('structured content');
    expect(classifyLocally(input('translate this', { mediaRequested: true })).reason).toBe('media intent');
    expect(classifyLocally(input('   ')).reason).toBe('empty text');
  });

  it('complexity follows length and the architecture vocabulary', () => {
    expect(estimateComplexity(normalizeForTriage('oi'), 2)).toBe('low');
    expect(estimateComplexity(normalizeForTriage('otimize a performance'), 21)).toBe('medium');
    expect(estimateComplexity(normalizeForTriage('system design for a feed'), 24)).toBe('high');
    expect(estimateComplexity('', 1200)).toBe('high');
  });

  it('normalization removes accents so Portuguese patterns match', () => {
    expect(normalizeForTriage('  Tradução   PARA o Inglês ')).toBe('traducao para o ingles');
  });
});
