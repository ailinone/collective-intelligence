// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-11: the alert rules read metrics that the surveillance code actually emits, with the labels
 * it actually uses. Structural only: promtool is not available in this repository.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const API = path.resolve(__dirname, '..', '..', '..');
const rules = parse(readFileSync(path.join(API, 'monitoring', 'learning-surveillance-alerts.yml'), 'utf8')) as {
  groups: Array<{ name: string; rules: Array<{ alert: string; expr: string; labels: { severity: string } }> }>;
};
const source = ['src/jobs/learning-surveillance.ts', 'src/services/rbac-audit.ts']
  .map((f) => readFileSync(path.join(API, f), 'utf8'))
  .join('\n');

describe('learning surveillance alert rules (R4-11)', () => {
  const all = rules.groups.flatMap((g) => g.rules);

  it('declares the four alerts with a severity', () => {
    expect(all.map((r) => r.alert)).toEqual([
      'LearningDistributionShift',
      'JudgeAnchorCheckFailed',
      'RbacAuditCriticalFinding',
      'RbacAuditStale',
    ]);
    for (const r of all) expect(['warning', 'critical']).toContain(r.labels.severity);
  });

  it('every metric an alert reads is emitted by the code', () => {
    for (const r of all) {
      for (const metric of r.expr.match(/ci_[a-z_]+/g) ?? []) expect(source).toContain(`'${metric}'`);
    }
  });

  it('the judge and RBAC alert windows cover one 6 h run interval', () => {
    expect(all.find((r) => r.alert === 'JudgeAnchorCheckFailed')?.expr).toContain('[7h]');
    expect(all.find((r) => r.alert === 'RbacAuditCriticalFinding')?.expr).toContain('[7h]');
  });
});
