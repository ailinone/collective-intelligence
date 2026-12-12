// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Export of agent trajectories to the training flywheel (R3-12, with the consent of R0-33).
 *
 * A finished agent run becomes one JSONL record in the training export directory, next to the
 * other export files, ONLY when all of these hold:
 *  - AGENT_TRAJECTORY_EXPORT is on (default off);
 *  - the organization granted training use WITH content (training-consent-service);
 *  - the export pepper exists (the record carries the tenant key, never the organization id).
 * The record has no user id, no organization id, no run id (a pseudonymous trajectory id
 * instead), and no memory block. Every string is redacted; a record in which the redactor still
 * finds a secret or personal identifier afterwards is dropped, not exported. Records carry
 * `tenant_key` like the rest of the export, so revoking consent erases them with the same sweep
 * (core/training-data/erasure.ts reads every top-level *.jsonl of the directory).
 */

import { createHmac } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getTrainingEligibility } from '@/services/training-consent-service';
import { resolveExportDir } from '@/core/training-data/export-dir';
import { feedbackPepper, tenantKeyFor } from '@/core/training-data/tenant-key';
import { redactDeep, redactSensitive } from '@/utils/secret-redaction';
import { logger } from '@/utils/logger';
import type { AgentRunResult } from '@/core/agents/agent-loop';

const log = logger.child({ component: 'agent-trajectory-export' });

type TrajectoryExportOutcome =
  | { exported: true; file: string }
  | { exported: false; reason: 'disabled' | 'not_successful' | 'no_training_consent' | 'no_pepper' | 'pii_detected' };

function isTrajectoryExportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AGENT_TRAJECTORY_EXPORT?.trim().toLowerCase() === 'on';
}

interface TrajectoryInput {
  organizationId: string;
  run: Pick<AgentRunResult, 'runId' | 'stopReason' | 'messages' | 'steps' | 'citations'>;
  /** Content to leave out of the record (the run's memory block). */
  exclude?: readonly string[];
  nowMs?: number;
}

/** The record as exported; null when the redactor still finds sensitive data in it. */
export function buildTrajectoryRecord(input: TrajectoryInput, tenantKey: string, pepper: string, consentVersion: string): Record<string, unknown> | null {
  const excluded = new Set(input.exclude ?? []);
  const messages = input.run.messages
    .filter((message) => !excluded.has(message.content))
    .map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.name ? { name: message.name } : {}),
      ...(message.toolCalls && message.toolCalls.length > 0
        ? { tool_calls: message.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments })) }
        : {}),
    }));
  const record = redactDeep({
    schema: 'agent_trajectory.v1',
    tenant_key: tenantKey,
    consent_version: consentVersion,
    trajectory_id: createHmac('sha256', pepper).update(`trajectory:${input.run.runId}`).digest('hex').slice(0, 32),
    stop_reason: input.run.stopReason,
    citations_resolved: input.run.citations?.citationResolved ?? null,
    tool_calls: input.run.steps.flatMap((step) => step.toolCalls.map((call) => ({ name: call.name, success: call.success }))),
    messages,
    exported_at: new Date(input.nowMs ?? Date.now()).toISOString(),
  });
  // The redaction placeholders match no rule, so anything still found is data the rules missed
  // in their first pass (overlaps); such a record is not exported.
  const { kinds } = redactSensitive(JSON.stringify({ ...record, tenant_key: '', trajectory_id: '', exported_at: '' }));
  return kinds.length === 0 ? record : null;
}

export async function exportAgentTrajectory(input: TrajectoryInput): Promise<TrajectoryExportOutcome> {
  if (!isTrajectoryExportEnabled()) return { exported: false, reason: 'disabled' };
  if (input.run.stopReason !== 'success') return { exported: false, reason: 'not_successful' };
  const eligibility = await getTrainingEligibility(input.organizationId);
  if (!eligibility.granted || !eligibility.includeContent || !eligibility.consentVersion) {
    return { exported: false, reason: 'no_training_consent' };
  }
  const pepper = feedbackPepper();
  if (!pepper) return { exported: false, reason: 'no_pepper' };
  const record = buildTrajectoryRecord(input, tenantKeyFor(input.organizationId, pepper), pepper, eligibility.consentVersion);
  if (!record) {
    log.warn('agent trajectory dropped: sensitive data remained after redaction');
    return { exported: false, reason: 'pii_detected' };
  }
  const dir = resolveExportDir();
  mkdirSync(dir, { recursive: true });
  const day = new Date(input.nowMs ?? Date.now()).toISOString().slice(0, 10);
  const file = join(dir, `agent-trajectories-${day}.jsonl`);
  appendFileSync(file, `${JSON.stringify(record)}\n`);
  return { exported: true, file };
}
