// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Training Data Export Job
 *
 * Closes the feedback loop between ci/api execution data and model-stack training.
 * Extracts execution outcomes, shadow evaluations, collective coordination runs and the v2
 * training traces as JSONL files that the model-stack Python pipeline can consume for SFT and DPO
 * training.
 *
 * Design:
 * - Opt-in only (R0-33): a row of an organization is exported only if the organization has a
 *   granted `training_data_consent`, and only if the row was created at or after the grant.
 *   No consent, no row: unattributable rows (no organization) are never exported either.
 * - Every row carries `tenant_key` (an HMAC of the organization id), so a tenant can be found and
 *   erased from the files (erasure.ts). The organization id and the user id are never exported.
 * - Free text is exported only for organizations that also allowed content, is redacted, and is
 *   scanned a second time; rows that still carry detectable PII are dropped. The manifest records
 *   what was measured and derives `pii.status` from it (pii-measure.ts).
 * - Keyset cursor (R1-44): each stream resumes from `(created_at, id)`, reads pages until it is
 *   drained or reaches FEEDBACK_EXPORT_MAX_PAGES, and writes its own files per run (named with the
 *   extraction id), so a second run in the same day never overwrites the first and rows that share
 *   a timestamp at a page boundary are neither skipped nor read twice. A file is written as
 *   `.part` and renamed when complete; the cursor only advances after the rename. A crash between
 *   the two repeats rows on the next run (at-least-once): consumers dedupe on the hashed ids.
 * - Trace IDs are hashed with a pepper
 * - Writes to a configurable output directory (shared volume or local path)
 * - Produces an extraction manifest with SHA-256 checksums
 *
 * Schedule: 02:00 UTC daily (before benchmark at 03:00 and evaluation at 04:00), executed by the
 * worker through register-scheduled-jobs.ts. Override: FEEDBACK_EXPORT_CRON env var
 *
 * Output files (RUN is `YYYY-MM-DD-<epoch ms of the run>`):
 * - feedback-outcomes-RUN.jsonl          (execution outcomes for SFT)
 * - feedback-shadow-RUN.jsonl            (shadow evaluations for DPO)
 * - feedback-collective-runs-RUN.jsonl / feedback-collective-signals-RUN.jsonl
 * - feedback-traces-v2-RUN.jsonl         (prompt, candidates, labels, provenance)
 * - extraction-manifest-RUN.json         (checksums, row counts, cursors, consent and PII)
 */

import cron, { type ScheduledTask } from 'node-cron';
import { createHash } from 'crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'fs';
import { basename, join } from 'path';
import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import {
  trainingDataExportBacklog,
  trainingDataExportDuration,
  trainingDataExportRowsTotal,
  trainingDataExportErrors,
} from '@/utils/metrics';
import {
  eraseTenantTrainingData,
  listErasureSweeps,
  listGrantedConsents,
  type GrantedConsent,
} from '@/services/training-consent-service';
import {
  DEFAULT_RESIDUAL_LIMIT,
  PII_DETECTOR_NAME,
  PiiTally,
  sanitizeForTraining,
  worstPiiStatus,
  type PiiManifest,
  type PiiStatus,
} from '@/core/training-data/pii-measure';
import { tenantKeyFor } from '@/core/training-data/tenant-key';
import { purgeExpiredTraces } from '@/core/training-data/trace-store';

const log = logger.child({ component: 'training-data-export' });

