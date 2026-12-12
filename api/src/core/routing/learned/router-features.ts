// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Features of a request for the learned router (R2-07): the local task class
 * and complexity (R2-13 classifier), a length bucket and a 64-dimension hashed
 * bag of words of the last user turn, L2-normalized so the router's
 * neighbourhood is a cosine neighbourhood.
 *
 * Only these derived numbers reach the router and its traces, never the text.
 */

import { classifyLocally, normalizeForTriage, type Complexity } from '@/core/orchestration/latency/local-triage-classifier';

export const FEATURE_DIMENSIONS = 64;

export interface RouterFeatures {
  taskClass: string;
  complexity: Complexity;
  lengthBucket: number;
  vector: number[];
}

function hash(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i += 1) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function lengthBucketOf(chars: number): number {
  return chars <= 80 ? 0 : chars <= 400 ? 1 : chars <= 2000 ? 2 : 3;
}

export function featuresOf(lastUserText: string, totalChars: number = lastUserText.length): RouterFeatures {
  const local = classifyLocally({ lastUserText, totalChars, hasStructuredContent: false, hasTools: false, mediaRequested: false });
  const vector = new Array<number>(FEATURE_DIMENSIONS).fill(0);
  for (const token of normalizeForTriage(lastUserText).split(/[^a-z0-9]+/)) {
    if (token.length < 2) continue;
    const h = hash(token);
    vector[h % FEATURE_DIMENSIONS] += h & 1 ? 1 : -1;
  }
  const norm = Math.hypot(...vector) || 1;
  return {
    taskClass: local.verdict === 'classified' && local.intent ? local.intent : 'general',
    complexity: local.complexity,
    lengthBucket: lengthBucketOf(totalChars),
    vector: vector.map((v) => v / norm),
  };
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * (b[i] ?? 0);
  return dot;
}
