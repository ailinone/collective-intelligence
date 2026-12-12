// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Training Data Export Job — Unit Tests
 *
 * Tests the extraction pipeline that exports execution outcomes, shadow evaluations and collective
 * coordination runs as JSONL for model-stack training.
 *
 * The database is a small SQL router: each query is answered from the fixture that matches the
 * table it reads. It deliberately ignores WHERE and JOIN, so what these tests prove about consent
 * is what the job does in code with the rows it is handed (the SQL filter is a second layer).
 *
 * R0-33 changes what the older version of this file pinned: the export is opt-in. Outcomes that
 * the old tests expected to flow with no consent now need a granted consent, rows carry
 * `tenant_key`, and the free-text streams are redacted and measured.
 */

import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PEPPER = 'test-pepper';
const GRANT_DATE = new Date('2026-03-15T00:00:00Z');

type Row = Record<string, unknown>;

interface Fixture {
  consents: Row[];
  outcomes: Row[];
  shadow: Row[];
  runs: Row[];
  signals: Row[];
  traces: Row[];
  sweeps: Row[];
  /** Per stream: where the extraction state says the last run stopped. */
  cursors: Record<string, { watermark: Date; id: string | null }>;
  /** Answer page queries like the database does (keyset on created_at, row_id, LIMIT). */
  honorCursor: boolean;
}

let fixture: Fixture;
let exportDir: string;
const executed: string[] = [];
const executedValues: Array<{ sql: string; values: unknown[] }> = [];

const mockExecuteRaw = vi.fn();
const mockQueryRaw = vi.fn();
const mockTransaction = vi.fn();

function sqlOf(strings: TemplateStringsArray): string {
  return strings.join('?').replace(/\s+/g, ' ');
}

function consentRow(organizationId: string, overrides: Row = {}): Row {
  return {
    organization_id: organizationId,
    include_content: false,
    effective_from: GRANT_DATE,
    consent_version: 'terms-2026-11',
    legal_basis: 'explicit_consent',
    ...overrides,
  };
}

function outcomeRow(traceId: string, organizationId: string | null, overrides: Row = {}): Row {
  return {
    row_id: rowId(),
    decision_trace_id: traceId,
    organization_id: organizationId,
    strategy: 'debate',
    task_type: 'code-generation',
    complexity: 'high',
    quality_score: 0.88,
    quality_dimensions: { correctness: 0.9 },
    latency_ms: 3000,
    cost_usd: 0.05,
    total_tokens: 2000,
    success: true,
    feedback_iterations: 1,
    models_used: ['gpt-4o'],
    decision_source: 'triage',
    input_hash: 'abc123',
    created_at: new Date('2026-04-01T10:00:00Z'),
    ...overrides,
  };
}

function shadowRow(traceId: string, organizationId: string | null, overrides: Row = {}): Row {
  return {
    row_id: rowId(),
    decision_trace_id: traceId,
    organization_id: organizationId,
    task_type: 'general',
    complexity: 'low',
    chosen_strategy: 'single',
    chosen_quality: 0.7,
    shadow_strategy: 'debate',
    shadow_quality: 0.8,
    quality_regret: 0.1,
    winner_strategy: 'debate',
    created_at: new Date('2026-04-01T10:00:00Z'),
    ...overrides,
  };
}

function runRow(id: string, organizationId: string | null, overrides: Row = {}): Row {
  return {
    row_id: id,
    id,
    organization_id: organizationId,
    request_id: `req-${id.slice(0, 4)}`,
    strategy: 'debate',
    rounds: 2,
    stop_reason: 'converged',
    convergence_score: 0.9,
    decision_flip_rate: 0,
    dissent: 0,
    total_cost_usd: 0.1,
    total_latency_ms: 3000,
    total_tokens: 2500,
    final_decision_type: 'synthesis',
    final_confidence: 0.92,
    config: { maxRounds: 5 },
    metadata: { participatingModels: ['gpt-4o'] },
    created_at: new Date('2026-04-15T12:00:00Z'),
    ...overrides,
  };
}

