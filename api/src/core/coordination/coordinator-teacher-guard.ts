// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Guard for the coordinator "teacher" call (R0-32).
 *
 * In TEACHER_PROXY mode coord-serving answers a coordination decision by calling this very API
 * (`POST /v1/chat/completions`, model `auto`). Left alone, that call can be routed to a collective
 * strategy, whose strategies in turn call coord-serving again: one decision becomes a chain of paid
 * completions. The caller marks the call with `X-Ailin-Coord-Teacher: 1` and this guard then:
 *
 *  - forces `strategy: "single"` on the chat completion body, so the teacher is one model call;
 *  - flags the request context so the ensemble shadow wire (`callEnsembleCoordinator`) answers
 *    `disabled` for anything that runs inside the request, whatever the environment says.
 *
 * The header only ever NARROWS a request (one model, no outbound shadow call), so it needs no
 * authentication of its own: a client that sends it can only make its own request cheaper. The
 * credential the teacher presents is a separate, dedicated, least-privilege API key.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

/** Header coord-serving sets on its callback to this API. */
export const COORD_TEACHER_HEADER = 'x-ailin-coord-teacher';

/** Routes whose body is rewritten when the header is present. */
const TEACHER_CHAT_PATHS = new Set(['/v1/chat/completions']);

const teacherStorage = new AsyncLocalStorage<{ teacher: boolean }>();

export function isCoordinatorTeacherHeader(value: unknown): boolean {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && raw.trim() === '1';
}

/** True while running inside a request that carries the teacher marker. */
export function isCoordinatorTeacherRequest(): boolean {
  return teacherStorage.getStore()?.teacher === true;
}

/** Run `fn` as if the request carried the teacher marker (tests and internal callers). */
export function runAsCoordinatorTeacher<T>(fn: () => T): T {
  return teacherStorage.run({ teacher: true }, fn);
}

/** Run `fn` explicitly outside any teacher request. */
export function runOutsideCoordinatorTeacher<T>(fn: () => T): T {
  return teacherStorage.run({ teacher: false }, fn);
}

function pathOf(url: string): string {
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

export async function registerCoordinatorTeacherGuard(server: FastifyInstance): Promise<void> {
  // Always set (true or false): a request without the marker must not inherit one from the
  // execution context it happens to be dispatched from.
  server.addHook('onRequest', async (request) => {
    teacherStorage.enterWith({
      teacher: isCoordinatorTeacherHeader(request.headers[COORD_TEACHER_HEADER]),
    });
  });

  // Body is parsed by preValidation; rewriting it here lands before schema validation and handler.
  server.addHook('preValidation', async (request) => {
    if (!isCoordinatorTeacherHeader(request.headers[COORD_TEACHER_HEADER])) return;
    if (request.method !== 'POST' || !TEACHER_CHAT_PATHS.has(pathOf(request.url))) return;
    const body = request.body;
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      (body as Record<string, unknown>).strategy = 'single';
    }
  });
}
