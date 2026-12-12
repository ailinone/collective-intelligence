// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Capture and storage of training traces v2 (R1-44).
 *
 * `captureTrainingTraceV2` is called by the engine when a request finishes. It does nothing, and
 * reads nothing of the request, unless the organization currently allows training; it never
 * throws and never delays the response. Content (prompt, answers) is only kept for organizations
 * that also allowed content, redacted, and withheld when it is too large or a residual PII scan
 * still finds something (trace-v2.ts).
 *
 * Writes use raw SQL, like the other training tables, so the code does not depend on a regenerated
 * client.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { trainingTraceCaptureTotal } from '@/utils/metrics';
import { getTrainingEligibility } from '@/services/training-consent-service';
import { feedbackPepper, tenantKeyFor } from './tenant-key';
import { buildTrainingTraceV2, type TraceBuildInput, type TrainingTraceV2 } from './trace-v2';

const log = logger.child({ component: 'training-trace-store' });

export type CaptureResult =
  'captured' | 'skipped_no_consent' | 'skipped_disabled' | 'skipped_no_pepper' | 'error';

export function isTraceCaptureEnabled(): boolean {
  return process.env.TRAINING_TRACE_V2_ENABLED !== 'false';
}

export type CaptureInput = Omit<TraceBuildInput, 'consent'> & {
  organizationId: string | undefined;
};

/** Build and store the trace of a finished request. Never throws. */
export async function captureTrainingTraceV2(input: CaptureInput): Promise<CaptureResult> {
  let result: CaptureResult = 'error';
  try {
    result = await capture(input);
  } catch (error) {
    log.warn({ error: String(error), requestId: input.requestId }, 'Training trace capture failed');
  }
  try {
    trainingTraceCaptureTotal.inc({ result });
  } catch {
    // a metric must never reach the request
  }
  return result;
}

async function capture(input: CaptureInput): Promise<CaptureResult> {
  if (!isTraceCaptureEnabled()) return 'skipped_disabled';
  const eligibility = await getTrainingEligibility(input.organizationId);
  if (!eligibility.granted || !input.organizationId || !eligibility.consentVersion) {
    return 'skipped_no_consent';
  }
  const pepper = feedbackPepper();
  if (!pepper) return 'skipped_no_pepper';

  const trace = buildTrainingTraceV2({
    ...input,
    consent: {
      version: eligibility.consentVersion,
      legalBasis: eligibility.legalBasis,
      includeContent: eligibility.includeContent,
    },
  });
  await insertTrainingTraceV2(
    input.organizationId,
    tenantKeyFor(input.organizationId, pepper),
    trace
  );
  return 'captured';
}

export async function insertTrainingTraceV2(
  organizationId: string,
  tenantKey: string,
  trace: TrainingTraceV2
): Promise<void> {
  const json = (value: unknown): string => JSON.stringify(value);
  await prisma.$executeRaw`
    INSERT INTO training_trace_v2 (
      schema_version, organization_id, tenant_key, request_id, strategy, task_type, complexity,
      consent, prompt, embedding, decision, candidates, final, outcome, score_provenance, pii
    ) VALUES (
      ${trace.schema_version}, ${organizationId}::uuid, ${tenantKey}, ${trace.request_id},
      ${trace.strategy}, ${trace.task_type}, ${trace.complexity},
      ${json(trace.consent)}::jsonb, ${json(trace.prompt)}::jsonb, NULL,
      ${json(trace.decision)}::jsonb, ${json(trace.candidates)}::jsonb, ${json(trace.final)}::jsonb,
      ${json(trace.outcome)}::jsonb, ${json(trace.score_provenance)}::jsonb, ${json(trace.pii)}::jsonb
    )
    ON CONFLICT (request_id) DO NOTHING
  `;
}

export function traceRetentionDays(): number {
  const parsed = Number(process.env.TRAINING_TRACE_RETENTION_DAYS ?? 90);
  return Number.isFinite(parsed) && parsed >= 7 ? Math.floor(parsed) : 90;
}

/**
 * Delete traces older than the retention window, in bounded batches. Prompt text is kept no longer
 * than the training use needs it; the export reads each row within a day of its creation.
 */
export async function purgeExpiredTraces(maxBatches = 20, batchSize = 5_000): Promise<number> {
  let total = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const removed = Number(
      await prisma.$executeRaw`
        DELETE FROM training_trace_v2
        WHERE id IN (
          SELECT id FROM training_trace_v2
          WHERE created_at < NOW() - (${traceRetentionDays()}::int * INTERVAL '1 day')
          LIMIT ${batchSize}
        )
      `
    );
    total += removed;
    if (removed < batchSize) break;
  }
  return total;
}
