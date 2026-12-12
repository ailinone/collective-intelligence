// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cache of triage decisions (R2-13).
 *
 * A triage LLM call costs one serial model round trip on the first-token path.
 * Repeated prompts (retries, regenerations, the same question from the same
 * organization) get the same intent and complexity, so the label the triage
 * LLM produced is kept here for a bounded time and reused instead of asking
 * again. Only the label is kept (intent, complexity, recommended strategy),
 * never the prompt: the key is a SHA-256 of the organization, the requested
 * strategy and the normalized text of the last user turn.
 *
 * In-process, bounded (oldest entry evicted first) and expiring. A miss is the
 * behaviour from before the cache.
 */

import { createHash } from 'node:crypto';
import type { TaskType } from '@/types';
import type { Complexity } from './local-triage-classifier';

export interface CachedTriageLabel {
  intent: TaskType;
  complexity: Complexity;
}

interface Entry {
  label: CachedTriageLabel;
  expiresAt: number;
}

interface TriageDecisionCacheOptions {
  maxEntries: number;
  ttlMs: number;
  now?: () => number;
}

export class TriageDecisionCache {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(private readonly options: TriageDecisionCacheOptions) {
    this.now = options.now ?? Date.now;
  }

  static key(parts: { organizationId: string | undefined; strategy: string | undefined; normalizedText: string }): string {
    return createHash('sha256')
      .update(`${parts.organizationId ?? ''}\u0000${parts.strategy ?? ''}\u0000${parts.normalizedText}`)
      .digest('hex');
  }

  get(key: string): CachedTriageLabel | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.label;
  }

  set(key: string, label: CachedTriageLabel): void {
    if (this.options.ttlMs <= 0 || this.options.maxEntries <= 0) return;
    this.entries.delete(key);
    this.entries.set(key, { label, expiresAt: this.now() + this.options.ttlMs });
    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
