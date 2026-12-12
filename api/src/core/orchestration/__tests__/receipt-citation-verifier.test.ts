// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Receipt-citation verifier tests (deer-flow transfer). Fixture design:
 *   - "incremental-parse impl": dedupes by id alone, dropping a second
 *     DISTINCT anchor claim on the same receipt → killed by parse case;
 *   - "unbounded-id impl": parseInt on an enormous digit string → killed by
 *     the oversized-id case (ignored as malformed, no throw);
 *   - "live-ledger impl": resolves citations against a re-derived
 *     post-compaction ledger instead of the snapshot → killed by the
 *     renumbering case.
 */
import { describe, it, expect } from 'vitest';
import {
  parseReceiptCitations,
  verifyReceiptCitations,
  renderCitationVerdict,
  snapshotCitedReceipts,
  snapshotFromDelegationLedger,
  snapshotFromExitCodes,
} from '../receipt-citation-verifier';

describe('parseReceiptCitations', () => {
  it('parses bare and anchored citations', () => {
    expect(parseReceiptCitations('see [r2] and [r3 write_file] done')).toEqual([
      { id: 'r2', anchor: null },
      { id: 'r3', anchor: 'write_file' },
    ]);
  });

  it('dedupes exact (id, anchor) pairs but keeps distinct anchor claims (kills id-only dedup impl)', () => {
    const text = '[r1 write_file] ... [r1 write_file] ... [r1 read_file]';
    expect(parseReceiptCitations(text)).toEqual([
      { id: 'r1', anchor: 'write_file' },
      { id: 'r1', anchor: 'read_file' },
    ]);
  });

  it('ignores oversized citation ids as malformed instead of throwing (kills unbounded-id impl)', () => {
    const huge = `r${'9'.repeat(40)}`;
    expect(parseReceiptCitations(`[${huge}] wrote the file`)).toEqual([]);
    expect(parseReceiptCitations('[r99999999999999999999]')).toEqual([]);
  });

  it('no citations → empty', () => {
    expect(parseReceiptCitations('plain report, references r7 without brackets')).toEqual([]);
  });
});

describe('verifyReceiptCitations', () => {
  const snapshot = snapshotCitedReceipts([
    { toolName: 'write_file', ok: true },
    { toolName: 'bash', ok: true },
  ]);

  it('resolves anchored and bare citations against the snapshot', () => {
    const v = verifyReceiptCitations('I wrote the file [r1 write_file] then ran [r2]', snapshot);
    expect(v.citationResolved).toBe(true);
    expect(v.resolved).toEqual(['r1', 'r2']);
    expect(v.failed).toEqual([]);
    expect(v.unknown).toEqual([]);
  });

  it('fails a citation whose receipt did not succeed', () => {
    const s = snapshotFromExitCodes([{ toolName: 'bash', exitCode: 1 }]);
    const v = verifyReceiptCitations('ran the tests [r1 bash]', s);
    expect(v.citationResolved).toBe(false);
    expect(v.failed).toEqual([{ id: 'r1', reason: 'receipt status=error' }]);
  });

  it('fails an anchor mismatch (claim-evidence incoherence)', () => {
    const v = verifyReceiptCitations('updated [r1 read_file]', snapshot);
    expect(v.citationResolved).toBe(false);
    expect(v.failed[0].reason).toContain('anchor mismatch');
  });

  it('marks citations absent from the snapshot as unknown', () => {
    const v = verifyReceiptCitations('also [r5] happened', snapshot);
    expect(v.unknown).toEqual(['r5']);
    expect(v.citationResolved).toBe(false);
  });

  it('partial resolution is not resolution (one bad citation poisons the verdict)', () => {
    const v = verifyReceiptCitations('ok [r1 write_file], and [r9] too', snapshot);
    expect(v.resolved).toEqual(['r1']);
    expect(v.citationResolved).toBe(false);
  });

  it('action claims with zero citations → UNVERIFIED (weak-negative, not a clean bill)', () => {
    const v = verifyReceiptCitations('I created and updated the config files', snapshot);
    expect(v.cited).toEqual([]);
    expect(v.noCitationClaims).toBe(true);
    expect(v.citationResolved).toBe(false);
  });

  it('non-trivial report with a non-empty ledger and zero citations → UNVERIFIED (language-independent net)', () => {
    const long = 'x'.repeat(300);
    const v = verifyReceiptCitations(long, snapshot);
    expect(v.noCitationClaims).toBe(true);
    expect(v.citationResolved).toBe(false);
  });

  it('short claim-free confirmation stays a vacuous pass and renders nothing', () => {
    const v = verifyReceiptCitations('done.', snapshot);
    expect(v.citationResolved).toBe(true);
    expect(v.noCitationClaims).toBe(false);
    expect(renderCitationVerdict(v)).toBe('');
  });

  it('empty ledger + no claims + no citations → vacuous pass', () => {
    const v = verifyReceiptCitations('Nothing to execute; the answer is 42.');
    expect(v.citationResolved).toBe(true);
  });

  it('RENUMBERING: resolves against the snapshot of the citing turn, not a re-derived ledger', () => {
    // Before compaction: r1=bash, r2=write_file. After compaction drops r1,
    // the surviving write_file renumbers to r1 — a live-ledger impl would
    // resolve "[r2 write_file]" against the WRONG receipt (or nothing).
    const report = 'wrote the file [r2 write_file]';
    const beforeCompaction = snapshotFromDelegationLedger([
      { strategyName: 'bash', status: 'completed' },
      { strategyName: 'write_file', status: 'completed' },
    ]);
    const afterCompaction = snapshotFromDelegationLedger([
      { strategyName: 'write_file', status: 'completed' },
    ]);
    expect(verifyReceiptCitations(report, beforeCompaction).citationResolved).toBe(true);
    expect(verifyReceiptCitations(report, afterCompaction).unknown).toEqual(['r2']);
  });

  it('degraded delegation keeps its status in the failure reason', () => {
    const s = snapshotFromDelegationLedger([{ strategyName: 'parallel', status: 'degraded' }]);
    const v = verifyReceiptCitations('used [r1 parallel]', s);
    expect(v.failed[0].reason).toBe('receipt status=partial_success');
  });
});

describe('renderCitationVerdict', () => {
  it('renders counts plus the limitation line, never strong-positive vocabulary', () => {
    const snapshot = [
      { id: 'r1', toolName: 'a', status: 'success' as const },
      { id: 'r2', toolName: 'b', status: 'error' as const },
      { id: 'r3', toolName: 'c', status: 'success' as const },
    ];
    const v = verifyReceiptCitations('[r1 a] [r2 b] [r3 c] [r9]', snapshot);
    const line = renderCitationVerdict(v);
    expect(line).toContain('2 resolved');
    expect(line).toContain('1 failed');
    expect(line).toContain('1 unknown');
    expect(line).toContain('execution evidence only');
    expect(line).not.toContain('satisfied');
    expect(line).not.toContain('passed');
  });

  it('renders the UNVERIFIED line for action claims without citations', () => {
    const v = verifyReceiptCitations('created, deployed and configured everything');
    expect(renderCitationVerdict(v)).toBe(
      'citations: UNVERIFIED — action claims without receipt citations'
    );
  });
});