function signalRow(runId: string, overrides: Row = {}): Row {
  return {
    run_id: runId,
    round: 0,
    agent_id: 'agent-1',
    model_id: 'openai/gpt-4o',
    provider_id: 'openai',
    role: 'solver',
    participant_index: null,
    parents: null,
    decision_type: 'recommendation',
    decision_value: { choice: 'option-A' },
    decision_confidence: 0.9,
    decision_rationale: 'Reasoning for option A.',
    sensitivities: [{ variable: 'cost', direction: 'minimize', confidence: 0.8 }],
    latency_ms: 2000,
    input_tokens: 800,
    output_tokens: 400,
    cost_usd: 0.05,
    created_at: new Date('2026-04-15T12:00:00Z'),
    ...overrides,
  };
}

function traceRow(requestId: string, organizationId: string, overrides: Row = {}): Row {
  return {
    row_id: rowId(),
    organization_id: organizationId,
    request_id: requestId,
    schema_version: 2,
    strategy: 'consensus',
    task_type: 'math',
    complexity: 'medium',
    prompt: { status: 'ok', messages: [{ role: 'user', content: 'What is 2 + 2?' }] },
    embedding: null,
    decision: {
      decision_source: null,
      propensity: null,
      propensity_source: 'not_logged',
      candidate_set: null,
    },
    candidates: [
      {
        index: 0,
        model_id: 'm-a',
        response: 'FINAL: 4',
        response_status: 'ok',
        selected: true,
        label: { value: 'accepted', source: 'verifier', objective: true, weak: false },
      },
      {
        index: 1,
        model_id: 'm-b',
        response: 'FINAL: 5',
        response_status: 'ok',
        selected: false,
        label: {
          value: 'rejected',
          source: 'task_specific_evaluator',
          objective: true,
          weak: false,
        },
      },
    ],
    final: {
      response: 'FINAL: 4',
      response_status: 'ok',
      label: { value: 'accepted', source: 'verifier', objective: true, weak: false },
    },
    outcome: {
      success: true,
      quality_score: 0.9,
      cost_usd: 0.01,
      latency_ms: 900,
      total_tokens: 120,
    },
    score_provenance: {
      method: 'llm-judge',
      policy: 'learning',
      calibrated_against_verifier: false,
    },
    audit_decision_source: 'bandit',
    audit_candidate_details: [{ strategy: 'consensus', score: 0.8 }],
    created_at: new Date('2026-04-16T09:00:00Z'),
    ...overrides,
  };
}

let rowCounter = 0;
function rowId(): string {
  rowCounter += 1;
  return `00000000-0000-4000-8000-${String(rowCounter).padStart(12, '0')}`;
}

/** The page of `rows` that the keyset query would return for its interpolated cursor. */
function pageOf(rows: Row[], values: unknown[]): Row[] {
  if (!fixture.honorCursor) return rows;
  const [watermark, cursorId, , limit] = values as [Date, string, Date, number];
  const key = (row: Row): [number, string] => [
    (row.created_at as Date).getTime(),
    (row.row_id ?? row.id) as string,
  ];
  return [...rows]
    .sort((a, b) => key(a)[0] - key(b)[0] || key(a)[1].localeCompare(key(b)[1]))
    .filter((row) => {
      const [ts, id] = key(row);
      return ts > watermark.getTime() || (ts === watermark.getTime() && id > cursorId);
    })
    .slice(0, limit);
}

function route(strings: TemplateStringsArray, values: unknown[]): Row[] {
  const sql = sqlOf(strings);
  if (sql.includes('FROM execution_outcomes')) return pageOf(fixture.outcomes, values);
  if (sql.includes('FROM shadow_evaluations')) return pageOf(fixture.shadow, values);
  if (sql.includes('FROM collective_runs')) return pageOf(fixture.runs, values);
  if (sql.includes('FROM collective_signals')) return fixture.signals;
  if (sql.includes('FROM training_trace_v2')) return pageOf(fixture.traces, values);
  if (sql.includes('FROM feedback_extraction_state')) {
    const cursor = fixture.cursors[String(values[0])];
    return [
      {
        last_watermark: cursor?.watermark ?? new Date('2026-03-01'),
        last_cursor_id: cursor?.id ?? null,
      },
    ];
  }
  if (sql.includes('erasure_sweep_until')) return fixture.sweeps;
  if (sql.includes('FROM training_data_consent')) return fixture.consents;
  throw new Error(`unrouted query: ${sql}`);
}

function exportedFiles(): string[] {
  return readdirSync(exportDir).filter((name) => name.endsWith('.jsonl'));
}

function linesOf(prefix: string): Row[] {
  const file = exportedFiles().find((name) => name.startsWith(prefix));
  if (!file) throw new Error(`no export file starting with ${prefix}`);
  return readFileSync(join(exportDir, file), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Row);
}

