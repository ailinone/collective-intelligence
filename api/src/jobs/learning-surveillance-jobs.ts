// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Schedule of the learning surveillance checks (R4-11); the checks live in
 * learning-surveillance.ts and services/rbac-audit.ts and are loaded only when a job runs.
 *
 *   learning-distribution-shift  hourly, LEARNING_SURVEILLANCE_ENABLED (default on)
 *   judge-anchor-check           every 6 h, JUDGE_ANCHOR_CHECK_ENABLED (default off: paid judge calls)
 *   rbac-audit                   every 6 h, RBAC_AUDIT_ENABLED (default on)
 */

const flag = (name: string, fallback: boolean): boolean => {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  return raw === '' ? fallback : raw === 'true';
};

export const SURVEILLANCE_JOB_HANDLERS: Record<string, () => Promise<() => Promise<void>>> = {
  'learning-distribution-shift': async () => {
    const m = await import('./learning-surveillance.js');
    return async () => {
      await m.runDistributionShiftCheck();
    };
  },
  'judge-anchor-check': async () => {
    const m = await import('./learning-surveillance.js');
    return async () => {
      await m.runScheduledJudgeAnchorCheck();
    };
  },
  'rbac-audit': async () => {
    const m = await import('@/services/rbac-audit');
    return async () => {
      await m.runRbacAudit();
    };
  },
};

export const SURVEILLANCE_JOB_DEFS = [
  {
    name: 'learning-distribution-shift',
    pattern: '41 * * * *',
    envOverride: 'LEARNING_SURVEILLANCE_CRON',
    timeout: 120_000,
    enabled: () => flag('LEARNING_SURVEILLANCE_ENABLED', true),
  },
  {
    name: 'judge-anchor-check',
    pattern: '23 */6 * * *',
    envOverride: 'JUDGE_ANCHOR_CHECK_CRON',
    timeout: 900_000,
    enabled: () => flag('JUDGE_ANCHOR_CHECK_ENABLED', false),
  },
  {
    name: 'rbac-audit',
    pattern: '11 */6 * * *',
    envOverride: 'RBAC_AUDIT_CRON',
    timeout: 120_000,
    enabled: () => flag('RBAC_AUDIT_ENABLED', true),
  },
];
