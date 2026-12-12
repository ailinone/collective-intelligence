// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * 0007a — toPublicNarration branch-identity projection.
 *
 * The public narration whitelist gains participant_index / branch_id — and,
 * wire-v2, `parents` (sanitized structural twin, camelCase agentId). Model
 * identity rides the raw branch events (wire-v2) but stays gated HERE:
 * `model_id`/`models` only project when AILIN_HIDE_MODELS is off (0008's
 * documented behavior), and `model_name` is never projected.
 */

import { describe, it, expect } from 'vitest';
import { toPublicNarration } from '../observer-service';
import type { ObserverNarration } from '@/types';

function narrationWithEvent(event: Record<string, unknown>): ObserverNarration {
  return {
    event: { type: 'model_response', timestamp: 1, strategy: 'debate', ...event },
    narration: 'O participante 2 está respondendo.',
    durationMs: 12,
  } as unknown as ObserverNarration;
}

describe('toPublicNarration — 0007a branch identity', () => {
  it('projects participant_index / branch_id alongside 0008 round/role', () => {
    const pub = toPublicNarration(
      narrationWithEvent({ round: 2, participantIndex: 1, role: 'voter' })
    );
    expect(pub.event).toBe('model_response');
    expect(pub.narration).toBe('O participante 2 está respondendo.');
    expect(pub.duration_ms).toBe(12);
    expect(pub.round).toBe(2);
    expect(pub.role).toBe('voter');
    expect(pub.participant_index).toBe(1);
    expect(pub.branch_id).toBe('2-1');
  });

  it('omits branch fields entirely when the event carries no branch identity', () => {
    const pub = toPublicNarration(narrationWithEvent({}));
    expect('participant_index' in pub).toBe(false);
    expect('branch_id' in pub).toBe(false);
  });

  it('round without participantIndex projects round but no branch_id', () => {
    const pub = toPublicNarration(narrationWithEvent({ round: 3 }));
    expect(pub.round).toBe(3);
    expect('participant_index' in pub).toBe(false);
    expect('branch_id' in pub).toBe(false);
  });

  it('negative: model identity NEVER appears in any key the 0007a slice adds', () => {
    const pub = toPublicNarration(
      narrationWithEvent({
        round: 0,
        participantIndex: 0,
        role: 'primary',
        modelName: 'gpt-4o',
        modelId: 'openai/gpt-4o',
        model: 'gpt-4o',
      })
    );
    // The branch trio is exactly round/role/participant_index/branch_id —
    // modelName/modelId on the raw event must not leak through any 0007a
    // field (branch_id is derived from round+index only).
    expect(pub.participant_index).toBe(0);
    expect(pub.branch_id).toBe('0-0');
    expect(pub.role).toBe('primary');
    const flat = JSON.stringify({
      participant_index: pub.participant_index,
      branch_id: pub.branch_id,
      role: pub.role,
      round: pub.round,
    });
    expect(flat).not.toContain('gpt-4o');
  });

  it('wire-v2: projects parents as a structural twin (camelCase agentId preserved)', () => {
    const pub = toPublicNarration(
      narrationWithEvent({
        round: 2,
        participantIndex: 2,
        parents: [
          { round: 1, agentId: 'agent-a' },
          { round: 1, agentId: 'agent-b' },
        ],
      })
    );
    expect(pub.parents).toEqual([
      { round: 1, agentId: 'agent-a' },
      { round: 1, agentId: 'agent-b' },
    ]);
  });

  it('wire-v2: sanitize drops malformed parent refs, keeps well-formed ones', () => {
    const pub = toPublicNarration(
      narrationWithEvent({
        round: 2,
        participantIndex: 0,
        parents: [
          { round: 1, agentId: 'ok-ref' },
          { round: 'one' },
          { agentId: 'no-round' },
          { round: Number.NaN, agentId: 'nan-round' },
          { round: 1, agentId: '' },
        ],
      }) as unknown as Record<string, unknown>
    );
    expect(pub.parents).toEqual([{ round: 1, agentId: 'ok-ref' }]);
  });

  it('wire-v2: absent or all-malformed parents leave the key off the wire', () => {
    const absent = toPublicNarration(
      narrationWithEvent({ round: 1, participantIndex: 0 })
    );
    expect('parents' in absent).toBe(false);

    const allMalformed = toPublicNarration(
      narrationWithEvent({
        round: 1,
        participantIndex: 0,
        parents: [{ round: 'bogus' }, 42, null],
      }) as unknown as Record<string, unknown>
    );
    expect('parents' in allMalformed).toBe(false);
  });
});
