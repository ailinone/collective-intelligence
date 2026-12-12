// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * 0007a wave 2 — deterministic narration templates for the branch events:
 * `model_succeeded` (per-participant completion) and `branch_roster` (fan-out
 * roster at dispatch). Same contract as buildModelFailedNarration: pure,
 * synchronous, zero LLM/network, never reveals model names.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  ObserverService,
  __resetObserverBackendCacheForTests,
} from '../observer-service';
import {
  buildBranchRosterNarration,
  buildModelSucceededNarration,
} from '../observer-templates';
import type { ObserverEvent } from '@/types';

describe('buildModelSucceededNarration', () => {
  it('positions the participant when position and total are known (en)', () => {
    const line = buildModelSucceededNarration({ position: 2, total: 3 });
    expect(line).toBe('Participant 2 of 3 finished its response.');
  });

  it('degrades gracefully without position/total (en)', () => {
    const line = buildModelSucceededNarration({});
    expect(line).toBe('One of the participants finished its response.');
  });

  it('mirrors pt-BR from the user sample', () => {
    const line = buildModelSucceededNarration({ position: 1, total: 3, userSample: 'não consigo rodar isso' });
    expect(line).toBe('Participante 1 de 3 concluiu sua resposta.');
  });

  it('pt-BR degrades gracefully without position/total', () => {
    const line = buildModelSucceededNarration({ userSample: 'por que o céu é azul?' });
    expect(line).toBe('Um dos participantes concluiu sua resposta.');
  });

  it('never reveals a model name', () => {
    const line = buildModelSucceededNarration({ position: 1, total: 2 });
    expect(line).not.toMatch(/model|modelo/i);
  });

  it('is pure and synchronous', () => {
    const start = Date.now();
    for (let i = 0; i < 1000; i++) buildModelSucceededNarration({ position: 1, total: 3 });
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe('buildBranchRosterNarration', () => {
  it('pluralizes the count (en)', () => {
    expect(buildBranchRosterNarration({ count: 3 })).toBe(
      '3 participants are working in parallel in this round.'
    );
  });

  it('singularizes count 1 (en)', () => {
    expect(buildBranchRosterNarration({ count: 1 })).toBe(
      '1 participant is working in this round.'
    );
  });

  it('mirrors pt-BR from the user sample', () => {
    const line = buildBranchRosterNarration({ count: 3, userSample: 'não sei o que fazer' });
    expect(line).toBe('3 participantes estão trabalhando em paralelo nesta rodada.');
  });

  it('pt-BR singularizes count 1', () => {
    expect(buildBranchRosterNarration({ count: 1, userSample: 'olá' })).toBe(
      '1 participante está trabalhando nesta rodada.'
    );
  });

  it('is pure and synchronous', () => {
    const start = Date.now();
    for (let i = 0; i < 1000; i++) buildBranchRosterNarration({ count: 3 });
    expect(Date.now() - start).toBeLessThan(200);
  });
});

describe('ObserverService.emit routing for wave-2 branch events', () => {
  beforeEach(() => {
    __resetObserverBackendCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('model_succeeded routes through the deterministic template — narration ready with NO await and NO fetch', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const observer = new ObserverService({ enabled: true }, 'consensus');
    observer.emit({
      type: 'model_succeeded',
      timestamp: Date.now(),
      strategy: 'consensus',
      participantIndex: 2,
      metadata: { total: 3 },
    });

    const ready = observer.drainReadyNarrations();
    expect(ready).toHaveLength(1);
    expect(ready[0].narration).toBe('Participant 3 of 3 finished its response.');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('branch_roster routes through the deterministic template — narration ready with NO await and NO fetch', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const observer = new ObserverService({ enabled: true }, 'consensus');
    observer.emit({
      type: 'branch_roster',
      timestamp: Date.now(),
      strategy: 'consensus',
      round: 0,
      models: ['m-1', 'm-2', 'm-3'],
    });

    const ready = observer.drainReadyNarrations();
    expect(ready).toHaveLength(1);
    expect(ready[0].narration).toBe('3 participants are working in parallel in this round.');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