function residualLimit(): number {
  const parsed = Number(process.env.FEEDBACK_PII_RESIDUAL_LIMIT ?? DEFAULT_RESIDUAL_LIMIT);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : DEFAULT_RESIDUAL_LIMIT;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const CONFIG = {
  enabled: process.env.FEEDBACK_EXPORT_ENABLED !== 'false',
  cronSchedule: process.env.FEEDBACK_EXPORT_CRON || '0 2 * * *',
  outputDir: process.env.FEEDBACK_EXPORT_DIR || './data/feedback-export',
  // Rows per page and pages per stream per run. 50 pages of 10,000 rows is 500,000 rows a run;
  // a stream that stops at the limit reports a backlog (metric + manifest) and resumes next run.
  batchSize: positiveInt(process.env.FEEDBACK_EXPORT_BATCH_SIZE, 10_000),
  maxPages: positiveInt(process.env.FEEDBACK_EXPORT_MAX_PAGES, 50),
  // Traces carry text (prompts and every candidate answer), so their pages are small; the page
  // limit is scaled so a run still covers the same number of rows.
  traceBatchSize: positiveInt(process.env.FEEDBACK_EXPORT_TRACE_BATCH_SIZE, 500),
  // SHA-256 pepper for hashing trace IDs (prevents reversal). No default:
  // a publicly known pepper makes the hashes reversible by dictionary attack,
  // so the export refuses to run without an explicit value (fail-closed).
  hashPepper: process.env.FEEDBACK_HASH_PEPPER || null,
  // Only export data older than this (avoids inflight data)
  safetyMarginMs: 3_600_000, // 1 hour
};

let cronJob: ScheduledTask | null = null;

const MIN_UUID = '00000000-0000-0000-0000-000000000000';
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

type StreamType = 'outcomes' | 'shadow' | 'collective' | 'traces_v2';

// ─── Types ──────────────────────────────────────────────────────────────────

/** Fields every exported row carries so a tenant can be found and erased. */
interface TenantStamp {
  tenant_key: string;
  consent_version: string;
}

interface OutcomeRecord extends TenantStamp {
  trace_id_hash: string;
  strategy: string;
  task_type: string;
  complexity: string;
  quality_score: number | null;
  quality_dimensions: Record<string, number> | null;
  latency_ms: number;
  cost_usd: number;
  total_tokens: number;
  success: boolean;
  feedback_iterations: number;
  models_used: string[];
  decision_source: string | null;
  input_hash: string | null;
  created_at: string;
}

interface ShadowRecord extends TenantStamp {
  trace_id_hash: string;
  task_type: string;
  complexity: string;
  chosen_strategy: string;
  chosen_quality: number;
  shadow_strategy: string;
  shadow_quality: number;
  quality_regret: number;
  winner_strategy: string;
  created_at: string;
}

interface CollectiveRunExportRecord extends TenantStamp {
  run_id_hash: string;
  request_id_hash: string | null;
  strategy: string;
  rounds: number;
  stop_reason: string;
  convergence_score: number;
  decision_flip_rate: number;
  dissent: number;
  total_cost_usd: number;
  total_latency_ms: number;
  total_tokens: number;
  final_decision_type: string | null;
  final_confidence: number | null;
  config: unknown;
  metadata: unknown;
  /** False when the organization did not allow content: metadata is withheld. */
  content_included: boolean;
  created_at: string;
}

interface CollectiveSignalExportRecord extends TenantStamp {
  run_id_hash: string;
  round: number;
  agent_id: string;
  model_id: string;
  provider_id: string;
  role: string | null;
  participant_index: number | null;
  parents: unknown;
  decision_type: string;
  decision_value: unknown;
  decision_confidence: number;
  decision_rationale: string | null;
  sensitivities: unknown;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  /** False when the organization did not allow content: value, rationale and sensitivities are withheld. */
  content_included: boolean;
  created_at: string;
}

/** One v2 trace as exported: `trace_id_hash` joins it to the outcome row of the same request. */
interface TraceV2ExportRecord extends TenantStamp {
  schema_version: number;
  trace_id_hash: string;
  strategy: string;
  task_type: string | null;
  complexity: string | null;
  prompt: unknown;
  embedding: unknown;
  decision: Record<string, unknown>;
  candidates: unknown;
  final: unknown;
  outcome: unknown;
  score_provenance: unknown;
  content_included: boolean;
  created_at: string;
}

/** What the consent filter did to one stream. */
interface StreamConsentStats {
  rows_read: number;
  rows_exported: number;
  skipped_no_consent: number;
}

interface FileEntry {
  file: string;
  row_count: number;
  sha256: string;
}

interface CursorRange {
  start: string;
  end: string;
  /** Cursor id paired with `end`. */
  end_id: string;
}

interface ExtractionManifest {
  extraction_id: string;
  extracted_at: string;
  outcomes: FileEntry;
  shadow: FileEntry;
  collective: { runs: FileEntry; signals: FileEntry };
  traces_v2: FileEntry;
  watermarks: {
    outcomes: CursorRange;
    shadow: CursorRange;
    collective: CursorRange;
    traces_v2: CursorRange;
  };
  /** A stream with rows left after the page limit (resumes on the next run). */
  backlog: Record<StreamType, boolean>;
  /** Opt-in policy applied to this run (R0-33). */
  consent: {
    policy: 'opt-in';
    organizations_granted: number;
    tenants_exported: number;
    streams: {
      outcomes: StreamConsentStats;
      shadow: StreamConsentStats;
      collective_runs: StreamConsentStats;
      traces_v2: StreamConsentStats;
    };
  };
  /** Measured PII handling for the free-text streams (R0-33). `status` is derived, never declared. */
  pii: {
    status: PiiStatus;
    detector: string;
    recall_measured: false;
    residual_limit: number;
    streams: {
      collective_runs: PiiManifest;
      collective_signals: PiiManifest;
      traces_v2: PiiManifest;
    };
  };
}

interface Cursor {
  watermark: Date;
  id: string;
}

interface PagedRow {
  created_at: Date;
  row_id: string;
}

interface PagedResult {
  start: Cursor;
  end: Cursor;
  drained: boolean;
  rowsRead: number;
}

interface StreamResult {
  file: FileEntry;
  paged: PagedResult;
  stats: StreamConsentStats;
  rowsExported: number;
}

// ─── Test-only state ─────────────────────────────────────────────────────────
//
// _testing.lastSignalRecords is populated on every runTrainingDataExport()
// call so unit tests can assert on the records produced (pre-serialization)
// without mocking fs. Production callers MUST NOT rely on this — it's
// scoped to the most recent call and gets clobbered on the next run.
export const _testing: { lastSignalRecords: CollectiveSignalExportRecord[] } = {
  lastSignalRecords: [],
};

// ─── Output files ───────────────────────────────────────────────────────────

/**
 * An export file written as `<name>.part` and renamed to `<name>` on commit, with its SHA-256
 * computed while it is written. A reader never sees a half-written file under its final name.
 */
class ExportFile {
  private readonly part: string;
  private readonly hash = createHash('sha256');
  private fd: number | null;
  rows = 0;

  constructor(readonly path: string) {
    this.part = `${path}.part`;
    this.fd = openSync(this.part, 'w');
  }

  writeLine(line: string): void {
    if (this.fd === null) throw new Error('export file is closed');
    const chunk = `${line}\n`;
    writeSync(this.fd, chunk);
    this.hash.update(chunk);
    this.rows += 1;
  }

  commit(): { rowCount: number; sha256: string } {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
    renameSync(this.part, this.path);
    return { rowCount: this.rows, sha256: this.hash.digest('hex') };
  }

  abort(): void {
    try {
      if (this.fd !== null) closeSync(this.fd);
    } catch {
      // already closed
    }
    this.fd = null;
    try {
      unlinkSync(this.part);
    } catch {
      // never created or already removed
    }
  }
}

// ─── Core Export ─────────────────────────────────────────────────────────────

export async function runTrainingDataExport(): Promise<ExtractionManifest> {
  if (!CONFIG.hashPepper) {
    throw new Error(
      'FEEDBACK_HASH_PEPPER is not set — refusing to export training data. ' +
        'Trace-ID hashes would be reversible with a known/default pepper; set the env var to enable the export.'
    );
  }
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const stamp = Date.now();
  const extractionId = `extract-${dateStr}-${stamp}`;
  const runTag = `${dateStr}-${stamp}`;
  const cutoff = new Date(now.getTime() - CONFIG.safetyMarginMs);

  // The decision of each organization is read before any row is. A failure to read it (missing
  // table, database error) aborts the run: nothing is exported without knowing who agreed.
  const consents = await listGrantedConsents();
  const exportedTenants = new Set<string>();

  // Ensure output directory exists
  if (!existsSync(CONFIG.outputDir)) {
    mkdirSync(CONFIG.outputDir, { recursive: true });
  }
  const pathOf = (kind: string): string =>
    join(CONFIG.outputDir, `feedback-${kind}-${runTag}.jsonl`);

  log.info(
    {
      extractionId,
      cutoff: cutoff.toISOString(),
      outputDir: CONFIG.outputDir,
      organizationsGranted: consents.size,
    },
    'Starting training data export'
  );

  const timed = async <T>(stream: string, work: () => Promise<T>): Promise<T> => {
    const timer = trainingDataExportDuration.startTimer({ stream });
    try {
      return await work();
    } catch (err) {
      trainingDataExportErrors.inc({ stream, stage: 'fetch' });
      throw err;
    } finally {
      timer();
    }
  };

  const outcomes = await timed('outcomes', () =>
    extractOutcomes(extractionId, cutoff, pathOf('outcomes'), consents, exportedTenants)
  );
  trainingDataExportRowsTotal.inc({ stream: 'outcomes' }, outcomes.rowsExported);

  const shadow = await timed('shadow', () =>
    extractShadowEvals(extractionId, cutoff, pathOf('shadow'), consents, exportedTenants)
  );
  trainingDataExportRowsTotal.inc({ stream: 'shadow' }, shadow.rowsExported);

  const collective = await timed('collective', () =>
    extractCollective(
      extractionId,
      cutoff,
      pathOf('collective-runs'),
      pathOf('collective-signals'),
      consents,
      exportedTenants
    )
  );
  trainingDataExportRowsTotal.inc({ stream: 'collective_runs' }, collective.runs.file.row_count);
  trainingDataExportRowsTotal.inc(
    { stream: 'collective_signals' },
    collective.signals.file.row_count
  );

  const traces = await timed('traces_v2', () =>
    extractTraces(extractionId, cutoff, pathOf('traces-v2'), consents, exportedTenants)
  );
  trainingDataExportRowsTotal.inc({ stream: 'traces_v2' }, traces.rowsExported);

  // ── Write manifest ──────────────────────────────────────────────────
  const limit = residualLimit();
  const piiStatus = worstPiiStatus([
    collective.piiRuns.status,
    collective.piiSignals.status,
    traces.pii.status,
  ]);
  if (piiStatus === 'residual_above_limit') {
    log.error(
      {
        extractionId,
        runs: collective.piiRuns.residual_rate,
        signals: collective.piiSignals.residual_rate,
        traces: traces.pii.residual_rate,
        limit,
      },
      'Residual PII rate above the limit — the rows that carried it were dropped; do not train on this extraction before it is reviewed'
    );
    trainingDataExportErrors.inc({ stream: 'export', stage: 'pii_residual' });
  }

  const range = (result: PagedResult): CursorRange => ({
    start: result.start.watermark.toISOString(),
    end: result.end.watermark.toISOString(),
    end_id: result.end.id,
  });
  const backlog: Record<StreamType, boolean> = {
    outcomes: !outcomes.paged.drained,
    shadow: !shadow.paged.drained,
    collective: !collective.paged.drained,
    traces_v2: !traces.paged.drained,
  };
  for (const [stream, behind] of Object.entries(backlog)) {
    trainingDataExportBacklog.set({ stream }, behind ? 1 : 0);
  }

  const manifest: ExtractionManifest = {
    extraction_id: extractionId,
    extracted_at: now.toISOString(),
    outcomes: outcomes.file,
    shadow: shadow.file,
    collective: { runs: collective.runs.file, signals: collective.signals.file },
    traces_v2: traces.file,
    watermarks: {
      outcomes: range(outcomes.paged),
      shadow: range(shadow.paged),
      collective: range(collective.paged),
      traces_v2: range(traces.paged),
    },
    backlog,
    consent: {
      policy: 'opt-in',
      organizations_granted: consents.size,
      tenants_exported: exportedTenants.size,
      streams: {
        outcomes: outcomes.stats,
        shadow: shadow.stats,
        collective_runs: collective.runs.stats,
        traces_v2: traces.stats,
      },
    },
    pii: {
      status: piiStatus,
      detector: PII_DETECTOR_NAME,
      recall_measured: false,
      residual_limit: limit,
      streams: {
        collective_runs: collective.piiRuns,
        collective_signals: collective.piiSignals,
        traces_v2: traces.pii,
      },
    },
  };

  const manifestFile = join(CONFIG.outputDir, `extraction-manifest-${runTag}.json`);
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  // An organization that revoked while this run was in flight may have rows in the files just
  // written: its erasure is repeated until its sweep window closes.
  await sweepPendingErasures();
  await purgeOldTraces();

  log.info(
    {
      extractionId,
      outcomesCount: outcomes.file.row_count,
      shadowCount: shadow.file.row_count,
      collectiveRunsCount: collective.runs.file.row_count,
      collectiveSignalsCount: collective.signals.file.row_count,
      tracesCount: traces.file.row_count,
      backlog,
      tenantsExported: exportedTenants.size,
      piiStatus,
      outputDir: CONFIG.outputDir,
    },
    'Training data export completed'
  );

  return manifest;
}

async function sweepPendingErasures(): Promise<void> {
  try {
    for (const organizationId of await listErasureSweeps()) {
      const result = await eraseTenantTrainingData(organizationId);
      if (result.rowsRemoved > 0 || result.tracesRemoved > 0) {
        log.warn(
          { organizationId, rowsRemoved: result.rowsRemoved, tracesRemoved: result.tracesRemoved },
          'Erasure sweep removed rows written by an export that was running at the revocation'
        );
      }
    }
  } catch (err) {
    trainingDataExportErrors.inc({ stream: 'export', stage: 'erasure_sweep' });
    log.error({ error: String(err) }, 'Erasure sweep failed');
  }
}

async function purgeOldTraces(): Promise<void> {
  try {
    const removed = await purgeExpiredTraces();
    if (removed > 0) log.info({ removed }, 'Expired training traces purged');
  } catch (err) {
    log.warn({ error: String(err) }, 'Training trace retention purge failed');
  }
}

// ─── Consent filter ─────────────────────────────────────────────────────────

/**
 * The consent that covers a row, or null. A row without an organization, of an organization that
 * did not grant, or created before the grant took effect, is not exported.
 */
function consentFor(
  consents: Map<string, GrantedConsent>,
  organizationId: string | null | undefined,
  createdAt: Date
): GrantedConsent | null {
  if (!organizationId) return null;
  const consent = consents.get(organizationId);
  if (!consent || createdAt < consent.effectiveFrom) return null;
  return consent;
}

function stampFor(
  organizationId: string,
  consent: GrantedConsent,
  exportedTenants: Set<string>
): TenantStamp {
  const tenantKey = tenantKeyFor(organizationId, CONFIG.hashPepper);
  exportedTenants.add(tenantKey);
  return { tenant_key: tenantKey, consent_version: consent.consentVersion };
}

// ─── Cursor and paging ──────────────────────────────────────────────────────

async function readCursor(type: StreamType): Promise<Cursor> {
  const rows = await prisma.$queryRaw<
    Array<{ last_watermark: Date; last_cursor_id?: string | null }>
  >`
    SELECT last_watermark, last_cursor_id FROM feedback_extraction_state
    WHERE extraction_type = ${type}
  `;
  const row = rows[0];
  return {
    watermark: row?.last_watermark ?? new Date('1970-01-01'),
    // A watermark written before cursors existed means "everything at that timestamp was read".
    id: row?.last_cursor_id ?? MAX_UUID,
  };
}

async function saveCursor(
  type: StreamType,
  extractionId: string,
  cursor: Cursor,
  rowsExported: number
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO feedback_extraction_state (
      extraction_type, last_watermark, last_cursor_id, last_extraction_id, rows_extracted, updated_at
    ) VALUES (
      ${type}, ${cursor.watermark}, ${cursor.id}, ${extractionId}, ${BigInt(rowsExported)}, NOW()
    )
    ON CONFLICT (extraction_type) DO UPDATE SET
      last_watermark = EXCLUDED.last_watermark,
      last_cursor_id = EXCLUDED.last_cursor_id,
      last_extraction_id = EXCLUDED.last_extraction_id,
      rows_extracted = feedback_extraction_state.rows_extracted + ${BigInt(rowsExported)},
      updated_at = NOW()
  `;
}

async function logExtraction(
  logId: string,
  type: StreamType,
  watermarkStart: Date,
  watermarkEnd: Date,
  rowCount: number,
  filePath: string,
  sha256: string
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO feedback_extraction_log (
      extraction_id, extraction_type, watermark_start, watermark_end,
      row_count, file_path, file_sha256
    ) VALUES (
      ${logId}, ${type}, ${watermarkStart}, ${watermarkEnd},
      ${rowCount}, ${filePath}, ${sha256}
    )
  `;
}

function isAfter(a: PagedRow, b: Cursor): boolean {
  return a.created_at > b.watermark || (+a.created_at === +b.watermark && a.row_id > b.id);
}

/**
 * Read pages from `start` until a short page (the stream is drained: everything up to the cutoff
 * was looked at, rows of organizations without consent included) or the page limit. The cursor
 * returned is the last row read; a drained stream moves it to the cutoff, so rows that were
 * skipped are not read again.
 */
async function readPages<Row extends PagedRow>(
  start: Cursor,
  cutoff: Date,
  fetchPage: (cursor: Cursor) => Promise<Row[]>,
  handlePage: (rows: Row[]) => Promise<void>,
  pageSize: number = CONFIG.batchSize,
  maxPages: number = CONFIG.maxPages
): Promise<PagedResult> {
  let cursor = start;
  let rowsRead = 0;
  let drained = false;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchPage(cursor);
    rowsRead += rows.length;
    if (rows.length > 0) {
      await handlePage(rows);
      for (const row of rows) {
        if (isAfter(row, cursor)) cursor = { watermark: row.created_at, id: row.row_id };
      }
    }
    if (rows.length < pageSize) {
      drained = true;
      break;
    }
  }
  if (drained && cutoff >= cursor.watermark) cursor = { watermark: cutoff, id: MAX_UUID };
  return { start, end: cursor, drained, rowsRead };
}