function allExportedText(): string {
  return readdirSync(exportDir)
    .map((name) => readFileSync(join(exportDir, name), 'utf8'))
    .join('\n');
}

function tenantKey(organizationId: string): string {
  return createHmac('sha256', PEPPER).update(`tenant:${organizationId}`).digest('hex').slice(0, 32);
}

beforeEach(() => {
  vi.resetModules();
  exportDir = mkdtempSync(join(tmpdir(), 'training-export-'));
  process.env.FEEDBACK_EXPORT_DIR = exportDir;
  // The exporter is fail-closed: it refuses to run without an explicit pepper.
  process.env.FEEDBACK_HASH_PEPPER = PEPPER;
  fixture = {
    consents: [],
    outcomes: [],
    shadow: [],
    runs: [],
    signals: [],
    traces: [],
    sweeps: [],
    cursors: {},
    honorCursor: false,
  };
  executed.length = 0;
  executedValues.length = 0;
  mockExecuteRaw
    .mockReset()
    .mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      executed.push(sqlOf(strings));
      executedValues.push({ sql: sqlOf(strings), values });
      return 0;
    });
  mockQueryRaw
    .mockReset()
    .mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) =>
      route(strings, values)
    );
  mockTransaction
    .mockReset()
    .mockImplementation(async (operations: Array<Promise<unknown>>) => Promise.all(operations));

  vi.doMock('@/database/client', () => ({
    prisma: {
      $executeRaw: mockExecuteRaw,
      $queryRaw: mockQueryRaw,
      $transaction: mockTransaction,
    },
  }));
  vi.doMock('@/utils/logger', () => ({
    logger: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
  }));
  vi.doMock('node-cron', () => ({
    default: { schedule: vi.fn() },
  }));
});

afterEach(() => {
  rmSync(exportDir, { recursive: true, force: true });
  delete process.env.FEEDBACK_EXPORT_DIR;
});

