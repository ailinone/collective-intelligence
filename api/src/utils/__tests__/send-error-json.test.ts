// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A guard's rejection reaches the client whole, whatever the route declared for that status.
 *
 * Many routes declare `response: { 400: { type: 'object' } }`. Fastify's serializer then drops every
 * field, and a client that missed `max_cost` used to receive `{}` with no code and no message.
 */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { sendErrorJson } from '../send-error-json';

const BODY = { error: { code: 'max_cost_required', message: 'Send max_cost.' } };

async function call(sender: 'plain' | 'helper') {
  const app = Fastify({ logger: false });
  app.post(
    '/x',
    {
      schema: { response: { 400: { description: 'Invalid request', type: 'object' } } },
      preHandler: async (_request, reply) => {
        if (sender === 'helper') sendErrorJson(reply, 400, BODY);
        else reply.code(400).send(BODY);
        return reply;
      },
    },
    async () => ({ ok: true })
  );
  const res = await app.inject({ method: 'POST', url: '/x', payload: {} });
  await app.close();
  return res;
}

describe('sendErrorJson', () => {
  it('keeps the whole error body under a bare {type:"object"} response schema', async () => {
    const res = await call('helper');
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json()).toEqual(BODY);
  });

  it('is needed: the same body sent the usual way is emptied by the route schema', async () => {
    const res = await call('plain');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({});
  });
});