/** Commit the files of a stream, advance its cursor, and write the audit rows. */
async function finishStream(
  type: StreamType,
  extractionId: string,
  paged: PagedResult,
  files: Array<{ id: string; file: ExportFile }>
): Promise<Array<FileEntry>> {
  const committed = files.map(({ id, file }) => ({ id, file, ...file.commit() }));
  const exported = committed[0]?.rowCount ?? 0;
  await saveCursor(type, extractionId, paged.end, exported);
  for (const entry of committed) {
    if (entry.rowCount > 0) {
      await logExtraction(
        `${extractionId}-${entry.id}`,
        type,
        paged.start.watermark,
        paged.end.watermark,
        entry.rowCount,
        entry.file.path,
        entry.sha256
      );
    }
  }
  return committed.map((entry) => ({
    file: basename(entry.file.path),
    row_count: entry.rowCount,
    sha256: entry.sha256,
  }));
}

// ─── Outcome Extraction ─────────────────────────────────────────────────────

async function extractOutcomes(
  extractionId: string,
  cutoff: Date,
  outputFile: string,
  consents: Map<string, GrantedConsent>,
  exportedTenants: Set<string>
): Promise<StreamResult> {
  const start = await readCursor('outcomes');
  const file = new ExportFile(outputFile);
  const stats: StreamConsentStats = { rows_read: 0, rows_exported: 0, skipped_no_consent: 0 };

  try {
    // INNER JOINs on purpose: an outcome with no decision audit has no organization, and an
    // organization without a granted consent has no right to be here. The consent check is
    // applied again in code below, so a change to this query cannot widen the export by itself.
    const paged = await readPages(
      start,
      cutoff,
      (cursor) => prisma.$queryRaw<OutcomeRow[]>`
        SELECT
          eo.id::text AS row_id,
          eo.decision_trace_id,
          da.organization_id::text AS organization_id,
          eo.strategy,
          da.task_type,
          da.complexity,
          eo.quality_score,
          eo.quality_dimensions,
          eo.latency_ms,
          eo.cost_usd,
          eo.total_tokens,
          eo.success,
          eo.feedback_iterations,
          eo.models_used,
          da.decision_source,
          da.input_hash,
          eo.created_at
        FROM execution_outcomes eo
        JOIN decision_audit da ON da.request_id = eo.decision_trace_id
        JOIN training_data_consent c
          ON c.organization_id = da.organization_id
         AND c.status = 'granted'
         AND eo.created_at >= c.effective_from
        WHERE (eo.created_at, eo.id) > (${cursor.watermark}, ${cursor.id}::uuid)
          AND eo.created_at <= ${cutoff}
        ORDER BY eo.created_at ASC, eo.id ASC
        LIMIT ${CONFIG.batchSize}
      `,
      async (rows) => {
        stats.rows_read += rows.length;
        for (const row of rows) {
          const consent = consentFor(consents, row.organization_id, row.created_at);
          if (!consent || !row.organization_id) {
            stats.skipped_no_consent += 1;
            continue;
          }
          const record: OutcomeRecord = {
            trace_id_hash: hashTraceId(row.decision_trace_id),
            ...stampFor(row.organization_id, consent, exportedTenants),
            strategy: row.strategy,
            task_type: row.task_type ?? 'general',
            complexity: row.complexity ?? 'medium',
            quality_score: row.quality_score ? Number(row.quality_score) : null,
            quality_dimensions: row.quality_dimensions as Record<string, number> | null,
            latency_ms: row.latency_ms,
            cost_usd: Number(row.cost_usd),
            total_tokens: row.total_tokens,
            success: row.success,
            feedback_iterations: row.feedback_iterations,
            models_used: row.models_used,
            decision_source: row.decision_source,
            input_hash: row.input_hash,
            created_at: row.created_at.toISOString(),
          };
          file.writeLine(JSON.stringify(record));
          stats.rows_exported += 1;
        }
      }
    );
    const [entry] = await finishStream('outcomes', extractionId, paged, [{ id: 'outcomes', file }]);
    return { file: entry, paged, stats, rowsExported: stats.rows_exported };
  } catch (err) {
    file.abort();
    throw err;
  }
}

