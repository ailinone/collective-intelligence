// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Receipt-citation verifier (deer-flow transfer, CFM v3 M-wave item k).
 *
 * Zero-LLM cross-check of a report's receipt citations (`[rN]`, optionally
 * anchored `[rN tool_name]`) against the execution record harvested for the
 * turn that produced the report. Pure functions only — no IO, no LLM calls.
 *
 * Vocabulary layering: the summary boolean is `citationResolved`, NEVER
 * `satisfied`/`verified`/`passed` — strong-positive words are reserved for the
 * runtime hard gate so a consumer never conflates advisory execution evidence
 * with task acceptance. The verdict is ADVISORY. The limitation line and its
 * layering rule live in the canonical `evidence-vocabulary` module.
 *
 * Anti-renumbering: display ids (`r1..rN`) are positional over the ledger as
 * shown for ONE model call. Compaction/summarization drops older tool
 * messages, and the surviving receipts renumber — an `[r3]` cited before
 * compaction can point at a different tool call (or nothing) after. Callers
 * must therefore snapshot the ledger at report-generation time and verify
 * against that snapshot (see `snapshotCitedReceipts*`); this module never
 * re-derives ids from a live ledger.
 */
import { EVIDENCE_LIMITATION } from './evidence-vocabulary';

export const VERDICT_SOURCE = 'receipt_citations' as const;
export const VERDICT_REQUIREMENT = 'cited_ids_in_execution_record' as const;

/** Canonical limitation line — defined once in evidence-vocabulary (item m). */
export const VERDICT_LIMITATION = EVIDENCE_LIMITATION;

/** Wire format: `[r2]` bare or `[r2 write_file]` anchored. */
export const RECEIPT_ID_PREFIX = 'r';
const MAX_RECEIPT_ID_DIGITS = 10;
const CITATION_PATTERN = new RegExp(
  `\\[${RECEIPT_ID_PREFIX}(\\d{1,${MAX_RECEIPT_ID_DIGITS}})(?:\\s+([A-Za-z_][\\w.-]*))?\\]`,
  'g'
);

export interface ParsedCitation {
  /** Canonical display id, e.g. `r3`. */
  id: string;
  /** Optional tool-name anchor claimed by the model. */
  anchor: string | null;
}

/**
 * Model output is untrusted: digits are bounded by the regex itself, so an
 * enormous citation id can never be handed to parseInt as an unbounded
 * decimal string. Repeated identical `(id, anchor)` pairs dedupe first-seen;
 * the same id with a DIFFERENT anchor is a distinct claim and stays.
 */
