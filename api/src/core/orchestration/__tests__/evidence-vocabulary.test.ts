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
  EVIDENCE_LIMITATION,
  GATE_RESERVED_TERMS,
  limitOf,
  withEvidenceLimitation,
  withGateMethod,
} from '../evidence-vocabulary';
import {
  renderCitationVerdict,
  snapshotFromExitCodes,
  verifyReceiptCitations,
  VERDICT_LIMITATION,
} from '../receipt-citation-verifier';

describe('evidence vocabulary layering (deer-flow item m)', () => {
  it('reserves strong-positive words for the gate layer', () => {
    expect([...GATE_RESERVED_TERMS]).toEqual(['satisfied', 'verified', 'passed']);
  });

  it('declares the execution-evidence limit', () => {
    expect(limitOf('execution')).toBe(
      'execution evidence only, does not validate claim correctness'
    );
    expect(EVIDENCE_LIMITATION).toBe(limitOf('execution'));
  });

  it('declares the agreement-evidence limit', () => {
    expect(limitOf('agreement')).toBe(
      'agreement evidence only, does not validate correctness; acceptance needs an objective checker'
    );
  });

  it('appends the limitation exactly once', () => {
    const summary = 'Synthesis skipped: 80% voter agreement on the same answer (4/5 parseable).';
    const withLimit = withEvidenceLimitation(summary, 'agreement');
    expect(withLimit.startsWith(summary)).toBe(true);
    expect(withLimit.endsWith(limitOf('agreement'))).toBe(true);
    expect(withLimit.match(/agreement evidence only/g)).toHaveLength(1);
  });

  it('is idempotent — a summary already carrying the limit is unchanged', () => {
    const once = withEvidenceLimitation('summary', 'execution');
    expect(withEvidenceLimitation(once, 'execution')).toBe(once);
  });

  it('scopes gate-layer wording with the method that earned it', () => {
    expect(withGateMethod('checker-verified answer', 'checker')).toBe(
      'checker-verified answer (method: checker)'
    );
    expect(withGateMethod('summary', '')).toBe('summary');
  });
});

describe('receipt-citation-verifier consumes the canonical vocabulary', () => {
  it('aliases the canonical execution limitation', () => {
    expect(VERDICT_LIMITATION).toBe(EVIDENCE_LIMITATION);
  });

  it('renders resolved citations with the mandatory limitation line', () => {
    const snapshot = snapshotFromExitCodes([
      { toolName: 'write_file', exitCode: 0 },
    ]);
    const verdict = verifyReceiptCitations('Wrote the file [r1 write_file].', snapshot);
    expect(verdict.citationResolved).toBe(true);
    const rendered = renderCitationVerdict(verdict);
    expect(rendered).toContain(EVIDENCE_LIMITATION);
  });

  it('renders UNVERIFIED without any strong-positive word', () => {
    const snapshot = snapshotFromExitCodes([{ toolName: 'write_file', exitCode: 0 }]);
    const verdict = verifyReceiptCitations(
      'I wrote /tmp/report.md and generated the chart, everything worked.',
      snapshot
    );
    expect(verdict.noCitationClaims).toBe(true);
    const rendered = renderCitationVerdict(verdict);
    expect(rendered).toContain('UNVERIFIED');
    for (const term of GATE_RESERVED_TERMS) {
      expect(rendered.toLowerCase()).not.toContain(`${term},`);
      expect(rendered).not.toMatch(new RegExp(`citations: ${term}\\b`));
    }
  });
});
