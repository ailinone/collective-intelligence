// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BaseStrategy.observerChunk — legacy surface must match the public projection.
 *
 * CI-CHAT-0005 follow-up: toPublicNarration/buildObserverChunk strip the
 * narrator's own reasoning from every client-facing surface, but
 * BaseStrategy.observerChunk() used to hand-roll its chunk and forward
 * `narration.reasoning` in ailin_metadata — the drainObserverChunks /
 * streamWithObserverNarrations path used by ~dozens of strategies (agentic,
 * collaborative, ...). The narrator's CoT therefore leaked on the wire for
 * exactly the strategies the original fix did not cover.
 *
 * This suite pins observerChunk() to buildObserverChunk(): identical wire
 * shape, and no reasoning key even when the narration carries one.
 */

import { describe, it, expect } from 'vitest';

import { BaseStrategy } from '@/core/orchestration/base-strategy';
import { buildObserverChunk } from '@/core/orchestration/observer/observer-service';
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ObserverNarration,
  OrchestrationContext,
  OrchestrationResult,
  StrategyMetadata,
} from '@/types';

class ProbeStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return { name: 'debate' } as unknown as StrategyMetadata;
  }
  async execute(_r: ChatRequest, _c: OrchestrationContext): Promise<OrchestrationResult> {
    throw new Error('not used');
  }
  // Expose the protected surface under test.
  public chunk(narration: ObserverNarration): ChatResponse {
    return this.observerChunk(narration);
  }
}

function reasoningNarr(): ObserverNarration {
  return {
    event: { type: 'phase_end', timestamp: 1, strategy: 'debate', summary: 'closing' },
    narration: 'Os analistas convergiram para uma posição.',
    durationMs: 42,
    reasoning: 'internal scratchpad of the narrator model',
    narrationId: 'nar-123',
  } as ObserverNarration;
}

type Meta = Record<string, unknown>;

describe('BaseStrategy.observerChunk (CI-CHAT-0005 legacy surface)', () => {
  const strategy = new ProbeStrategy();

  it('never forwards the narrator reasoning in ailin_metadata', () => {
    const meta = (strategy.chunk(reasoningNarr()).ailin_metadata ?? {}) as Meta;
    expect('reasoning' in meta).toBe(false);
    expect(meta.narration).toBe('Os analistas convergiram para uma posição.');
    expect(meta.narration_id).toBe('nar-123');
  });

  it('emits the exact same wire shape as buildObserverChunk', () => {
    const fromStrategy = strategy.chunk(reasoningNarr());
    const canonical = buildObserverChunk(reasoningNarr());
    // id/created carry timestamps; compare the meaningful fields.
    expect(fromStrategy.ailin_metadata).toEqual(canonical.ailin_metadata);
    expect(fromStrategy.model).toBe(canonical.model);
    expect(fromStrategy.choices).toEqual(canonical.choices);
  });
});