interface OutcomeRow extends PagedRow {
  decision_trace_id: string;
  organization_id: string | null;
  strategy: string;
  task_type: string | null;
  complexity: string | null;
  quality_score: number | null;
  quality_dimensions: unknown;
  latency_ms: number;
  cost_usd: number;
  total_tokens: number;
  success: boolean;
  feedback_iterations: number;
  models_used: string[];
  decision_source: string | null;
  input_hash: string | null;
}

// ─── Shadow Evaluation Extraction ───────────────────────────────────────────

interface ShadowRow extends PagedRow {
  decision_trace_id: string;
  organization_id: string | null;
  task_type: string;
  complexity: string;
  chosen_strategy: string;
  chosen_quality: number;
  shadow_strategy: string;
  shadow_quality: number;
  quality_regret: number;
  winner_strategy: string;
}

async function extractShadowEvals(
  extractionId: string,
  cutoff: Date,
  outputFile: string,
  consents: Map<string, GrantedConsent>,
  exportedTenants: Set<string>
): Promise<StreamResult> {
  const start = await readCursor('shadow');
  const file = new ExportFile(outputFile);
  const stats: StreamConsentStats = { rows_read: 0, rows_exported: 0, skipped_no_consent: 0 };

  try {
    const paged = await readPages(
      start,
      cutoff,
      (cursor) => prisma.$queryRaw<ShadowRow[]>`
        SELECT
          se.id::text AS row_id,
          se.decision_trace_id, da.organization_id::text AS organization_id,
          se.task_type, se.complexity,
          se.chosen_strategy, se.chosen_quality, se.shadow_strategy, se.shadow_quality,
          se.quality_regret, se.winner_strategy, se.created_at
        FROM shadow_evaluations se
        JOIN decision_audit da ON da.request_id = se.decision_trace_id
        JOIN training_data_consent c
          ON c.organization_id = da.organization_id
         AND c.status = 'granted'
         AND se.created_at >= c.effective_from
        WHERE (se.created_at, se.id) > (${cursor.watermark}, ${cursor.id}::uuid)
          AND se.created_at <= ${cutoff}
        ORDER BY se.created_at ASC, se.id ASC
        LIMIT ${CONFIG.batchSize}
      `,
      async (rows) => {
        stats.rows_read += rows.length;
        for (const row of rows) {
          const consent = consentFor(consents, row.organization_id, row.created_at);
          if (!consent || !row.organization_id) {
            stats.skipped_no_consent += 1;
            continue;
          }
          const record: ShadowRecord = {
            trace_id_hash: hashTraceId(row.decision_trace_id),
            ...stampFor(row.organization_id, consent, exportedTenants),
            task_type: row.task_type,
            complexity: row.complexity,
            chosen_strategy: row.chosen_strategy,
            chosen_quality: Number(row.chosen_quality),
            shadow_strategy: row.shadow_strategy,
            shadow_quality: Number(row.shadow_quality),
            quality_regret: Number(row.quality_regret),
            winner_strategy: row.winner_strategy,
            created_at: row.created_at.toISOString(),
          };
          file.writeLine(JSON.stringify(record));
          stats.rows_exported += 1;
        }
      }
    );
    const [entry] = await finishStream('shadow', extractionId, paged, [{ id: 'shadow', file }]);
    return { file: entry, paged, stats, rowsExported: stats.rows_exported };
  } catch (err) {
    file.abort();
    throw err;
  }
}

