// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The synthetic report of the collective mechanisms (R2-11, R2-05, R2-10,
 * R2-06): every section is present and labelled synthetic, and it is
 * reproducible (seeded).
 */
import { describe, expect, it } from 'vitest';
import { buildReport } from '../scripts/collective-mechanisms-report';

describe('collective mechanisms report', () => {
  it('labels every simulation synthetic and is reproducible', async () => {
    const report = await buildReport();
    expect(report.synthetic).toBe(true);
    for (const section of ['evidenceGateReplay', 'debateConvergence', 'discriminativeAggregation', 'judgePanel']) {
      expect((report[section] as { synthetic?: boolean }).synthetic, section).toBe(true);
    }
    expect(Object.keys(report.selection as object)).toEqual(['verifiableShare40', 'verifiableShare0']);
    expect((report.cascade as { riskGuarantee: { synthetic: boolean } }).riskGuarantee.synthetic).toBe(true);
    expect(JSON.stringify(await buildReport())).toBe(JSON.stringify(report));
  }, 60_000);
});
