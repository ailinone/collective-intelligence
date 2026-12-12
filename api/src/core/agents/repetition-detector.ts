// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Repetition detector of the agent loop (R3-04).
 *
 * A model stuck in a loop calls the same tool with the same arguments again and again. The
 * detector fingerprints every call (tool name plus canonical JSON of the arguments) and counts
 * consecutive repeats of the same fingerprint. Past `maxRepeats` the call is answered with a
 * refusal instead of being run; after `maxRefusals` refusals in the run, the loop stops with a
 * `repetition_detected` error rather than spending the rest of its budget.
 */

import { createHash } from 'node:crypto';

export interface RepetitionPolicy {
  /** Identical consecutive calls allowed before refusing (the first call counts as 1). */
  maxRepeats: number;
  /** Refusals tolerated before the run is stopped. */
  maxRefusals: number;
}

/** `AGENT_REPETITION_MAX_REPEATS` (default 3, minimum 2). */
export function resolveRepetitionPolicy(env: NodeJS.ProcessEnv = process.env): RepetitionPolicy {
  const parsed = Number(env.AGENT_REPETITION_MAX_REPEATS ?? '');
  const maxRepeats = Number.isInteger(parsed) && parsed >= 2 ? parsed : 3;
  return { maxRepeats, maxRefusals: 3 };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}

export function callFingerprint(name: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(`${name}\u0000${JSON.stringify(canonical(args))}`).digest('hex');
}

type RepetitionVerdict = 'run' | 'refuse' | 'stop';

export class RepetitionDetector {
  private last: string | undefined;
  private streak = 0;
  private refusals = 0;

  constructor(private readonly policy: RepetitionPolicy) {}

  observe(name: string, args: Record<string, unknown>): RepetitionVerdict {
    const fingerprint = callFingerprint(name, args);
    this.streak = fingerprint === this.last ? this.streak + 1 : 1;
    this.last = fingerprint;
    if (this.streak <= this.policy.maxRepeats) return 'run';
    this.refusals += 1;
    return this.refusals >= this.policy.maxRefusals ? 'stop' : 'refuse';
  }
}