// ─── Collective Coordination Extraction (F3.3) ──────────────────────────────

interface RunRow extends PagedRow {
  id: string;
  organization_id: string | null;
  request_id: string | null;
  strategy: string;
  rounds: number;
  stop_reason: string;
  convergence_score: number;
  decision_flip_rate: number;
  dissent: number;
  total_cost_usd: number;
  total_latency_ms: number;
  total_tokens: number;
  final_decision_type: string | null;
  final_confidence: number | null;
  config: unknown;
  metadata: unknown;
}

interface SignalRow {
  run_id: string;
  round: number;
  agent_id: string;
  model_id: string;
  provider_id: string;
  role: string | null;
  participant_index: number | null;
  parents: unknown;
  decision_type: string;
  decision_value: unknown;
  decision_confidence: number;
  decision_rationale: string | null;
  sensitivities: unknown;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  created_at: Date;
}

/**
 * Extracts Ailin¹ Collective Coordination Layer runs + their per-agent signals
 * for downstream training (e.g. ailin-1b coordination model).
 *
 * Tenant isolation: organization_id is intentionally NOT exported. Run and
 * signal records are linked by `run_id_hash` so the trainer can reconstruct
 * trajectories without ever seeing org/user identifiers, and carry `tenant_key`
 * so the tenant can be erased. Trace identifiers (run.id, request_id) are hashed
 * via the same SHA-256+pepper helper used for outcomes/shadow.
 *
 * Content: runs and signals of an organization that did not allow content are
 * exported without it (run metadata, signal decision value / rationale /
 * sensitivities are withheld). Where content is exported it is redacted, scanned
 * again, and a row that still carries detectable PII is dropped (pii-measure.ts).
 *
 * Cursor: a single cursor on `runs.(created_at, id)` covers both files. Signals are
 * pulled by `run_id IN (...)` after each runs page is loaded, so a signal can never
 * appear without its parent run in the same extraction.
 */
