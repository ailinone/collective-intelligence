// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI→CHAT WIRE CONTRACT (frozen document, both repos carry a byte-identical
 * copy of fixtures/ci-chat-wire-contract-v1.json).
 *
 * The chat backend's middleware (ailin_chat/utils/middleware.py) converts the
 * `ailin_metadata` frames emitted here into user-visible status events. That
 * conversion is written against THESE shapes — a silent rename or removal on
 * the ci side would drop narration on the floor with no error anywhere.
 *
 * Layers of pinning:
 *  - `buildMediaProgressChunk` (the real emitter) must produce the golden
 *    progress frame exactly.
 *  - Every other frame is typed against its interface (compile-time: a field
 *    rename/removal breaks `tsc` in the gates) AND key-set frozen at runtime
 *    (so OPTIONAL fields cannot silently vanish either).
 *  - The completion metadata must NOT carry a `type` discriminator — branding
 *    redaction and responses-routes classification branch on that absence
 *    (see AilinMetadata.stream_recovery's doc).
 * Additive evolution is allowed: add the field to the fixture + key list in
 * BOTH repos in the same wave; renames/removals need a version bump.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { buildMediaProgressChunk } from '@/utils/sse';
import type {
  AilinClarificationMetadata,
  AilinErrorMetadata,
  AilinMetadata,
  AilinObserverMetadata,
} from '@/types';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/ci-chat-wire-contract-v1.json', import.meta.url), 'utf8')
) as {
  version: string;
  frames: Record<string, Record<string, unknown>>;
};

const sortedKeys = (o: Record<string, unknown>) => Object.keys(o).sort();

