// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { FastifyReply } from 'fastify';

/**
 * Sends an error body that a guard (admission, moderation, tenant, allowance) has already built.
 *
 * A route's `schema.response[status]` decides how Fastify serializes a payload. Many routes declare
 * their 4xx as a bare `{ type: 'object' }`; fast-json-stringify then drops every field and the client
 * receives `{}` instead of `max_cost_required` and its message. A guard runs before the route's own
 * handler and cannot know which schema it will meet, so it hands Fastify a string that is already
 * JSON: a string payload with a JSON content type is sent as it is, whatever the route declared.
 */
export function sendErrorJson(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply
    .code(status)
    .type('application/json; charset=utf-8')
    .send(JSON.stringify(body));
}
