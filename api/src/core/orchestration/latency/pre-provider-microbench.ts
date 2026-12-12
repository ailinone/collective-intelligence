// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Local microbenchmark of the in-process work R2-13 put before the provider
 * call: the local triage precheck and the chat-eligible pool.
 *
 * LOCAL and partial: it times only CPU work in this process, on the synthetic
 * prompt set and a synthetic catalog. It does not time Postgres, Redis, the
 * moderation screen, the wallet hold or model selection, so its median is not
 * the pre-provider median the roadmap asks for (that one needs the real
 * stores and engine, in staging or production). Run with
 *
 *   pnpm exec tsx src/services/admission/scripts/pre-provider-microbench.ts
 */

import { performance } from 'node:perf_hooks';
import type { Model } from '@/types';
import { narrowAs } from '@/utils/type-guards';
import set from './__fixtures__/triage-synthetic-v1.json';
import { classifyLocally, normalizeForTriage } from './local-triage-classifier';
import { TriageDecisionCache } from './triage-decision-cache';

interface MicrobenchOptions {
  iterations: number;
  catalogSize: number;
  /** The real eligibility predicate (injected so the module loads no database code). */
  isEligible: (model: Model) => boolean;
}

interface MicrobenchResult {
  local: true;
  synthetic: true;
  iterations: number;
  catalogSize: number;
  medianMs: { localTriage: number; poolFilter: number; poolMemo: number };
  p95Ms: { localTriage: number; poolFilter: number; poolMemo: number };
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

export function syntheticCatalog(size: number): Model[] {
  const capabilities = [['chat', 'streaming'], ['image_generation'], ['embeddings'], ['chat', 'function_calling'], ['text_to_speech']];
  return Array.from({ length: size }, (_, i) =>
    narrowAs<Model>({
      id: `model-${i}`,
      name: `model-${i}`,
      provider: i % 7 === 0 ? 'ollama' : `provider-${i % 13}`,
      capabilities: capabilities[i % capabilities.length],
    })
  );
}

function time(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

export function runPreProviderMicrobench(options: MicrobenchOptions): MicrobenchResult {
  const catalog = syntheticCatalog(options.catalogSize);
  const cache = new TriageDecisionCache({ maxEntries: 5000, ttlMs: 600_000 });
  const memo = catalog.filter(options.isEligible);
  const triage: number[] = [];
  const filter: number[] = [];
  const slice: number[] = [];
  for (let i = 0; i < options.iterations; i += 1) {
    const text = set.items[i % set.items.length].text;
    triage.push(
      time(() => {
        const result = classifyLocally({ lastUserText: text, totalChars: text.length, hasStructuredContent: false, hasTools: false, mediaRequested: false });
        cache.get(TriageDecisionCache.key({ organizationId: 'org', strategy: 'auto', normalizedText: normalizeForTriage(text) }));
        if (result.verdict === 'abstain') cache.set(String(i), { intent: 'general', complexity: 'low' });
      })
    );
    filter.push(time(() => void catalog.filter(options.isEligible)));
    slice.push(time(() => void memo.slice()));
  }
  return {
    local: true,
    synthetic: true,
    iterations: options.iterations,
    catalogSize: options.catalogSize,
    medianMs: { localTriage: quantile(triage, 0.5), poolFilter: quantile(filter, 0.5), poolMemo: quantile(slice, 0.5) },
    p95Ms: { localTriage: quantile(triage, 0.95), poolFilter: quantile(filter, 0.95), poolMemo: quantile(slice, 0.95) },
  };
}