describe('ci→chat wire contract (ci-chat-wire-v1)', () => {
  it('version matches the frozen document', () => {
    expect(fixture.version).toBe('ci-chat-wire-v1');
  });

  it('buildMediaProgressChunk emits the golden progress_media frame exactly', () => {
    const chunk = buildMediaProgressChunk('image', 30, 'ailin-auto');
    expect(chunk.ailin_metadata).toEqual(fixture.frames.progress_media);
  });

  it('progress frames carry exactly the frozen key set (both variants)', () => {
    expect(sortedKeys(fixture.frames.progress_media)).toEqual([
      'key',
      'message',
      'models',
      'params',
      'step',
      'total',
      'type',
    ]);
    expect(sortedKeys(fixture.frames.progress_heartbeat)).toEqual([
      'message',
      'step',
      'total',
      'type',
    ]);
  });

  it('observer frame conforms to AilinObserverMetadata with full optionals', () => {
    // Compile-time pin: renames/removals of ANY field (including optionals)
    // break tsc, not just this test.
    const full: Required<Omit<AilinObserverMetadata, 'type'>> & {
      type: 'observer';
    } = fixture.frames.observer as unknown as typeof full;
    expect(full.type).toBe('observer');
    expect(full.narration_id).toBe('n-abc123');
    expect(sortedKeys(fixture.frames.observer)).toEqual([
      'event',
      'narration',
      'narration_id',
      'observer_duration_ms',
      'partial',
      'reasoning',
      'type',
    ]);
  });

  it('observer_inline is an observer subset with only the required keys', () => {
    const inline: AilinObserverMetadata = fixture.frames.observer_inline as AilinObserverMetadata;
    expect(inline.type).toBe('observer_inline');
    expect(sortedKeys(fixture.frames.observer_inline)).toEqual(['event', 'narration', 'type']);
    expect(sortedKeys(fixture.frames.observer_inline)).toEqual(
      sortedKeys(fixture.frames.observer).filter((k) =>
        ['event', 'narration', 'type'].includes(k)
      )
    );
  });

  it('clarification and error frames keep their frozen minimal key sets', () => {
    const clarification: Required<AilinClarificationMetadata> =
      fixture.frames.clarification as AilinClarificationMetadata;
    expect(clarification.questions).toContain('relatório');
    expect(sortedKeys(fixture.frames.clarification)).toEqual([
      'ambiguity_score',
      'questions',
      'type',
    ]);

    const err: Required<AilinErrorMetadata> = fixture.frames.error as AilinErrorMetadata;
    expect(err.code).toBe('context_exceeded');
    expect(sortedKeys(fixture.frames.error)).toEqual(['code', 'type']);
  });

  it('completion metadata conforms to AilinMetadata and NEVER carries a type discriminator', () => {
    const completion: AilinMetadata = fixture.frames.completion as AilinMetadata;
    expect(completion.strategy_used).toBe('debate');
    expect(completion.verification?.verified_model_id).toBe('model-a');
    expect(sortedKeys(fixture.frames.completion)).toEqual([
      'aggregation_method',
      'cache_hit',
      'cost_usd',
      'degraded',
      'execution_time_ms',
      'fallback_chain',
      'final_decider_model_id',
      'model_count',
      'model_substituted',
      'models_used',
      'resolved_model',
      'resolved_strategy',
      'strategy_used',
      'stream_recovery',
      'verification',
    ]);
    // Branding redaction + responses-routes classification branch on the
    // ABSENCE of `type` for the completion shape.
    expect('type' in fixture.frames.completion).toBe(false);
  });

  it('branch envelope frames carry exactly the frozen key set (0007a wave 2)', () => {
    // toPublicNarration's branch slice: branch_id composes round +
    // participant_index; model_id/models ride the frame but the CHAT side is
    // responsible for honoring AILIN_HIDE_MODELS semantics they were
    // produced under (ci gates them at projection time).
    expect(sortedKeys(fixture.frames.observer_branch)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'models',
      'narration',
      'observer_duration_ms',
      'participant_index',
      'role',
      'round',
      'strategy',
      'type',
    ]);
    expect(fixture.frames.observer_branch.event).toBe('model_response');
    expect(fixture.frames.observer_branch.branch_id).toBe(
      `${fixture.frames.observer_branch.round}-${fixture.frames.observer_branch.participant_index}`
    );
    expect(sortedKeys(fixture.frames.observer_branch_done)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'narration',
      'observer_duration_ms',
      'participant_index',
      'role',
      'round',
      'strategy',
      'type',
    ]);
    expect(fixture.frames.observer_branch_done.event).toBe('model_succeeded');
  });

  it('every chunk variant is discriminated; only completion is not', () => {
    const chunkVariants = [
      'progress_media',
      'observer',
      'observer_inline',
      'observer_branch',
      'observer_branch_done',
      'clarification',
      'error',
    ];
    for (const name of chunkVariants) {
      expect(fixture.frames[name], name).toHaveProperty('type');
    }
    expect('type' in fixture.frames.completion).toBe(false);
  });

  it('tool_call frames (CI-CHAT-0021) keep their frozen key set', () => {
    expect(sortedKeys(fixture.frames.tool_call)).toEqual([
      'duration_ms',
      'success',
      'tool_call_id',
      'tool_name',
      'type',
    ]);
  });

  it('branch frames (0007a) keep their frozen key sets', () => {
    // model_response with branch identity (flag ON only). model_id/provider
    // respect hideModels at the projection; model_name is NEVER projected.
    expect(sortedKeys(fixture.frames.observer_branch_response)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'narration',
      'narration_id',
      'observer_duration_ms',
      'participant_index',
      'provider',
      'role',
      'round',
      'strategy',
      'type',
    ]);
    // model_succeeded — same shape family; total_rounds may accompany round.
    expect(sortedKeys(fixture.frames.observer_branch_succeeded)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'narration',
      'narration_id',
      'observer_duration_ms',
      'participant_index',
      'provider',
      'role',
      'round',
      'strategy',
      'total_rounds',
      'type',
    ]);
    // model_failed — ci#752 traffic that ALREADY flows flag-off: frozen as-is.
    expect(sortedKeys(fixture.frames.observer_model_failed)).toEqual([
      'attempt',
      'error_code',
      'event',
      'model_id',
      'narration',
      'narration_id',
      'observer_duration_ms',
      'participant_index',
      'provider',
      'role',
      'strategy',
      'type',
    ]);
    // parents: structural twin passes through with camelCase agentId.
    expect(sortedKeys(fixture.frames.observer_branch_parents)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'narration',
      'narration_id',
      'observer_duration_ms',
      'parents',
      'participant_index',
      'provider',
      'role',
      'round',
      'strategy',
      'type',
    ]);
    const parents = fixture.frames.observer_branch_parents.parents as Array<{
      round: number;
      agentId: string;
    }>;
    expect(parents).toEqual([
      { round: 1, agentId: 'agent-gpt-4o' },
      { round: 1, agentId: 'agent-claude-sonnet' },
    ]);
    // Adopted from chat's Onda-1 copy (the fixture copies had drifted —
    // chat#187 added these speculatively). Converged into the shared union.
    expect(sortedKeys(fixture.frames.observer_branch)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'models',
      'narration',
      'observer_duration_ms',
      'participant_index',
      'role',
      'round',
      'strategy',
      'type',
    ]);
    expect(sortedKeys(fixture.frames.observer_branch_done)).toEqual([
      'branch_id',
      'event',
      'model_id',
      'narration',
      'observer_duration_ms',
      'participant_index',
      'role',
      'round',
      'strategy',
      'type',
    ]);
  });
});
