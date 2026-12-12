// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-32: the coordinator's own teacher call is a single model call and never opens another
 * coordinator call.
 *
 * Before this guard, the teacher call (`POST /v1/chat/completions`, model `auto`) could be routed
 * to a collective strategy, and that strategy would call the coordinator again: one decision
 * became a chain of paid completions.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  COORD_TEACHER_HEADER,
  isCoordinatorTeacherHeader,
  isCoordinatorTeacherRequest,
  registerCoordinatorTeacherGuard,
  runAsCoordinatorTeacher,
  runOutsideCoordinatorTeacher,
} from '../coordinator-teacher-guard';
import {
  callEnsembleCoordinator,
  callEnsembleCoordinatorBreakered,
} from '../ensemble-coordinator-client';
import { runEnsembleInShadow } from '../ensemble-coordinator-shadow';
import type { EnsembleClientConfig, EnsembleDecisionRequest } from '../ensemble-coordinator-types';

const ENABLED: EnsembleClientConfig = {
  enabled: true,
  endpoint: 'http://coord-serving.test/v1/ensemble/decide',
  timeoutMs: 1000,
  shadowMode: true,
  fallbackOnError: true,
};

const REQUEST: EnsembleDecisionRequest = {
  strategy: 'debate',
  decisionType: 'moderator-selection',
  context: {},
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await registerCoordinatorTeacherGuard(app);
  app.post('/v1/chat/completions', async (request) => ({
    strategy: (request.body as Record<string, unknown>).strategy ?? null,
    teacher: isCoordinatorTeacherRequest(),
  }));
  app.post('/v1/responses', async (request) => ({
    strategy: (request.body as Record<string, unknown>).strategy ?? null,
    teacher: isCoordinatorTeacherRequest(),
  }));
  await app.ready();
  return app;
}

describe('coordinator teacher guard — header', () => {
  it('accepts only the literal value 1', () => {
    expect(isCoordinatorTeacherHeader('1')).toBe(true);
    expect(isCoordinatorTeacherHeader(' 1 ')).toBe(true);
    expect(isCoordinatorTeacherHeader(['1'])).toBe(true);
    for (const value of ['0', 'true', '', undefined, null, 1]) {
      expect(isCoordinatorTeacherHeader(value)).toBe(false);
    }
  });
});

describe('coordinator teacher guard — chat completions body', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('forces strategy "single" over whatever the caller asked for', async () => {
    app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { [COORD_TEACHER_HEADER]: '1' },
      payload: { model: 'auto', strategy: 'consensus', messages: [] },
    });
    expect(res.json()).toEqual({ strategy: 'single', teacher: true });
  });

  it('forces strategy "single" when the body had none (model auto)', async () => {
    app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { [COORD_TEACHER_HEADER]: '1' },
      payload: { model: 'auto', messages: [] },
    });
    expect(res.json().strategy).toBe('single');
  });

  it('leaves a request without the marker untouched', async () => {
    app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'auto', strategy: 'consensus', messages: [] },
    });
    expect(res.json()).toEqual({ strategy: 'consensus', teacher: false });
  });

  it('does not rewrite the body of other routes, but still marks the request', async () => {
    app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      headers: { [COORD_TEACHER_HEADER]: '1' },
      payload: { strategy: 'debate' },
    });
    expect(res.json()).toEqual({ strategy: 'debate', teacher: true });
  });

  it('does not leak the marker into the next request', async () => {
    app = await buildApp();
    await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { [COORD_TEACHER_HEADER]: '1' },
      payload: { messages: [] },
    });
    const next = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { messages: [] },
    });
    expect(next.json().teacher).toBe(false);
  });
});

describe('coordinator teacher guard — shadow wire', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('calls the coordinator when the request is not a teacher call (control)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 500 }));
    await runOutsideCoordinatorTeacher(() => callEnsembleCoordinator(REQUEST, ENABLED));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('answers disabled and makes no HTTP call inside a teacher request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await runAsCoordinatorTeacher(async () => {
      expect(await callEnsembleCoordinator(REQUEST, ENABLED)).toEqual({ kind: 'disabled' });
      expect(await callEnsembleCoordinatorBreakered(REQUEST, ENABLED)).toEqual({
        kind: 'disabled',
      });
      expect(await runEnsembleInShadow(REQUEST, { config: ENABLED })).toBeNull();
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is disabled by default in the environment', async () => {
    const { loadEnsembleClientConfig } = await import('../ensemble-coordinator-client');
    expect(loadEnsembleClientConfig({}).enabled).toBe(false);
  });
});
