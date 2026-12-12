// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The engine's capture of training traces v2: nothing is read or written for an organization that
 * did not allow training, and a failure never reaches the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const mockExecuteRaw = vi.fn();
const mockEligibility = vi.fn();
const inc = vi.fn();

function input(overrides: Record<string, unknown> = {}) {
  const response = {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [
      { index: 0, message: { role: 'assistant', content: 'FINAL: 4' }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  return {
    organizationId: ORG,
    requestId: 'run-1',
    request: { messages: [{ role: 'user', content: 'What is 2 + 2?' }] },
    result: {
      strategyUsed: 'single',
      modelsUsed: [
        {
          modelId: 'm',
          modelName: 'm',
          role: 'solo',
          request: {},
          response,
          cost: 0,
          durationMs: 5,
          success: true,
        },
      ],
      finalResponse: response,
      totalCost: 0,
      qualityScore: 0.8,
      metadata: {},
    },
    totalDurationMs: 10,
    policyAwareScore: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  process.env.FEEDBACK_HASH_PEPPER = 'test-pepper';
  mockExecuteRaw.mockReset().mockResolvedValue(1);
  mockEligibility.mockReset().mockResolvedValue({
    granted: true,
    includeContent: true,
    consentVersion: 'terms-1',
    legalBasis: 'explicit_consent',
  });
  inc.mockReset();
  vi.doMock('@/database/client', () => ({ prisma: { $executeRaw: mockExecuteRaw } }));
  vi.doMock('@/services/training-consent-service', () => ({
    getTrainingEligibility: mockEligibility,
  }));
  vi.doMock('@/utils/metrics', () => ({ trainingTraceCaptureTotal: { inc } }));
  vi.doMock('@/utils/logger', () => ({
    logger: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
  }));
});

afterEach(() => {
  delete process.env.TRAINING_TRACE_V2_ENABLED;
  delete process.env.TRAINING_TRACE_RETENTION_DAYS;
});

describe('captureTrainingTraceV2', () => {
  it('stores one row for an organization that allowed training', async () => {
    const { captureTrainingTraceV2 } = await import('../trace-store');
    expect(await captureTrainingTraceV2(input() as never)).toBe('captured');
    expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mockExecuteRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(strings.join('?')).toContain('INSERT INTO training_trace_v2');
    expect(strings.join('?')).toContain('ON CONFLICT (request_id) DO NOTHING');
    expect(values).toContain('run-1');
    expect(values).toContain(ORG);
    expect(inc).toHaveBeenCalledWith({ result: 'captured' });
  });

  it('does nothing, and reads nothing of the request, for an organization without consent', async () => {
    mockEligibility.mockResolvedValue({
      granted: false,
      includeContent: false,
      consentVersion: null,
      legalBasis: null,
    });
    const { captureTrainingTraceV2 } = await import('../trace-store');
    const request = new Proxy(
      {},
      {
        get: () => {
          throw new Error('request was read');
        },
      }
    );
    expect(await captureTrainingTraceV2(input({ request }) as never)).toBe('skipped_no_consent');
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('does nothing when the request has no organization', async () => {
    const { captureTrainingTraceV2 } = await import('../trace-store');
    expect(await captureTrainingTraceV2(input({ organizationId: undefined }) as never)).toBe(
      'skipped_no_consent'
    );
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('can be switched off', async () => {
    process.env.TRAINING_TRACE_V2_ENABLED = 'false';
    const { captureTrainingTraceV2 } = await import('../trace-store');
    expect(await captureTrainingTraceV2(input() as never)).toBe('skipped_disabled');
    expect(mockEligibility).not.toHaveBeenCalled();
  });

  it('writes nothing without the export pepper (no tenant key, no way to erase)', async () => {
    delete process.env.FEEDBACK_HASH_PEPPER;
    const { captureTrainingTraceV2 } = await import('../trace-store');
    expect(await captureTrainingTraceV2(input() as never)).toBe('skipped_no_pepper');
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('never throws: a database failure is a result, not an error in the request', async () => {
    mockExecuteRaw.mockRejectedValue(new Error('connection lost'));
    const { captureTrainingTraceV2 } = await import('../trace-store');
    await expect(captureTrainingTraceV2(input() as never)).resolves.toBe('error');
    expect(inc).toHaveBeenCalledWith({ result: 'error' });
  });

  it('never throws when the consent read fails, and a broken metric does not matter', async () => {
    mockEligibility.mockRejectedValue(new Error('boom'));
    inc.mockImplementation(() => {
      throw new Error('metric broken');
    });
    const { captureTrainingTraceV2 } = await import('../trace-store');
    await expect(captureTrainingTraceV2(input() as never)).resolves.toBe('error');
  });
});

describe('retention', () => {
  it('purges in bounded batches and stops at a short batch', async () => {
    mockExecuteRaw
      .mockResolvedValueOnce(5000)
      .mockResolvedValueOnce(5000)
      .mockResolvedValueOnce(12);
    const { purgeExpiredTraces } = await import('../trace-store');
    expect(await purgeExpiredTraces()).toBe(10012);
    expect(mockExecuteRaw).toHaveBeenCalledTimes(3);
  });

  it('refuses a retention under a week', async () => {
    process.env.TRAINING_TRACE_RETENTION_DAYS = '1';
    const { traceRetentionDays } = await import('../trace-store');
    expect(traceRetentionDays()).toBe(90);
  });
});
