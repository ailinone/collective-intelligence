// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Evidence gate of the automatic paths (R2-11).
 *
 * Every automatic path goes through `evaluateAdmission` (strategy-admission.ts),
 * which calls this gate once the governance table and the budget pre-flight
 * admitted a strategy. For a collective (strategy-governance.ts) the gate asks
 * the evidence index (strategy-evidence.ts) whether the measured paired gain
 * over single pays for it in this task class:
 *
 *   off      (default) nothing is consulted;
 *   shadow   the decision is logged, the request is not touched;
 *   enforce  a collective without admitted evidence is refused, and the
 *            selection cascade falls through to `single`.
 *
 * The evidence comes from STRATEGY_EVIDENCE_FILE, produced offline from paired
 * experiment rows; synthetic rows are dropped when the file is read. Until such
 * a file exists `enforce` keeps every collective off the automatic paths, which
 * is the honest consequence of having no proof of gain.
 */

import { readFileSync } from 'node:fs';
import { readMode, readNumber, readText } from '@/config/env-registry';
import { logger } from '@/utils/logger';
import { governanceRow } from './strategy-governance';
import {
  buildEvidenceIndex,
  estimateCollectiveGain,
  evidenceFileSchema,
  normalizeTaskClass,
  type EvidenceIndex,
  type GainEstimate,
  type StrategyEvidence,
} from './strategy-evidence';

const log = logger.child({ component: 'strategy-evidence-gate' });

export type EvidenceGateMode = 'off' | 'shadow' | 'enforce';

export function evidenceGateMode(env: NodeJS.ProcessEnv = process.env): EvidenceGateMode {
  const value = readMode('STRATEGY_EVIDENCE_GATE', env);
  return value === 'shadow' || value === 'enforce' ? value : 'off';
}

let fileCache: { path: string; entries: readonly StrategyEvidence[] } | undefined;
let indexCache: { entries: readonly StrategyEvidence[]; minPairs: number; index: EvidenceIndex } | undefined;

/** The non-synthetic entries of the validated file, or none (an invalid file is rejected whole). */
export function loadEvidenceEntries(env: NodeJS.ProcessEnv = process.env): readonly StrategyEvidence[] {
  const path = readText('STRATEGY_EVIDENCE_FILE', env);
  if (!path) return [];
  if (fileCache?.path === path) return fileCache.entries;
  let entries: StrategyEvidence[] = [];
  try {
    const parsed = evidenceFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (parsed.success) {
      entries = parsed.data.entries.filter((entry) => !entry.synthetic);
    } else {
      log.error({ path, issues: parsed.error.issues.slice(0, 5) }, 'STRATEGY_EVIDENCE_FILE rejected: invalid shape');
    }
  } catch (error) {
    log.error({ path, err: error instanceof Error ? error.message : String(error) }, 'STRATEGY_EVIDENCE_FILE unreadable');
  }
  fileCache = { path, entries };
  return entries;
}

export function resetEvidenceCache(): void {
  fileCache = undefined;
  indexCache = undefined;
}

function indexFor(entries: readonly StrategyEvidence[], minPairs: number): EvidenceIndex {
  if (indexCache?.entries === entries && indexCache.minPairs === minPairs) return indexCache.index;
  const index = buildEvidenceIndex(entries, { minPairs });
  indexCache = { entries, minPairs, index };
  return index;
}

export interface EvidenceGateDecision {
  mode: EvidenceGateMode;
  /** False when the gate does not look at this strategy (mode off, or not a collective). */
  applies: boolean;
  allowed: boolean;
  estimate?: GainEstimate;
  reason: string;
}

export interface EvidenceGateOptions {
  env?: NodeJS.ProcessEnv;
  /** Entries to use instead of the file (non-synthetic only). */
  evidence?: readonly StrategyEvidence[];
}

export function evaluateEvidenceGate(
  strategy: string,
  taskType: string | undefined,
  options: EvidenceGateOptions = {}
): EvidenceGateDecision {
  const env = options.env ?? process.env;
  const mode = evidenceGateMode(env);
  if (mode === 'off') return { mode, applies: false, allowed: true, reason: 'evidence gate off' };
  const row = governanceRow(strategy);
  if (!row?.collective) return { mode, applies: false, allowed: true, reason: 'not a collective strategy' };

  const taskClass = normalizeTaskClass(taskType);
  const minPairs = readNumber('STRATEGY_EVIDENCE_MIN_PAIRS', env) ?? 30;
  const estimate = estimateCollectiveGain(indexFor(options.evidence ?? loadEvidenceEntries(env), minPairs), strategy, taskClass);
  const pays = estimate.verdict === 'collective';
  if (mode === 'shadow') {
    if (!pays) log.info({ strategy, taskClass, reason: estimate.reason }, 'Evidence gate (shadow): would route to single');
    return { mode, applies: true, allowed: true, estimate, reason: `shadow: ${estimate.reason}` };
  }
  return {
    mode,
    applies: true,
    allowed: pays,
    estimate,
    reason: pays ? `evidence: ${estimate.reason}` : `evidence gate: ${estimate.reason} (task class ${taskClass})`,
  };
}
