// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * JSON request-body parser.
 *
 * The body the handler sees is exactly what the client sent: this parser (and
 * nothing else registered globally) touches request bodies, and it never
 * rewrites content. Prompts, code, tool schemas and base64 data URLs reach the
 * handlers byte-for-byte; any escaping belongs where the value is rendered or
 * stored (e.g. `sanitizeHTML` for display names), not on the way in.
 *
 * What it does validate, without altering anything: a body carrying a
 * `__proto__` key, or a `constructor.prototype` chain, is rejected with a 400
 * (Fastify's secure JSON parse) instead of silently stripped, so a handler
 * that merges the body into another object cannot be handed a poisoned
 * prototype.
 */

import type { FastifyInstance } from 'fastify';

export function registerJsonBodyParser(server: FastifyInstance): void {
  // Fastify's default parser (secure-json-parse) with explicit rejection of
  // prototype poisoning; it also maps malformed JSON to a 400.
  const parseJson = server.getDefaultJsonParser('error', 'error');

  // Replaces the built-in parser so an EMPTY body (typical for DELETE) is
  // accepted as "no body" instead of a FST_ERR_CTP_EMPTY_JSON_BODY error.
  server.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (!body || (typeof body === 'string' && body.trim().length === 0)) {
      done(null, undefined);
      return;
    }
    if (typeof body !== 'string') {
      done(new Error('Expected string body for JSON parser'), undefined);
      return;
    }
    parseJson(request, body, done);
  });
}
