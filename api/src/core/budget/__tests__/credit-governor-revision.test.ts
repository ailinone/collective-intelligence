// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CreditGovernor optimistic revision-ack (OpenSandbox vault OSEP-0012
 * "Revision and acknowledgement" transfer): every mutation bumps a revision;
 * a CAS mutation commits only against the captured revision — on mismatch or
 * cap breach NOTHING is applied and the previous revision stays active.
 *
 * Kills the check-then-act lost-update: two concurrent approvals at the same
 * remaining budget could both pass canExecute and both recordSpend, silently
 * overshooting the experiment cap. tryCommitSpend re-validates INSIDE the CAS.
 */
import { describe, it, expect } from 'vitest';
import { CreditGovernor } from '../credit-governor';
import type { BudgetAllocation } from '../budget-types';

const budget = (experiment: number, arms?: Record<string, number>): BudgetAllocation =>
  ({
    experimentBudgetUsd: experiment,
    minBufferUsd: 0,
    ...(arms ? { armBudgets: arms } : {}),
  }) as BudgetAllocation;

const fakeModel = 'openai:gpt-test';

describe('CreditGovernor revision + CAS mutate', () => {
  it('mutate applies against the current revision and returns the new one', () => {
    const gov = new CreditGovernor(budget(10));
    const r0 = gov.getRevision();
    const out = gov.mutate(r0, () => {
      gov.recordSpend('openai', fakeModel, 1);
      return 'spent';
    });
    expect(out).toEqual({ applied: true, revision: r0 + 2, result: 'spent' }); // recordSpend bumps + CAS bumps
    expect(gov.getTotalSpendUsd()).toBe(1);
  });

  it('stale revision is rejected and state stays at the previous revision', () => {
    const gov = new CreditGovernor(budget(10));
    const r0 = gov.getRevision();
    gov.recordSpend('openai', fakeModel, 1); // revision moved
    const out = gov.mutate(r0, () => {
      gov.recordSpend('openai', fakeModel, 100);
      return 'should-not-apply';
    });
    expect(out.applied).toBe(false);
    if (!out.applied) {
      expect(out.reason).toBe('stale_revision');
      expect(out.revision).toBeGreaterThan(r0);
    }
    // failure keeps the previous (current) state: only the legitimate $1 landed
    expect(gov.getTotalSpendUsd()).toBe(1);
  });
});

describe('tryCommitSpend — budget re-validated inside the CAS', () => {
  it('commits within budget; breaches of the experiment cap are rejected', () => {
    const gov = new CreditGovernor(budget(5));
    const r = gov.getRevision();
    expect(gov.tryCommitSpend(r, 'openai', fakeModel, 4).committed).toBe(true);
    // $4 spent of $5: a $2 commit breaches → rejected, spend unchanged
    const r2 = gov.getRevision();
    const rejected = gov.tryCommitSpend(r2, 'openai', fakeModel, 2);
    expect(rejected).toEqual({
      committed: false,
      reason: 'experiment_budget_exceeded',
      revision: r2,
    });
    expect(gov.getTotalSpendUsd()).toBe(4);
  });

  it('per-arm cap breach is rejected without touching global spend', () => {
    const gov = new CreditGovernor(budget(100, { 'arm:A': 1 }));
    const r = gov.getRevision();
    expect(gov.tryCommitSpend(r, 'openai', fakeModel, 0.9, 'arm:A').committed).toBe(true);
    const rejected = gov.tryCommitSpend(gov.getRevision(), 'openai', fakeModel, 0.5, 'arm:A');
    expect(rejected).toMatchObject({ committed: false, reason: 'arm_budget_exceeded' });
    expect(gov.getArmSpendUsd('arm:A')).toBeCloseTo(0.9);
    expect(gov.getTotalSpendUsd()).toBeCloseTo(0.9);
  });

  it('kills the concurrent-approval lost-update: same-revision double commit', () => {
    const gov = new CreditGovernor(budget(9));
    // Two executions pass canExecute at $9 remaining (cap $9, spent $0),
    // each believing ~$5 of spend is fine. Honest commits serialize:
    const rev = gov.getRevision();
    const first = gov.tryCommitSpend(rev, 'openai', fakeModel, 5);
    expect(first).toMatchObject({ committed: true });
    // Second execution still holds the STALE captured revision:
    const second = gov.tryCommitSpend(rev, 'openai', fakeModel, 5);
    expect(second).toMatchObject({ committed: false, reason: 'stale_revision' });
    expect(gov.getTotalSpendUsd()).toBe(5);
    expect(gov.getRemainingBudgetUsd()).toBeCloseTo(4);
  });

  it('re-capturing the revision unblocks the rejected committer (ack-retry loop)', () => {
    const gov = new CreditGovernor(budget(9));
    const rev0 = gov.getRevision();
    gov.tryCommitSpend(rev0, 'openai', fakeModel, 5);
    const retry = gov.tryCommitSpend(gov.getRevision(), 'openai', fakeModel, 3);
    expect(retry).toMatchObject({ committed: true });
    expect(gov.getTotalSpendUsd()).toBe(8);
  });
});
