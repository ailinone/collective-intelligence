// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import {
  MAX_CANDIDATE_CHARS,
  TRACE_SCHEMA_VERSION,
  buildTrainingTraceV2,
  type TraceBuildInput,
} from '../trace-v2';

function execution(modelId: string, text: string, overrides: Record<string, unknown> = {}) {
  return {
    modelId,
    modelName: modelId,
    provider: 'prov',
    role: 'voter',
    request: { messages: [] },
    response: {
      id: 'r',
      object: 'chat.completion',
      created: 0,
      model: modelId,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
    cost: 0.002,
    durationMs: 400,
    success: true,
    ...overrides,
  };
}

function input(overrides: Partial<TraceBuildInput> & { metadata?: Record<string, unknown> } = {}) {
  const { metadata, ...rest } = overrides;
  const executions = [execution('m-a', 'FINAL: 4'), execution('m-b', 'FINAL: 5')];
  const base = {
    requestId: 'run-1',
    request: { messages: [{ role: 'user', content: 'What is 2 + 2?' }] },
    result: {
      strategyUsed: 'consensus',
      modelsUsed: executions,
      finalResponse: executions[0].response,
      totalCost: 0.004,
      qualityScore: 0.9,
      metadata: metadata ?? {},
    },
    taskType: 'math',
    complexity: 'medium',
    totalDurationMs: 1200,
    policyAwareScore: {
      overall: 0.9,
      dimensions: { correctness: 1, completeness: 1, clarity: 1, efficiency: 1, relevance: 1 },
      confidence: 0.8,
      reasoning: [],
      method: 'llm-judge',
      policy: 'learning',
      judgeScore: 0.9,
      heuristicScore: 0.7,
    },
    consent: { version: 'terms-1', legalBasis: 'explicit_consent', includeContent: true },
    ...rest,
  };
  return base as unknown as TraceBuildInput;
}

describe('buildTrainingTraceV2 — shape', () => {
  it('writes the versioned schema with prompt, candidates, final, outcome and provenance', () => {
    const trace = buildTrainingTraceV2(input());
    expect(trace.schema_version).toBe(TRACE_SCHEMA_VERSION);
    expect(trace.request_id).toBe('run-1');
    expect(trace.prompt).toEqual({
      status: 'ok',
      messages: [{ role: 'user', content: 'What is 2 + 2?' }],
    });
    expect(trace.candidates).toHaveLength(2);
    expect(trace.candidates[0]).toMatchObject({
      model_id: 'm-a',
      provider_id: 'prov',
      selected: true,
      response: 'FINAL: 4',
      response_status: 'ok',
      cost_usd: 0.002,
      latency_ms: 400,
      input_tokens: 10,
      output_tokens: 5,
    });
    expect(trace.candidates[1].selected).toBe(false);
    expect(trace.final.response).toBe('FINAL: 4');
    expect(trace.outcome).toEqual({
      success: true,
      quality_score: 0.9,
      cost_usd: 0.004,
      latency_ms: 1200,
      total_tokens: 30,
    });
    expect(trace.score_provenance).toMatchObject({
      method: 'llm-judge',
      policy: 'learning',
      judge_failed: false,
      judge_score: 0.9,
      heuristic_score: 0.7,
      calibrated_against_verifier: false,
    });
    expect(trace.consent).toEqual({
      version: 'terms-1',
      legal_basis: 'explicit_consent',
      include_content: true,
    });
  });

  it('reserves the fields that are not written yet and says so', () => {
    const trace = buildTrainingTraceV2(input());
    expect(trace.embedding).toBeNull();
    expect(trace.decision).toMatchObject({ propensity: null, propensity_source: 'not_logged' });
  });

  it('carries no label when nothing verified or evaluated the answers', () => {
    const trace = buildTrainingTraceV2(input());
    for (const candidate of trace.candidates) {
      expect(candidate.label).toEqual({
        value: null,
        source: 'none',
        objective: false,
        weak: false,
      });
    }
    expect(trace.final.label.value).toBeNull();
  });
});

describe('buildTrainingTraceV2 — labels with provenance', () => {
  it('labels the verified voter and the final answer from the verifier, as objective', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            scoringMode: 'task_specific',
            verification: {
              decision: 'override_to_voter',
              method: 'numeric_equals',
              confidence: 1,
              verifiedModelId: 'm-a',
              synthesisVerified: false,
              source: 'external_spec',
            },
            participantOutputs: [
              { modelId: 'm-a', evaluatorVerdict: 'pass' },
              { modelId: 'm-b', evaluatorVerdict: 'fail' },
            ],
          },
        },
      })
    );
    expect(trace.candidates[0].label).toMatchObject({
      value: 'accepted',
      source: 'verifier',
      objective: true,
      weak: false,
      method: 'numeric_equals',
    });
    expect(trace.candidates[1].label).toMatchObject({
      value: 'rejected',
      source: 'task_specific_evaluator',
      objective: true,
    });
    expect(trace.final.label).toMatchObject({ value: 'accepted', source: 'verifier' });
  });

  it('labels a verified synthesis as the accepted final answer', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            verification: {
              decision: 'keep_synthesis',
              method: 'one_of',
              confidence: 1,
              synthesisVerified: true,
              source: 'external_spec',
            },
          },
        },
      })
    );
    expect(trace.final.label).toMatchObject({ value: 'accepted', objective: true });
  });

  it('does not accept the final answer when the verifier gave no signal', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            verification: {
              decision: 'no_signal',
              synthesisVerified: false,
              source: 'external_spec',
            },
          },
        },
      })
    );
    expect(trace.final.label.value).toBeNull();
  });

  it('marks a self-consistency oracle as weak and not objective, and never stores its answer', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            verification: {
              decision: 'override_to_voter',
              method: 'one_of',
              confidence: 0.7,
              verifiedModelId: 'm-a',
              synthesisVerified: false,
              source: 'internal_self_consistency',
              internalProvenance: {
                agreement: 0.75,
                modeAnswer: 'SECRET CUSTOMER ANSWER',
                parseableCount: 4,
                voterCount: 4,
              },
            },
          },
        },
      })
    );
    expect(trace.candidates[0].label).toMatchObject({
      value: 'accepted',
      source: 'verifier',
      weak: true,
      objective: false,
    });
    expect(JSON.stringify(trace)).not.toContain('SECRET CUSTOMER ANSWER');
    expect(trace.score_provenance.verification).toMatchObject({
      internalProvenance: { agreement: 0.75, parseableCount: 4, voterCount: 4 },
    });
  });

  it('a judge verdict is a label with its source but is not objective', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            scoringMode: 'llm_judge',
            participantOutputs: [{ modelId: 'm-a', evaluatorVerdict: 'pass' }],
          },
        },
      })
    );
    expect(trace.candidates[0].label).toMatchObject({
      value: 'accepted',
      source: 'llm_judge',
      objective: false,
    });
  });

  it('a heuristic or structural evaluator is not a label', () => {
    const trace = buildTrainingTraceV2(
      input({
        metadata: {
          consensusArtifacts: {
            scoringMode: 'heuristic_test_only',
            participantOutputs: [{ modelId: 'm-a', evaluatorVerdict: 'pass' }],
          },
        },
      })
    );
    expect(trace.candidates[0].label.value).toBeNull();
  });
});