describe('Training Data Export Job', () => {
  describe('runTrainingDataExport', () => {
    it('refuses to run when FEEDBACK_HASH_PEPPER is not set (fail-closed)', async () => {
      delete process.env.FEEDBACK_HASH_PEPPER;
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await expect(runTrainingDataExport()).rejects.toThrow(/FEEDBACK_HASH_PEPPER/);
      // The gate must fire before any DB access.
      expect(mockQueryRaw).not.toHaveBeenCalled();
    });

    it('aborts, writing nothing, when the consent decisions cannot be read', async () => {
      mockQueryRaw.mockImplementation(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (sqlOf(strings).includes('FROM training_data_consent')) {
            throw new Error('relation "training_data_consent" does not exist');
          }
          return route(strings, values);
        }
      );
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await expect(runTrainingDataExport()).rejects.toThrow(/training_data_consent/);
      expect(exportedFiles()).toEqual([]);
    });

    it('produces extraction manifest with correct structure', async () => {
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest).toHaveProperty('extraction_id');
      expect(manifest).toHaveProperty('extracted_at');
      expect(manifest.outcomes.row_count).toBe(0);
      expect(manifest.shadow.row_count).toBe(0);
      expect(manifest.collective.runs.row_count).toBe(0);
      expect(manifest.collective.signals.row_count).toBe(0);
      expect(manifest.outcomes.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.collective.signals.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(manifest.watermarks.collective.start).toBeDefined();
      expect(manifest.watermarks.collective.end).toBeDefined();
      expect(manifest.traces_v2.row_count).toBe(0);
      expect(manifest.backlog).toEqual({
        outcomes: false,
        shadow: false,
        collective: false,
        traces_v2: false,
      });
      expect(manifest.consent.policy).toBe('opt-in');
      expect(manifest.consent.organizations_granted).toBe(0);
      // Nothing was scanned, so nothing is called clean.
      expect(manifest.pii.status).toBe('not_scanned');
    });

    it('handles empty database gracefully', async () => {
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.outcomes.row_count).toBe(0);
      expect(manifest.shadow.row_count).toBe(0);
      expect(manifest.collective.runs.row_count).toBe(0);
      expect(manifest.collective.signals.row_count).toBe(0);
    });
  });

  describe('opt-in (R0-33)', () => {
    function everyStreamWithRowsOf(...organizations: Array<string | null>): void {
      organizations.forEach((org, i) => {
        fixture.outcomes.push(outcomeRow(`req-out-${i}`, org));
        fixture.shadow.push(shadowRow(`req-shadow-${i}`, org));
        const runId = `1111111${i}-1111-4111-8111-111111111111`;
        fixture.runs.push(runRow(runId, org));
        fixture.signals.push(signalRow(runId));
      });
    }

    it('writes 0 rows for an organization without opt-in, in every file', async () => {
      everyStreamWithRowsOf(ORG_A);
      // ORG_A has no granted consent.
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest.outcomes.row_count).toBe(0);
      expect(manifest.shadow.row_count).toBe(0);
      expect(manifest.collective.runs.row_count).toBe(0);
      expect(manifest.collective.signals.row_count).toBe(0);
      expect(manifest.consent.streams.outcomes.skipped_no_consent).toBe(1);
      expect(manifest.consent.streams.shadow.skipped_no_consent).toBe(1);
      expect(manifest.consent.streams.collective_runs.skipped_no_consent).toBe(1);
      for (const file of exportedFiles()) {
        expect(readFileSync(join(exportDir, file), 'utf8')).toBe('');
      }
    });

    it('exports only the organization that opted in when two share a page', async () => {
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = [outcomeRow('req-a', ORG_A), outcomeRow('req-b', ORG_B)];
      fixture.shadow = [shadowRow('req-a', ORG_A), shadowRow('req-b', ORG_B)];
      fixture.runs = [
        runRow('11111111-1111-4111-8111-111111111111', ORG_A),
        runRow('22222222-2222-4222-8222-222222222222', ORG_B),
      ];
      fixture.signals = [
        signalRow('11111111-1111-4111-8111-111111111111'),
        signalRow('22222222-2222-4222-8222-222222222222'),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest.outcomes.row_count).toBe(1);
      expect(manifest.shadow.row_count).toBe(1);
      expect(manifest.collective.runs.row_count).toBe(1);
      expect(manifest.consent.tenants_exported).toBe(1);
      for (const prefix of [
        'feedback-outcomes',
        'feedback-shadow',
        'feedback-collective-runs',
        'feedback-collective-signals',
      ]) {
        for (const row of linesOf(prefix)) {
          expect(row.tenant_key).toBe(tenantKey(ORG_A));
          expect(row.consent_version).toBe('terms-2026-11');
        }
      }
      expect(allExportedText()).not.toContain(tenantKey(ORG_B));
    });

    it('never exports an outcome that has no organization', async () => {
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = [outcomeRow('req-orphan', null)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.outcomes.row_count).toBe(0);
      expect(manifest.consent.streams.outcomes.skipped_no_consent).toBe(1);
    });

    it('does not retroactively export data created before the grant took effect', async () => {
      fixture.consents = [consentRow(ORG_A, { effective_from: new Date('2026-04-10T00:00:00Z') })];
      fixture.outcomes = [
        outcomeRow('req-old', ORG_A, { created_at: new Date('2026-04-01T10:00:00Z') }),
        outcomeRow('req-new', ORG_A, { created_at: new Date('2026-04-12T10:00:00Z') }),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.outcomes.row_count).toBe(1);
      expect(linesOf('feedback-outcomes')[0].created_at).toBe('2026-04-12T10:00:00.000Z');
    });

    it('never exports organization or user identifiers, and hashes trace ids', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.outcomes = [outcomeRow('sensitive-trace-id-12345', ORG_A)];
      fixture.runs = [
        runRow('33333333-3333-4333-8333-333333333333', ORG_A, { request_id: 'sensitive-req-id' }),
      ];
      fixture.signals = [signalRow('33333333-3333-4333-8333-333333333333')];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      const text = allExportedText() + JSON.stringify(manifest);
      expect(text).not.toContain(ORG_A);
      expect(text).not.toContain('organization_id');
      expect(text).not.toContain('sensitive-trace-id-12345');
      expect(text).not.toContain('sensitive-req-id');
      expect(text).not.toContain('33333333-3333-4333-8333-333333333333');
      expect(linesOf('feedback-outcomes')[0].trace_id_hash).toMatch(/^[a-f0-9]{16}$/);
    });

    it('advances the watermark past rows it skipped, so they are not read again', async () => {
      fixture.consents = [];
      fixture.outcomes = [outcomeRow('req-b', ORG_B)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();
      expect(executed.some((sql) => sql.includes('INSERT INTO feedback_extraction_state'))).toBe(
        true
      );
      // ...and wrote no extraction log row, because nothing was exported.
      expect(executed.some((sql) => sql.includes('INSERT INTO feedback_extraction_log'))).toBe(
        false
      );
    });
  });

  describe('content and PII (R0-33)', () => {
    const RUN = '44444444-4444-4444-8444-444444444444';

    it('withholds free text of an organization that did not allow content', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: false })];
      fixture.runs = [
        runRow(RUN, ORG_A, { metadata: { criticalVariables: ['customer secret plan'] } }),
      ];
      fixture.signals = [
        signalRow(RUN, { decision_value: { responseText: 'the customer prompt' } }),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest.collective.runs.row_count).toBe(1);
      expect(manifest.collective.signals.row_count).toBe(1);
      const run = linesOf('feedback-collective-runs')[0];
      const signal = linesOf('feedback-collective-signals')[0];
      expect(run.metadata).toBeNull();
      expect(run.content_included).toBe(false);
      expect(signal.decision_value).toBeNull();
      expect(signal.decision_rationale).toBeNull();
      expect(signal.sensitivities).toEqual([]);
      expect(signal.content_included).toBe(false);
      expect(allExportedText()).not.toContain('customer');
    });

    it('redacts what it can and measures it: pii.status is derived, not declared', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.runs = [runRow(RUN, ORG_A)];
      fixture.signals = [
        signalRow(RUN, { decision_rationale: 'Write to jane.doe@example.com about it.' }),
        signalRow(RUN, { agent_id: 'agent-2' }),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      const signals = linesOf('feedback-collective-signals');
      expect(signals).toHaveLength(2);
      expect(JSON.stringify(signals)).not.toContain('jane.doe@example.com');
      expect(JSON.stringify(signals)).toContain('[REDACTED_EMAIL]');
      expect(manifest.pii.streams.collective_signals.rows_scanned).toBe(2);
      expect(manifest.pii.streams.collective_signals.rows_redacted).toBe(1);
      expect(manifest.pii.streams.collective_signals.residual_rate).toBe(0);
      expect(manifest.pii.status).toBe('redacted');
      expect(manifest.pii.recall_measured).toBe(false);
    });

    it('is `clean` only when rows were scanned and none needed redaction', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.runs = [runRow(RUN, ORG_A)];
      fixture.signals = [signalRow(RUN)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.pii.status).toBe('clean');
    });

    it('drops a row that still carries PII after redaction and reports the residual rate', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.runs = [runRow(RUN, ORG_A)];
      fixture.signals = [
        // an international number the redaction patterns do not know
        signalRow(RUN, { decision_rationale: 'Call +49 30 1234 5678 tomorrow.' }),
        signalRow(RUN, { agent_id: 'agent-2' }),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest.collective.signals.row_count).toBe(1);
      expect(allExportedText()).not.toContain('1234 5678');
      expect(manifest.pii.streams.collective_signals.rows_dropped_residual).toBe(1);
      expect(manifest.pii.streams.collective_signals.residual_rate).toBe(0.5);
      expect(manifest.pii.status).toBe('residual_above_limit');
    });

    it('passes shadowEnsemble inside decision_value through untouched', async () => {
      const SHADOW_SNAPSHOT = {
        kind: 'success',
        role: 'moderator',
        scheduler: 'mock-cascade-24-tiered',
        reason: 'task-type-match',
        confidence: 0.92,
        aggregationMethod: 'weighted_bayesian_majority',
        totalVotes: 4,
        tiersActivated: [1],
        shortCircuited: true,
        divergence: {
          sameRole: true,
          sameReason: false,
          bothAgreeOnSchedulerFamily: false,
          shadowConfidence: 0.92,
        },
        latencyMs: 42,
      };
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.runs = [runRow(RUN, ORG_A)];
      fixture.signals = [
        signalRow(RUN, {
          decision_value: {
            text: 'synthesized response',
            schedulerName: 'fixed-state-machine',
            decisionReason: 'heuristic-default',
            shadowEnsemble: SHADOW_SNAPSHOT,
          },
        }),
      ];
      const { runTrainingDataExport, _testing } = await import('../training-data-export-job');
      await runTrainingDataExport();

      expect(_testing.lastSignalRecords).toHaveLength(1);
      const value = _testing.lastSignalRecords[0].decision_value as { shadowEnsemble?: unknown };
      expect(value.shadowEnsemble).toEqual(SHADOW_SNAPSHOT);
    });

    it('passes participant_index and parents through (null stays null)', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.runs = [runRow(RUN, ORG_A)];
      fixture.signals = [
        signalRow(RUN, {
          participant_index: null,
          parents: [
            { round: 1, agentId: 'planner-turn-1' },
            { round: 2, agentId: 'solver-turn-2' },
          ],
        }),
      ];
      const { runTrainingDataExport, _testing } = await import('../training-data-export-job');
      await runTrainingDataExport();

      expect(_testing.lastSignalRecords[0].participant_index).toBeNull();
      expect(_testing.lastSignalRecords[0].parents).toEqual([
        { round: 1, agentId: 'planner-turn-1' },
        { round: 2, agentId: 'solver-turn-2' },
      ]);
    });

    it('does not query signals when no run was exported', async () => {
      fixture.consents = [];
      fixture.runs = [runRow(RUN, ORG_A)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();
      const sqls = mockQueryRaw.mock.calls.map((call) => sqlOf(call[0] as TemplateStringsArray));
      expect(sqls.some((sql) => sql.includes('FROM collective_signals'))).toBe(false);
    });
  });

  describe('revocation and erasure (R0-33)', () => {
    const RUN = '55555555-5555-4555-8555-555555555555';

    function seedBothOrganizations(): void {
      fixture.consents = [
        consentRow(ORG_A, { include_content: true }),
        consentRow(ORG_B, { include_content: true }),
      ];
      fixture.outcomes = [outcomeRow('req-a', ORG_A), outcomeRow('req-b', ORG_B)];
      fixture.shadow = [shadowRow('req-a', ORG_A), shadowRow('req-b', ORG_B)];
      fixture.runs = [runRow(RUN, ORG_A), runRow('66666666-6666-4666-8666-666666666666', ORG_B)];
      fixture.signals = [signalRow(RUN), signalRow('66666666-6666-4666-8666-666666666666')];
    }

    function countRowsOf(key: string): number {
      return exportedFiles().reduce(
        (total, file) =>
          total +
          readFileSync(join(exportDir, file), 'utf8')
            .split('\n')
            .filter((line) => line.includes(`"tenant_key":"${key}"`)).length,
        0
      );
    }

    it('leaves 0 rows of a tenant after its erasure and keeps the other tenant', async () => {
      seedBothOrganizations();
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();
      expect(countRowsOf(tenantKey(ORG_A))).toBeGreaterThan(0);
      expect(countRowsOf(tenantKey(ORG_B))).toBeGreaterThan(0);
      const rowsOfB = countRowsOf(tenantKey(ORG_B));

      const { eraseTenantTrainingData } = await import('@/services/training-consent-service');
      const result = await eraseTenantTrainingData(ORG_A, null);

      expect(result.rowsRemoved).toBeGreaterThan(0);
      expect(countRowsOf(tenantKey(ORG_A))).toBe(0);
      expect(countRowsOf(tenantKey(ORG_B))).toBe(rowsOfB);
    });

    it('keeps the manifest checksums true after an erasure', async () => {
      seedBothOrganizations();
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();

      const { eraseTenantTrainingData } = await import('@/services/training-consent-service');
      await eraseTenantTrainingData(ORG_A, null);

      const manifestFile = readdirSync(exportDir).find((n) => n.startsWith('extraction-manifest'));
      const manifest = JSON.parse(readFileSync(join(exportDir, manifestFile as string), 'utf8'));
      for (const entry of [
        manifest.outcomes,
        manifest.shadow,
        manifest.collective.runs,
        manifest.collective.signals,
        manifest.traces_v2,
      ] as Array<{ file: string; row_count: number; sha256: string }>) {
        const content = readFileSync(join(exportDir, entry.file), 'utf8');
        expect(createHash('sha256').update(content).digest('hex')).toBe(entry.sha256);
        expect(content.split('\n').filter((l) => l.length > 0)).toHaveLength(entry.row_count);
      }
      expect(manifest.erasures.length).toBeGreaterThan(0);
      expect(JSON.stringify(manifest)).not.toContain(tenantKey(ORG_A));
    });

    it('re-runs the erasure of a swept tenant at the end of an export (race with a running export)', async () => {
      // The export reads consent for ORG_A (granted when the run started)...
      seedBothOrganizations();
      // ...and the organization revoked in the meantime: its sweep is pending.
      fixture.sweeps = [{ organization_id: ORG_A }];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();

      expect(countRowsOf(tenantKey(ORG_A))).toBe(0);
      expect(countRowsOf(tenantKey(ORG_B))).toBeGreaterThan(0);
    });
  });

  describe('training traces v2 (R1-44)', () => {
    const REQ = 'req-trace-1';

    it('exports the trace of a consenting organization, joined to its outcome by the hashed id', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.outcomes = [outcomeRow(REQ, ORG_A)];
      fixture.traces = [traceRow(REQ, ORG_A)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      expect(manifest.traces_v2.row_count).toBe(1);
      const [outcome] = linesOf('feedback-outcomes');
      const [trace] = linesOf('feedback-traces-v2');
      expect(trace.trace_id_hash).toBe(outcome.trace_id_hash);
      expect(trace.tenant_key).toBe(tenantKey(ORG_A));
      expect(trace.content_included).toBe(true);
      expect((trace.prompt as { messages: unknown[] }).messages).toHaveLength(1);
      const candidates = trace.candidates as Array<{ label: { source: string; value: string } }>;
      expect(candidates.map((c) => c.label.value)).toEqual(['accepted', 'rejected']);
      expect(candidates[0].label.source).toBe('verifier');
      expect(trace.score_provenance).toMatchObject({ method: 'llm-judge' });
      // the candidate set of the decision comes from the decision audit
      expect(trace.decision).toMatchObject({
        decision_source: 'bandit',
        candidate_set: [{ strategy: 'consensus', score: 0.8 }],
        propensity: null,
        propensity_source: 'not_logged',
      });
      expect(allExportedText()).not.toContain(REQ);
      expect(allExportedText()).not.toContain(ORG_A);
    });

    it('writes 0 trace rows for an organization without opt-in', async () => {
      fixture.traces = [traceRow(REQ, ORG_B)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.traces_v2.row_count).toBe(0);
      expect(manifest.consent.streams.traces_v2.skipped_no_consent).toBe(1);
      expect(readFileSync(join(exportDir, manifest.traces_v2.file), 'utf8')).toBe('');
    });

    it('withholds the content of a trace when the grant no longer allows content, keeping the labels', async () => {
      // the trace was written under a grant that allowed content; the grant was since narrowed
      fixture.consents = [consentRow(ORG_A, { include_content: false })];
      fixture.traces = [traceRow(REQ, ORG_A)];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();

      const [trace] = linesOf('feedback-traces-v2');
      expect(trace.content_included).toBe(false);
      expect(trace.prompt).toEqual({ status: 'withheld_no_content_consent', messages: null });
      const candidates = trace.candidates as Array<Record<string, unknown>>;
      expect(candidates.every((c) => c.response === null)).toBe(true);
      expect((candidates[0].label as { value: string }).value).toBe('accepted');
      expect(allExportedText()).not.toContain('What is 2 + 2?');
      expect(allExportedText()).not.toContain('FINAL: 4');
    });

    it('drops a trace whose text still carries PII after redaction', async () => {
      fixture.consents = [consentRow(ORG_A, { include_content: true })];
      fixture.traces = [
        traceRow(REQ, ORG_A, {
          prompt: {
            status: 'ok',
            messages: [{ role: 'user', content: 'Call me on +49 30 1234 5678' }],
          },
        }),
        traceRow('req-trace-2', ORG_A),
      ];
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();
      expect(manifest.traces_v2.row_count).toBe(1);
      expect(manifest.pii.streams.traces_v2.rows_dropped_residual).toBe(1);
      expect(allExportedText()).not.toContain('1234 5678');
    });
  });

  describe('cursor and files (R1-44)', () => {
    const SAME_INSTANT = new Date('2026-04-01T10:00:00Z');
    const MAX_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

    function savedCursor(type: string): { watermark: Date; id: string } | undefined {
      const call = [...executedValues]
        .reverse()
        .find(
          (c) => c.sql.includes('INSERT INTO feedback_extraction_state') && c.values[0] === type
        );
      return call ? { watermark: call.values[1] as Date, id: call.values[2] as string } : undefined;
    }

    afterEach(() => {
      vi.useRealTimers();
      delete process.env.FEEDBACK_EXPORT_BATCH_SIZE;
      delete process.env.FEEDBACK_EXPORT_MAX_PAGES;
    });

    it('reads every page and loses none of the rows that share a timestamp at a page boundary', async () => {
      process.env.FEEDBACK_EXPORT_BATCH_SIZE = '2';
      fixture.honorCursor = true;
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = ['a', 'b', 'c', 'd', 'e'].map((t) =>
        outcomeRow(`req-${t}`, ORG_A, { created_at: SAME_INSTANT })
      );
      const { runTrainingDataExport } = await import('../training-data-export-job');
      const manifest = await runTrainingDataExport();

      const rows = linesOf('feedback-outcomes');
      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((r) => r.trace_id_hash)).size).toBe(5);
      expect(manifest.backlog.outcomes).toBe(false);
      // a drained stream moves its cursor to the cutoff, past every id
      expect(savedCursor('outcomes')?.id).toBe(MAX_ID);
    });

    it('stops at the page limit, reports the backlog and resumes where it stopped', async () => {
      process.env.FEEDBACK_EXPORT_BATCH_SIZE = '2';
      process.env.FEEDBACK_EXPORT_MAX_PAGES = '1';
      fixture.honorCursor = true;
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = ['a', 'b', 'c', 'd', 'e'].map((t, i) =>
        outcomeRow(`req-${t}`, ORG_A, { created_at: new Date(SAME_INSTANT.getTime() + i * 1000) })
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-04-02T12:00:00Z'));
      let mod = await import('../training-data-export-job');
      const first = await mod.runTrainingDataExport();
      expect(first.outcomes.row_count).toBe(2);
      expect(first.backlog.outcomes).toBe(true);

      // the next run starts from the saved cursor
      const saved = savedCursor('outcomes') as { watermark: Date; id: string };
      expect(saved.id).not.toBe(MAX_ID);
      fixture.cursors.outcomes = saved;
      vi.setSystemTime(new Date('2026-04-02T12:00:01Z'));
      vi.resetModules();
      mod = await import('../training-data-export-job');
      const second = await mod.runTrainingDataExport();
      expect(second.outcomes.row_count).toBe(2);
      expect(second.outcomes.file).not.toBe(first.outcomes.file);
      const seen = [first, second].flatMap((m) =>
        readFileSync(join(exportDir, m.outcomes.file), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => (JSON.parse(l) as Row).trace_id_hash as string)
      );
      expect(new Set(seen).size).toBe(4);
    });

    it('a second run on the same day does not overwrite the first (own files per run)', async () => {
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = [outcomeRow('req-a', ORG_A)];
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-04-02T02:00:00Z'));
      let mod = await import('../training-data-export-job');
      const first = await mod.runTrainingDataExport();
      fixture.outcomes = [outcomeRow('req-b', ORG_A)];
      vi.setSystemTime(new Date('2026-04-02T09:00:00Z'));
      vi.resetModules();
      mod = await import('../training-data-export-job');
      const second = await mod.runTrainingDataExport();

      expect(second.outcomes.file).not.toBe(first.outcomes.file);
      expect(readFileSync(join(exportDir, first.outcomes.file), 'utf8')).toContain(
        '"trace_id_hash"'
      );
      expect(exportedFiles().filter((f) => f.startsWith('feedback-outcomes'))).toHaveLength(2);
    });

    it('treats a legacy watermark (no cursor id) as consumed up to its timestamp', async () => {
      fixture.cursors.outcomes = { watermark: new Date('2026-03-20T00:00:00Z'), id: null };
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await runTrainingDataExport();
      const outcomesQuery = mockQueryRaw.mock.calls.find((call) =>
        sqlOf(call[0] as TemplateStringsArray).includes('FROM execution_outcomes')
      ) as unknown[];
      expect(outcomesQuery[2]).toBe(MAX_ID);
    });

    it('leaves no partial file and does not advance the cursor when a page fails', async () => {
      fixture.consents = [consentRow(ORG_A)];
      fixture.outcomes = [outcomeRow('req-a', ORG_A)];
      mockQueryRaw.mockImplementation(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (sqlOf(strings).includes('FROM shadow_evaluations')) throw new Error('db gone');
          return route(strings, values);
        }
      );
      const { runTrainingDataExport } = await import('../training-data-export-job');
      await expect(runTrainingDataExport()).rejects.toThrow(/db gone/);

      expect(readdirSync(exportDir).filter((n) => n.endsWith('.part'))).toEqual([]);
      expect(savedCursor('shadow')).toBeUndefined();
      expect(readdirSync(exportDir).some((n) => n.startsWith('extraction-manifest'))).toBe(false);
    });
  });
});
