// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0013 — blind-adjudication label anonymization.
 *
 * `formatReasoningForSynthesizer` is the seam that feeds participant
 * reasoning into SEC-vector roles (judges/synthesizers/critics). With
 * `{ anonymize: true }` the trace headers must not carry the model name
 * (same rationale as ci#820's anonymous blind-debate labels): the
 * adjudicating role cannot infer the answering model from the header.
 * Default behavior is unchanged.
 */
import { describe, it, expect } from 'vitest';
import type { ModelExecution } from '@/types';
import { DiversityEnsembleStrategy } from '../diversity-ensemble-strategy';

const execution = (modelName: string, role: ModelExecution['role']): ModelExecution => ({
  modelId: `id-${modelName}`,
  modelName,
  role,
  request: {} as never,
  response: {} as never,
  cost: 0,
  durationMs: 0,
  success: true,
  reasoning: 'Chain of thought body.',
});

const formatted = (execs: ModelExecution[], opts?: { anonymize?: boolean }): string => {
  const strategy = new DiversityEnsembleStrategy();
  const formatter = (
    strategy as unknown as Record<string, unknown>
  ).formatReasoningForSynthesizer as (e: ModelExecution[], o?: { anonymize?: boolean }) => string;
  return formatter.call(strategy, execs, opts);
};

describe('formatReasoningForSynthesizer — CI-CHAT-0013', () => {
  const execs = [
    execution('gpt-x-huge', 'specialist'),
    execution('claude-secret-name', 'specialist'),
  ];

  it('default: headers still carry the model name (unchanged behavior)', () => {
    const out = formatted(execs);
    expect(out).toContain('### gpt-x-huge (specialist)');
    expect(out).toContain('### claude-secret-name (specialist)');
  });

  it('anonymize: headers are Participant N with role, no model names', () => {
    const out = formatted(execs, { anonymize: true });
    expect(out).toContain('### Participant 1 (specialist)');
    expect(out).toContain('### Participant 2 (specialist)');
    expect(out).not.toContain('gpt-x-huge');
    expect(out).not.toContain('claude-secret-name');
  });

  it('anonymize: no model identifier leaks anywhere in the formatted block', () => {
    const out = formatted(
      [...execs, execution('gemini-leaky-id', 'judge')],
      { anonymize: true }
    );
    for (const line of out.split('\n')) {
      if (line.startsWith('### ')) {
        expect(line).toMatch(/^### Participant \d+ \((specialist|judge)\) — Reasoning:$/);
      }
    }
  });

  it('returns empty for executions without reasoning, anonymized or not', () => {
    const silent = execs.map((e) => ({ ...e, reasoning: undefined }));
    expect(formatted(silent)).toBe('');
    expect(formatted(silent, { anonymize: true })).toBe('');
  });
});