describe('buildTrainingTraceV2 — content', () => {
  it('keeps metrics and labels but no text for an organization that did not allow content', () => {
    const trace = buildTrainingTraceV2(
      input({
        consent: { version: 'terms-1', legalBasis: 'contract', includeContent: false },
        metadata: {
          consensusArtifacts: {
            verification: {
              decision: 'override_to_voter',
              verifiedModelId: 'm-a',
              source: 'external_spec',
            },
          },
        },
      })
    );
    expect(trace.prompt).toEqual({ status: 'withheld_no_content_consent', messages: null });
    expect(trace.candidates.every((c) => c.response === null)).toBe(true);
    expect(trace.candidates[0].response_status).toBe('withheld_no_content_consent');
    expect(trace.final.response).toBeNull();
    expect(trace.candidates[0].label.value).toBe('accepted');
    expect(trace.candidates[0].cost_usd).toBe(0.002);
  });

  it('redacts PII in the prompt and in the answers', () => {
    const trace = buildTrainingTraceV2(
      input({ request: { messages: [{ role: 'user', content: 'Mail ana@example.com now' }] } })
    );
    expect(trace.prompt.messages).toEqual([{ role: 'user', content: 'Mail [REDACTED_EMAIL] now' }]);
    expect(trace.pii.redacted).toContain('email');
  });

  it('withholds the prompt, and says why, when PII survives redaction', () => {
    const trace = buildTrainingTraceV2(
      input({ request: { messages: [{ role: 'user', content: 'Call +49 30 1234 5678' }] } })
    );
    expect(trace.prompt).toEqual({ status: 'withheld_pii_residual', messages: null });
    expect(trace.pii.residual).toContain('phone');
    expect(JSON.stringify(trace)).not.toContain('1234 5678');
    // the rest of the row is intact
    expect(trace.candidates[0].response).toBe('FINAL: 4');
  });

  it('withholds, rather than truncates, a text that is too large', () => {
    const big = 'x '.repeat(MAX_CANDIDATE_CHARS);
    const executions = [execution('m-a', big)];
    const trace = buildTrainingTraceV2(
      input({
        result: {
          strategyUsed: 'single',
          modelsUsed: executions,
          finalResponse: executions[0].response,
          totalCost: 0,
          metadata: {},
        } as unknown as TraceBuildInput['result'],
      })
    );
    expect(trace.candidates[0].response).toBeNull();
    expect(trace.candidates[0].response_status).toBe('withheld_too_large');
  });

  it('takes the text of multimodal messages and ignores the rest', () => {
    const trace = buildTrainingTraceV2(
      input({
        request: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              ],
            },
          ],
        } as unknown as TraceBuildInput['request'],
      })
    );
    expect(trace.prompt.messages).toEqual([{ role: 'user', content: 'Describe this' }]);
  });

  it('does not mutate the request or the result it reads', () => {
    const source = input({
      request: { messages: [{ role: 'user', content: 'Mail ana@example.com' }] },
    });
    const before = JSON.stringify(source);
    buildTrainingTraceV2(source);
    expect(JSON.stringify(source)).toBe(before);
  });
});