async function extractCollective(
  extractionId: string,
  cutoff: Date,
  runsOutputFile: string,
  signalsOutputFile: string,
  consents: Map<string, GrantedConsent>,
  exportedTenants: Set<string>
): Promise<{
  runs: { file: FileEntry; stats: StreamConsentStats };
  signals: { file: FileEntry };
  paged: PagedResult;
  piiRuns: PiiManifest;
  piiSignals: PiiManifest;
}> {
  const limit = residualLimit();
  const start = await readCursor('collective');
  const runsFile = new ExportFile(runsOutputFile);
  const signalsFile = new ExportFile(signalsOutputFile);
  const stats: StreamConsentStats = { rows_read: 0, rows_exported: 0, skipped_no_consent: 0 };
  const piiRuns = new PiiTally();
  const piiSignals = new PiiTally();
  // Test-only: capture the records before serialization so unit tests
  // can assert decision_value pass-through without mocking the fs
  // module (vitest can't redefine non-configurable native fs exports).
  const capturedSignalRecords: CollectiveSignalExportRecord[] = [];

  try {
    const paged = await readPages(
      start,
      cutoff,
      (cursor) => prisma.$queryRaw<RunRow[]>`
        SELECT
          r.id::text AS row_id,
          r.id,
          r.organization_id::text AS organization_id,
          r.request_id,
          r.strategy,
          r.rounds,
          r.stop_reason,
          r.convergence_score,
          r.decision_flip_rate,
          r.dissent,
          r.total_cost_usd,
          r.total_latency_ms,
          r.total_tokens,
          r.final_decision_type,
          r.final_confidence,
          r.config,
          r.metadata,
          r.created_at
        FROM collective_runs r
        JOIN training_data_consent c
          ON c.organization_id = r.organization_id
         AND c.status = 'granted'
         AND r.created_at >= c.effective_from
        WHERE (r.created_at, r.id) > (${cursor.watermark}, ${cursor.id}::uuid)
          AND r.created_at <= ${cutoff}
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT ${CONFIG.batchSize}
      `,
      async (runRows) => {
        stats.rows_read += runRows.length;
        // raw runId -> what the signals of that run need to know about its tenant
        const keptRuns = new Map<
          string,
          { runIdHash: string; stamp: TenantStamp; content: boolean }
        >();

        for (const row of runRows) {
          const consent = consentFor(consents, row.organization_id, row.created_at);
          if (!consent || !row.organization_id) {
            stats.skipped_no_consent += 1;
            continue;
          }
          const content = consent.includeContent;
          // config is a snapshot of the coordination settings; metadata is free-form and may
          // carry text derived from the prompt, so it only leaves for organizations that allowed
          // content.
          const sanitized = sanitizeForTraining({
            config: row.config,
            metadata: content ? row.metadata : null,
          });
          if (piiRuns.record(sanitized) === 'drop') continue;

          const runIdHash = hashTraceId(row.id);
          const stamp = stampFor(row.organization_id, consent, exportedTenants);
          keptRuns.set(row.id, { runIdHash, stamp, content });

          const record: CollectiveRunExportRecord = {
            run_id_hash: runIdHash,
            request_id_hash: row.request_id ? hashTraceId(row.request_id) : null,
            ...stamp,
            strategy: row.strategy,
            rounds: row.rounds,
            stop_reason: row.stop_reason,
            convergence_score: Number(row.convergence_score),
            decision_flip_rate: Number(row.decision_flip_rate),
            dissent: Number(row.dissent),
            total_cost_usd: Number(row.total_cost_usd),
            total_latency_ms: row.total_latency_ms,
            total_tokens: row.total_tokens,
            final_decision_type: row.final_decision_type,
            final_confidence: row.final_confidence !== null ? Number(row.final_confidence) : null,
            config: sanitized.value.config,
            metadata: sanitized.value.metadata,
            content_included: content,
            created_at: row.created_at.toISOString(),
          };
          runsFile.writeLine(JSON.stringify(record));
          stats.rows_exported += 1;
        }

        if (keptRuns.size === 0) return;
        const runIds = [...keptRuns.keys()];
        const signalRows = await prisma.$queryRaw<SignalRow[]>`
          SELECT
            run_id,
            round,
            agent_id,
            model_id,
            provider_id,
            role,
            participant_index,
            parents,
            decision_type,
            decision_value,
            decision_confidence,
            decision_rationale,
            sensitivities,
            latency_ms,
            input_tokens,
            output_tokens,
            cost_usd,
            created_at
          FROM collective_signals
          WHERE run_id = ANY(${runIds}::uuid[])
          ORDER BY run_id, round, created_at
        `;

        for (const row of signalRows) {
          const run = keptRuns.get(row.run_id);
          if (!run) continue; // not a run of a consenting tenant (or dropped): never exported
          const free = run.content
            ? {
                decision_value: row.decision_value,
                decision_rationale: row.decision_rationale,
                sensitivities: row.sensitivities,
              }
            : { decision_value: null, decision_rationale: null, sensitivities: [] };
          const sanitized = sanitizeForTraining(free);
          if (run.content && piiSignals.record(sanitized) === 'drop') continue;
          const record: CollectiveSignalExportRecord = {
            run_id_hash: run.runIdHash,
            ...run.stamp,
            round: row.round,
            agent_id: row.agent_id,
            model_id: row.model_id,
            provider_id: row.provider_id,
            role: row.role,
            participant_index: row.participant_index,
            parents: row.parents,
            decision_type: row.decision_type,
            decision_value: sanitized.value.decision_value,
            decision_confidence: Number(row.decision_confidence),
            decision_rationale: sanitized.value.decision_rationale,
            sensitivities: sanitized.value.sensitivities,
            latency_ms: row.latency_ms,
            input_tokens: row.input_tokens,
            output_tokens: row.output_tokens,
            cost_usd: row.cost_usd !== null ? Number(row.cost_usd) : null,
            content_included: run.content,
            created_at: row.created_at.toISOString(),
          };
          signalsFile.writeLine(JSON.stringify(record));
          capturedSignalRecords.push(record);
        }
      }
    );

    // Update test-only record cache so the F3.3 schema regression test
    // can verify pass-through of fields like decision_value.shadowEnsemble.
    _testing.lastSignalRecords = capturedSignalRecords;

    // The signals file shares the runs cursor: one state update, one audit row per file.
    const [runsEntry, signalsEntry] = await finishStream('collective', extractionId, paged, [
      { id: 'collective-runs', file: runsFile },
      { id: 'collective-signals', file: signalsFile },
    ]);
    return {
      runs: { file: runsEntry, stats },
      signals: { file: signalsEntry },
      paged,
      piiRuns: piiRuns.toManifest(limit),
      piiSignals: piiSignals.toManifest(limit),
    };
  } catch (err) {
    runsFile.abort();
    signalsFile.abort();
    throw err;
  }
}

