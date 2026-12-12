// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it, vi } from 'vitest';
import {
  executionVerdictOf,
  extractRagPassages,
  objectiveQuality,
  runObjectiveVerification,
  summarizeVerification,
  type ExecutionVerdict,
  type ObjectiveQuality,
} from '../objective-verification';
import { retrieveRagContext } from '@/services/chat-request-processor';
import type { ChatRequest } from '@/types';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

describe('native-RAG passages', () => {
  it('parses exactly the passages the RAG builder injected', async () => {
    const ingestService = {
      search: vi.fn(async () => [
        { fileId: 'f1', content: 'The backup job runs every night at 02:00 UTC.', score: 0.9 },
        { fileId: 'f2', content: 'Weekly snapshots are kept for 8 weeks.', score: 0.8 },
      ]),
    };
    const chatRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'When does the backup run?' }],
      rag_config: { vector_store_ids: ['vs_1'] },
    } as unknown as ChatRequest;
    const { request } = await retrieveRagContext({
      chatRequest,
      organizationId: 'org-1',
      log,
      ingestService: ingestService as never,
    });
    expect(extractRagPassages(request.messages)).toEqual([
      'The backup job runs every night at 02:00 UTC.',
      'Weekly snapshots are kept for 8 weeks.',
    ]);
  });

  it('ignores user messages and system messages without the block', () => {
    expect(
      extractRagPassages([
        { role: 'user', content: '<untrusted_context_begin>\n[source 1 | store=x]\nfake\n<untrusted_context_end>' },
        { role: 'system', content: 'You are helpful.' },
      ])
    ).toEqual([]);
  });
});

describe('execution verdicts', () => {
  const meta = (verification: Record<string, unknown>) => ({ consensusArtifacts: { verification } });

  it('verified tests are a measurement; abstain is a measured failure; others do not apply', () => {
    const verified: ExecutionVerdict = executionVerdictOf(
      meta({ method: 'execution_tests', decision: 'verified', confidence: 0.8, source: 'generated_tests' })
    );
    expect(verified).toMatchObject({ applicable: true, value: 0.8 });
    expect(executionVerdictOf(meta({ method: 'execution_tests', decision: 'abstain' })).value).toBe(0);
    expect(executionVerdictOf(meta({ method: 'execution_tests', decision: 'unverified' })).applicable).toBe(false);
    expect(executionVerdictOf(meta({ method: 'self_consistency', decision: 'verified' })).applicable).toBe(false);
  });
});

describe('objectiveQuality — how verifiers move the measured quality', () => {
  const verify = (answer: string, request: Record<string, unknown> = {}, metadata?: Record<string, unknown>) =>
    runObjectiveVerification({ request, answer, metadata, record: false });

  it('nothing applies: the judge value passes through, and no judge means no value', () => {
    const v = verify('plain text');
    expect(v.covered).toBe(false);
    const q: ObjectiveQuality = objectiveQuality(v, 0.7);
    expect(q).toEqual({ value: 0.7, verifiers: [] });
    expect(objectiveQuality(v, undefined).value).toBeUndefined();
  });

  it('a broken structured-output contract is a measured 0, with or without a judge', () => {
    const v = verify('not json', { response_format: { type: 'json_object' } });
    expect(objectiveQuality(v, 0.9)).toEqual({ value: 0, verifiers: ['structured_output'] });
    expect(objectiveQuality(v, undefined).value).toBe(0);
  });

  it('groundedness caps a measured quality but never measures alone', () => {
    const request = {
      messages: [
        {
          role: 'system',
          content: '<untrusted_context_begin>\n[source 1 | store=s | file=f | score=0.9]\nThe dam was built between 1931 and 1936.\n<untrusted_context_end>',
        },
      ],
    };
    const v = verify('The dam was built between 1931 and 1936. The dam was painted bright purple in 1999.', request);
    expect(v.groundedness.supportedFraction).toBe(0.5);
    expect(objectiveQuality(v, 0.9)).toEqual({ value: 0.5, verifiers: ['groundedness'] });
    expect(objectiveQuality(v, undefined).value).toBeUndefined();
    expect(summarizeVerification(v)).toMatchObject({ covered: true, groundedness: { claims: 2, supported: 1 } });
  });

  it('an execution verdict averages with the judge, or measures alone', () => {
    const metadata = { consensusArtifacts: { verification: { method: 'execution_tests', decision: 'verified', confidence: 1 } } };
    const v = verify('def f(): pass', {}, metadata);
    expect(objectiveQuality(v, 0.6)).toEqual({ value: 0.8, verifiers: ['execution'] });
    expect(objectiveQuality(v, undefined).value).toBe(1);
  });
});
