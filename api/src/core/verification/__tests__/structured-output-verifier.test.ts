// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import {
  STRUCTURED_OUTPUT_METHOD,
  structuredOutputContract,
  verifyStructuredOutput,
  type StructuredOutputStatus,
} from '../structured-output-verifier';

const schemaFormat = (schema: unknown) => ({ type: 'json_schema', json_schema: { name: 'x', schema, strict: true } });

const PERSON = {
  type: 'object',
  required: ['name', 'age'],
  additionalProperties: false,
  properties: { name: { type: 'string' }, age: { type: 'integer', minimum: 0 } },
};

describe('structured-output verifier', () => {
  it('does not apply without a structured contract', () => {
    expect(verifyStructuredOutput(undefined, 'hello').applicable).toBe(false);
    expect(verifyStructuredOutput({ type: 'text' }, 'hello').applicable).toBe(false);
    expect(structuredOutputContract({ type: 'json_object' })).toEqual({ type: 'json_object' });
  });

  it('json_object: an object passes, anything else fails', () => {
    expect(verifyStructuredOutput({ type: 'json_object' }, '{"a":1}').status).toBe('passed');
    expect(verifyStructuredOutput({ type: 'json_object' }, '[1,2]').status).toBe('schema_violation');
    expect(verifyStructuredOutput({ type: 'json_object' }, 'Sure! {"a":1}').status).toBe('invalid_json');
  });

  it('json_schema: validates the answer against the client schema', () => {
    const ok = verifyStructuredOutput(schemaFormat(PERSON), '{"name":"Ana","age":31}');
    const status: StructuredOutputStatus | undefined = ok.status;
    expect(status).toBe('passed');
    expect(ok.method).toBe(STRUCTURED_OUTPUT_METHOD);
    const bad = verifyStructuredOutput(schemaFormat(PERSON), '{"name":"Ana","age":-1}');
    expect(bad.status).toBe('schema_violation');
    expect(bad.errors[0]).toContain('/age');
    expect(verifyStructuredOutput(schemaFormat(PERSON), '{"name":"Ana"}').status).toBe('schema_violation');
  });

  it('is unverifiable, never passed, for a missing, invalid or oversized schema', () => {
    expect(verifyStructuredOutput({ type: 'json_schema', json_schema: {} }, '{}').status).toBe('unverifiable');
    expect(verifyStructuredOutput(schemaFormat({ type: 'no-such-type' }), '{}').status).toBe('unverifiable');
    const huge = { type: 'object', description: 'x'.repeat(70_000) };
    expect(verifyStructuredOutput(schemaFormat(huge), '{}').status).toBe('unverifiable');
  });

  it('runs patterns on the linear matcher: a backtracking bomb answers quickly', () => {
    const schema = { type: 'object', properties: { s: { type: 'string', pattern: '^(a+)+$' } } };
    const started = Date.now();
    const v = verifyStructuredOutput(schemaFormat(schema), JSON.stringify({ s: `${'a'.repeat(40)}!` }));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(v.status).toBe('schema_violation');
    expect(verifyStructuredOutput(schemaFormat(schema), '{"s":"aaaa"}').status).toBe('passed');
  });

  it('a pattern the linear matcher cannot honour makes the schema unverifiable', () => {
    const schema = { type: 'object', properties: { s: { type: 'string', pattern: '(a)\\1' } } };
    expect(verifyStructuredOutput(schemaFormat(schema), '{"s":"aa"}').status).toBe('unverifiable');
  });
});
