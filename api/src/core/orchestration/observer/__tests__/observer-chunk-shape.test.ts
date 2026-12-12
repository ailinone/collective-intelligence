// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Observer chunk wire shapes — off-channel vs inline.
 *
 * The observer emits narration in one of two shapes:
 *  - buildObserverChunk: OFF-channel (delta.content empty) — naive OpenAI clients
 *    ignore it; only ailin_metadata-aware clients render it in a side panel.
 *  - buildInlineNarrationChunk: ON-channel (narration in delta.content) — the opt-in
 *    "inline process header" so naive clients see visible opening tokens in ~4s
 *    instead of the ~30-52s silence before the collective's synthesis.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// vi.hoisted + beforeEach re-arm (global mockReset:true wipes factory impls).
const hideModelsState = vi.hoisted(() => ({ on: false }));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    brandingConfig: new Proxy(actual.brandingConfig, {
      get(target, prop, receiver) {
        if (prop === 'hideModels') return hideModelsState.on;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
});

import {
  buildObserverChunk,
  buildInlineNarrationChunk,
  toPublicNarration,
} from '../observer-service';
import type { ObserverNarration } from '@/types';

function narr(text: string): ObserverNarration {
  return {
    event: { type: 'phase_start', timestamp: 1, strategy: 'debate', summary: 'opening' },
    narration: text,
    durationMs: 10,
  };
}

type MetaChunk = {
  choices: Array<{ delta: { content?: string } }>;
  ailin_metadata: { type: string; narration?: string };
};

describe('observer chunk wire shapes', () => {
  it('off-channel chunk keeps delta.content empty so naive clients ignore it', () => {
    const c = buildObserverChunk(narr('olá')) as unknown as MetaChunk;
    expect(c.choices[0].delta.content).toBe('');
    expect(c.ailin_metadata.type).toBe('observer');
    expect(c.ailin_metadata.narration).toBe('olá');
  });

  it('inline chunk places the narration in delta.content as visible opening tokens', () => {
    const c = buildInlineNarrationChunk(
      narr('Os analistas começaram a debater.')
    ) as unknown as MetaChunk;
    // The narration IS the visible text, with a blank line separating it from the
    // synthesis that streams after.
    expect(c.choices[0].delta.content).toBe('Os analistas começaram a debater.\n\n');
    // Marked distinctly so the ailin client recognizes it and does NOT also render it
    // in the side narration panel (no double display).
    expect(c.ailin_metadata.type).toBe('observer_inline');
  });
});

describe('observer public narration safety (CI-CHAT-0005)', () => {
  // The narrator model's own reasoning is an internal artifact. It must never
  // reach a client-facing surface — neither the off-channel chunk metadata nor
  // the non-streaming `metadata.observer_narrations` projection.
  function reasoningNarr(): ObserverNarration {
    return {
      ...narr('Uma posição foi apresentada.'),
      reasoning: 'internal scratchpad of the narrator model',
    };
  }

  it('off-channel chunk omits the narrator reasoning field', () => {
    const c = buildObserverChunk(reasoningNarr()) as unknown as MetaChunk & {
      ailin_metadata: Record<string, unknown>;
    };
    expect('reasoning' in c.ailin_metadata).toBe(false);
  });

  it('public narration projection (non-streaming metadata) omits reasoning', () => {
    const pub = toPublicNarration(reasoningNarr()) as Record<string, unknown>;
    expect('reasoning' in pub).toBe(false);
    expect(pub.event).toBe('phase_start');
    expect(pub.narration).toBe('Uma posição foi apresentada.');
  });
});

// CI-CHAT-0008 execution-overview slice: the chunk's ailin_metadata carries
// the execution context the chat UI needs for a real "what happened" view —
// strategy/round progress always; the model_failed triad when applicable;
// model identities ONLY when AILIN_HIDE_MODELS is off.
describe('toPublicNarration — execution-overview projection (CI-CHAT-0008)', () => {
  beforeEach(() => {
    hideModelsState.on = false;
  });

  it('projects strategy and round progress when present', () => {
    const out = toPublicNarration({
      ...narr('Segunda rodada concluída.'),
      event: {
        type: 'round_complete',
        timestamp: 2,
        strategy: 'debate',
        round: 2,
        totalRounds: 3,
      },
    });
    expect(out.strategy).toBe('debate');
    expect(out.round).toBe(2);
    expect(out.total_rounds).toBe(3);
  });

  it('projects the model_failed triad (role/error_code/provider)', () => {
    const out = toPublicNarration({
      ...narr('Um participante falhou.'),
      event: {
        type: 'model_failed',
        timestamp: 3,
        strategy: 'consensus',
        role: 'voter',
        errorCode: 'timeout',
        provider: 'aihubmix',
      },
    });
    expect(out.event).toBe('model_failed');
    expect(out.role).toBe('voter');
    expect(out.error_code).toBe('timeout');
    expect(out.provider).toBe('aihubmix');
  });

  it('projects model identities when AILIN_HIDE_MODELS is off', () => {
    const out = toPublicNarration({
      ...narr('Um analista respondeu.'),
      event: {
        type: 'model_response',
        timestamp: 4,
        strategy: 'consensus',
        modelId: 'gpt-x',
        models: ['gpt-x', 'claude-y'],
      },
    });
    expect(out.model_id).toBe('gpt-x');
    expect(out.models).toEqual(['gpt-x', 'claude-y']);
  });

  it('OMITS model identities when AILIN_HIDE_MODELS is on (no leak past the flag)', () => {
    hideModelsState.on = true;
    const out = toPublicNarration({
      ...narr('Um analista respondeu.'),
      event: {
        type: 'model_response',
        timestamp: 5,
        strategy: 'consensus',
        modelId: 'gpt-x',
        models: ['gpt-x', 'claude-y'],
      },
    });
    expect(out.model_id).toBeUndefined();
    expect(out.models).toBeUndefined();
    // Non-identity context still flows — the overview stays useful.
    expect(out.strategy).toBe('consensus');
  });

  it('the SSE off-channel chunk carries the same projection', () => {
    const c = buildObserverChunk({
      ...narr('Rodada final.'),
      event: { type: 'round_complete', timestamp: 6, strategy: 'debate', round: 3, totalRounds: 3 },
    }) as unknown as { ailin_metadata: Record<string, unknown> };
    expect(c.ailin_metadata.strategy).toBe('debate');
    expect(c.ailin_metadata.round).toBe(3);
    expect(c.ailin_metadata.total_rounds).toBe(3);
  });
});