export function parseReceiptCitations(text: string): ParsedCitation[] {
  const seen = new Set<string>();
  const citations: ParsedCitation[] = [];
  for (const match of text.matchAll(CITATION_PATTERN)) {
    const id = `${RECEIPT_ID_PREFIX}${match[1]}`;
    const anchor = match[2] ?? null;
    const key = `${id}\u0000${anchor ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({ id, anchor });
  }
  return citations;
}

/** Execution status of one receipt in the snapshot ledger. */
export type CitedReceiptStatus = 'success' | 'partial_success' | 'error';

export interface CitedReceipt {
  /** Display id at snapshot time (positional, 1-based). */
  id: string;
  toolName: string;
  status: CitedReceiptStatus;
}

export interface CitationFailure {
  id: string;
  reason: string;
}

export interface ReceiptCitationVerdict {
  source: typeof VERDICT_SOURCE;
  requirement: typeof VERDICT_REQUIREMENT;
  /** Advisory summary — neutral vocabulary by contract, see module doc. */
  citationResolved: boolean;
  cited: string[];
  resolved: string[];
  failed: CitationFailure[];
  unknown: string[];
  /** Action claims with zero citations — a weak-negative signal, not a clean bill. */
  noCitationClaims: boolean;
}

// Zero-citation heuristic: a report making action claims with no receipt
// citations is UNVERIFIED. Verb list plus path-with-extension patterns; false
// positives cost one UNVERIFIED line, false negatives let false success
// through — biased toward sensitive.
const ACTION_VERB_RE =
  /\b(wrote|written|created|saved|generated|ran|executed|uploaded|downloaded|deleted|modified|updated|installed|deployed|fetched|built|compiled|produced|exported|fixed|added|changed|removed|implemented|patched|refactored|renamed|moved|merged|committed|edited|replaced|tested|verified|cleaned|configured)\b/i;
// CJK reports have no word boundaries, so the English list never fires on them.
const CJK_ACTION_VERB_RE =
  /创建|生成|写入|保存|修改|更新|删除|运行|执行|安装|部署|上传|下载|修复|添加|新增|编写|编译|构建|导出|测试|提交|移动|重命名|配置|替换|清理/;
const FILE_PATH_RE =
  /(?:\/[\w.-]+){2,}|\b[\w.-]+\.(?:py|md|txt|json|ya?ml|csv|html|js|ts|sh|log|pdf|png|jpe?g)\b/;

// Safety net beyond any verb list: a non-empty snapshot ledger means tools
// demonstrably executed, so a paragraph-length report citing none of them is
// UNVERIFIED regardless of language. Short status confirmations stay vacuous.
const NONTRIVIAL_REPORT_MIN_CHARS = 240;

function hasActionClaims(reportText: string): boolean {
  return (
    ACTION_VERB_RE.test(reportText) ||
    CJK_ACTION_VERB_RE.test(reportText) ||
    FILE_PATH_RE.test(reportText)
  );
}

/**
 * Cross-check every citation in the report against the SNAPSHOT ledger.
 *
 * Failure ordering mirrors the reference implementation: unknown id, then
 * non-success status, then anchor mismatch. Any failed or unknown citation
 * makes the whole verdict unresolved — partial resolution is not resolution.
 */
export function verifyReceiptCitations(
  reportText: string,
  snapshot: readonly CitedReceipt[] = []
): ReceiptCitationVerdict {
  const byId = new Map(snapshot.map((r) => [r.id, r]));
  const cited: string[] = [];
  const resolved: string[] = [];
  const failed: CitationFailure[] = [];
  const unknown: string[] = [];
  for (const { id, anchor } of parseReceiptCitations(reportText)) {
    cited.push(id);
    const receipt = byId.get(id);
    if (!receipt) {
      unknown.push(id);
      continue;
    }
    if (receipt.status !== 'success') {
      failed.push({ id, reason: `receipt status=${receipt.status}` });
      continue;
    }
    if (anchor !== null && anchor !== receipt.toolName) {
      failed.push({
        id,
        reason: `anchor mismatch: cited as ${anchor}, receipt ${id} is ${receipt.toolName}`,
      });
      continue;
    }
    resolved.push(id);
  }
  const noCitationClaims =
    cited.length === 0 &&
    (hasActionClaims(reportText) ||
      (snapshot.length > 0 && reportText.trim().length >= NONTRIVIAL_REPORT_MIN_CHARS));
  let citationResolved: boolean;
  if (cited.length > 0) {
    citationResolved = failed.length === 0 && unknown.length === 0;
  } else {
    // Claim-free report with nothing to check: vacuous pass, renders nothing.
    citationResolved = !noCitationClaims;
  }
  return {
    source: VERDICT_SOURCE,
    requirement: VERDICT_REQUIREMENT,
    citationResolved,
    cited,
    resolved,
    failed,
    unknown,
    noCitationClaims,
  };
}

/** Render the verdict as the delegation-ledger citation segment. */
export function renderCitationVerdict(verdict: ReceiptCitationVerdict): string {
  if (verdict.noCitationClaims) {
    return 'citations: UNVERIFIED — action claims without receipt citations';
  }
  if (verdict.cited.length === 0) return '';
  const parts = [`${verdict.resolved.length} resolved`];
  if (verdict.failed.length > 0) parts.push(`${verdict.failed.length} failed`);
  if (verdict.unknown.length > 0) parts.push(`${verdict.unknown.length} unknown`);
  return `citations: ${parts.join(', ')} — ${VERDICT_LIMITATION}`;
}

// ── Snapshot builders (anti-renumbering) ────────────────────────────────────

/**
 * Positional snapshot over the entries shown to the model at the citing turn.
 * Caller supplies the entries IN DISPLAY ORDER — for a DelegationLedger that
 * is `entriesForRun(runId)`'s newest-first order as of report generation, not
 * a re-derivation afterwards.
 */
export function snapshotCitedReceipts(
  entries: ReadonlyArray<{ toolName: string; ok: boolean }>
): CitedReceipt[] {
  return entries.map((entry, index) => ({
    id: `${RECEIPT_ID_PREFIX}${index + 1}`,
    toolName: entry.toolName,
    status: entry.ok ? 'success' : 'error',
  }));
}

/** DelegationStatus → snapshot ok flag: 'completed' is the only full success. */
export function delegationStatusToOk(status: string): boolean {
  return status === 'completed';
}

/**
 * Snapshot from `DelegationLedger.entriesForRun(runId)` (newest-first, the
 * order presented to the model). 'completed' is the only success; 'degraded'
 * keeps its own status so a failed citation reports WHY; everything else is
 * an error.
 */
export function snapshotFromDelegationLedger(
  entries: ReadonlyArray<{ strategyName: string; status: string }>
): CitedReceipt[] {
  return entries.map((entry, index) => ({
    id: `${RECEIPT_ID_PREFIX}${index + 1}`,
    toolName: entry.strategyName,
    status:
      entry.status === 'completed'
        ? 'success'
        : entry.status === 'degraded'
          ? 'partial_success'
          : 'error',
  }));
}

/** Snapshot from tool receipts: exitCode 0 is the success fact. */
export function snapshotFromExitCodes(
  entries: ReadonlyArray<{ toolName: string; exitCode: number }>
): CitedReceipt[] {
  return snapshotCitedReceipts(
    entries.map((entry) => ({ toolName: entry.toolName, ok: entry.exitCode === 0 }))
  );
}