// ─── Training traces v2 (R1-44) ─────────────────────────────────────────────

interface TraceRow extends PagedRow {
  organization_id: string;
  request_id: string;
  schema_version: number;
  strategy: string;
  task_type: string | null;
  complexity: string | null;
  prompt: { status?: string; messages?: unknown } | null;
  embedding: unknown;
  decision: Record<string, unknown> | null;
  candidates: Array<Record<string, unknown>> | null;
  final: Record<string, unknown> | null;
  outcome: unknown;
  score_provenance: unknown;
  audit_decision_source: string | null;
  audit_candidate_details: unknown;
}

/** The content parts of a stored trace, or the same parts blanked when content is not allowed. */
function traceContent(row: TraceRow, includeContent: boolean): Record<string, unknown> {
  const candidates = row.candidates ?? [];
  if (includeContent) {
    return { prompt: row.prompt, candidates, final: row.final };
  }
  return {
    prompt: { status: 'withheld_no_content_consent', messages: null },
    candidates: candidates.map((c) => ({
      ...c,
      response: null,
      response_status: 'withheld_no_content_consent',
    })),
    final: {
      ...(row.final ?? {}),
      response: null,
      response_status: 'withheld_no_content_consent',
    },
  };
}

async function extractTraces(
  extractionId: string,
  cutoff: Date,
  outputFile: string,
  consents: Map<string, GrantedConsent>,
  exportedTenants: Set<string>
): Promise<{
  file: FileEntry;
  paged: PagedResult;
  stats: StreamConsentStats;
  rowsExported: number;
  pii: PiiManifest;
}> {
  const limit = residualLimit();
  const start = await readCursor('traces_v2');
  const file = new ExportFile(outputFile);
  const stats: StreamConsentStats = { rows_read: 0, rows_exported: 0, skipped_no_consent: 0 };
  const pii = new PiiTally();

  try {
    const paged = await readPages(
      start,
      cutoff,
      (cursor) => prisma.$queryRaw<TraceRow[]>`
        SELECT
          t.id::text AS row_id,
          t.organization_id::text AS organization_id,
          t.request_id,
          t.schema_version,
          t.strategy,
          t.task_type,
          t.complexity,
          t.prompt,
          t.embedding,
          t.decision,
          t.candidates,
          t.final,
          t.outcome,
          t.score_provenance,
          da.decision_source AS audit_decision_source,
          da.candidate_details AS audit_candidate_details,
          t.created_at
        FROM training_trace_v2 t
        JOIN training_data_consent c
          ON c.organization_id = t.organization_id
         AND c.status = 'granted'
         AND t.created_at >= c.effective_from
        LEFT JOIN decision_audit da ON da.request_id = t.request_id
        WHERE (t.created_at, t.id) > (${cursor.watermark}, ${cursor.id}::uuid)
          AND t.created_at <= ${cutoff}
        ORDER BY t.created_at ASC, t.id ASC
        LIMIT ${CONFIG.traceBatchSize}
      `,
      async (rows) => {
        stats.rows_read += rows.length;
        for (const row of rows) {
          const consent = consentFor(consents, row.organization_id, row.created_at);
          if (!consent) {
            stats.skipped_no_consent += 1;
            continue;
          }
          // The grant may have changed since the trace was written: content only leaves while the
          // organization still allows it.
          const content = consent.includeContent;
          const sanitized = sanitizeForTraining(traceContent(row, content));
          if (pii.record(sanitized) === 'drop') continue;

          const record: TraceV2ExportRecord = {
            schema_version: row.schema_version,
            trace_id_hash: hashTraceId(row.request_id),
            ...stampFor(row.organization_id, consent, exportedTenants),
            strategy: row.strategy,
            task_type: row.task_type,
            complexity: row.complexity,
            prompt: sanitized.value.prompt,
            embedding: row.embedding ?? null,
            // The candidate set of the decision lives in decision_audit, not in the trace.
            decision: {
              ...(row.decision ?? {}),
              decision_source:
                row.audit_decision_source ??
                (row.decision?.decision_source as string | null) ??
                null,
              candidate_set: row.audit_candidate_details ?? null,
            },
            candidates: sanitized.value.candidates,
            final: sanitized.value.final,
            outcome: row.outcome,
            score_provenance: row.score_provenance,
            content_included: content,
            created_at: row.created_at.toISOString(),
          };
          file.writeLine(JSON.stringify(record));
          stats.rows_exported += 1;
        }
      },
      CONFIG.traceBatchSize,
      Math.ceil((CONFIG.batchSize * CONFIG.maxPages) / CONFIG.traceBatchSize)
    );
    const [entry] = await finishStream('traces_v2', extractionId, paged, [
      { id: 'traces-v2', file },
    ]);
    return {
      file: entry,
      paged,
      stats,
      rowsExported: stats.rows_exported,
      pii: pii.toManifest(limit),
    };
  } catch (err) {
    file.abort();
    throw err;
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function hashTraceId(traceId: string): string {
  if (!CONFIG.hashPepper) {
    throw new Error('FEEDBACK_HASH_PEPPER is not set — cannot hash trace IDs');
  }
  return createHash('sha256')
    .update(traceId + CONFIG.hashPepper)
    .digest('hex')
    .slice(0, 16);
}

// ─── Cron Lifecycle ─────────────────────────────────────────────────────────

export function startTrainingDataExportJob(): void {
  if (!CONFIG.enabled) {
    log.info('Training data export job disabled');
    return;
  }

  if (!CONFIG.hashPepper) {
    log.error(
      'FEEDBACK_HASH_PEPPER is not set — training data export disabled (fail-closed). ' +
        'Set the env var to a strong secret to enable the export.'
    );
    return;
  }

  if (cronJob) {
    log.warn('Training data export job already running');
    return;
  }

  cronJob = cron.schedule(
    CONFIG.cronSchedule,
    async () => {
      try {
        await runTrainingDataExport();
      } catch (err) {
        log.error({ error: String(err) }, 'Training data export job failed');
      }
    },
    { timezone: 'UTC' }
  );

  log.info({ schedule: CONFIG.cronSchedule }, 'Training data export job scheduled');
}

export function stopTrainingDataExportJob(): void {
  if (!cronJob) return;
  cronJob.stop();
  cronJob = null;
  log.info('Training data export job stopped');
}
