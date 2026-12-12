// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Structured-response verifier (R2-04).
 *
 * When the client asked for JSON (`response_format: { type: 'json_object' }`)
 * or for JSON that follows a schema (`{ type: 'json_schema', json_schema:
 * { schema } }`), the answer either honours that contract or it does not, and
 * that is decidable without a model. This module decides it.
 *
 * Client schemas are untrusted input that is compiled to code and run against
 * model output, so:
 *  - the schema is limited in size; a larger one is reported `unverifiable`;
 *  - `pattern` / `patternProperties` run on the linear-time matcher, never on
 *    the backtracking engine; a pattern it cannot honour makes the schema
 *    `unverifiable`, never `passed`;
 *  - compiled validators are cached by schema text, with a bound.
 */

import Ajv, { type CodeOptions, type ValidateFunction } from 'ajv';
import { compileLinearRegex } from '@/core/orchestration/verification/linear-regex';

type RegExpEngine = NonNullable<CodeOptions['regExp']>;

export const STRUCTURED_OUTPUT_METHOD = 'json-schema-v1' as const;

const MAX_SCHEMA_CHARS = 64 * 1024;
const MAX_OUTPUT_CHARS = 1024 * 1024;
const MAX_CACHED_VALIDATORS = 128;
const MAX_REPORTED_ERRORS = 5;

export type StructuredOutputStatus = 'passed' | 'invalid_json' | 'schema_violation' | 'unverifiable';

export interface StructuredOutputVerdict {
  kind: 'structured_output';
  method: typeof STRUCTURED_OUTPUT_METHOD;
  /** False when the request did not ask for structured output. */
  applicable: boolean;
  contract?: 'json_object' | 'json_schema';
  status?: StructuredOutputStatus;
  errors: string[];
}

interface Contract {
  type: 'json_object' | 'json_schema';
  schema?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The structured-output contract a request carries, or null. */
export function structuredOutputContract(responseFormat: unknown): Contract | null {
  if (!isRecord(responseFormat)) return null;
  if (responseFormat.type === 'json_object') return { type: 'json_object' };
  if (responseFormat.type === 'json_schema') {
    const spec = responseFormat.json_schema;
    return { type: 'json_schema', schema: isRecord(spec) ? spec.schema : undefined };
  }
  return null;
}

class UnsupportedPattern extends Error {}

const ajv = new Ajv({
  strict: false,
  allErrors: false,
  validateSchema: true,
  code: { regExp: linearRegExpEngine() },
});

/** Ajv regexp engine on the linear-time matcher (no backtracking on model output). */
function linearRegExpEngine(): RegExpEngine {
  const engine = (pattern: string, flags: string) => {
    const compiled = compileLinearRegex(pattern, `${flags.replace('u', '')}u`);
    if (!compiled) throw new UnsupportedPattern(`pattern not supported: ${pattern.slice(0, 80)}`);
    return { test: (input: string) => compiled.test(input) };
  };
  return Object.assign(engine, { code: 'linearRegExp' });
}

const validators = new Map<string, ValidateFunction | Error>();

function validatorFor(schemaText: string, schema: unknown): ValidateFunction | Error {
  const cached = validators.get(schemaText);
  if (cached) return cached;
  let compiled: ValidateFunction | Error;
  try {
    compiled = ajv.compile(schema as object);
  } catch (err) {
    compiled = err instanceof Error ? err : new Error(String(err));
  }
  if (validators.size >= MAX_CACHED_VALIDATORS) {
    const oldest = validators.keys().next().value;
    if (oldest !== undefined) validators.delete(oldest);
  }
  validators.set(schemaText, compiled);
  return compiled;
}

function verdict(
  contract: Contract,
  status: StructuredOutputStatus,
  errors: string[] = []
): StructuredOutputVerdict {
  return {
    kind: 'structured_output',
    method: STRUCTURED_OUTPUT_METHOD,
    applicable: true,
    contract: contract.type,
    status,
    errors: errors.slice(0, MAX_REPORTED_ERRORS),
  };
}

function checkSchema(contract: Contract, value: unknown): StructuredOutputVerdict {
  if (!isRecord(contract.schema) && typeof contract.schema !== 'boolean') {
    return verdict(contract, 'unverifiable', ['json_schema.schema is missing']);
  }
  let schemaText: string;
  try {
    schemaText = JSON.stringify(contract.schema);
  } catch {
    return verdict(contract, 'unverifiable', ['schema is not serializable']);
  }
  if (schemaText.length > MAX_SCHEMA_CHARS) {
    return verdict(contract, 'unverifiable', [`schema larger than ${MAX_SCHEMA_CHARS} characters`]);
  }
  const validate = validatorFor(schemaText, contract.schema);
  if (validate instanceof Error) return verdict(contract, 'unverifiable', [validate.message]);
  try {
    if (validate(value)) return verdict(contract, 'passed');
  } catch (err) {
    return verdict(contract, 'unverifiable', [err instanceof Error ? err.message : String(err)]);
  }
  const errors = (validate.errors ?? []).map(
    (e) => `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`
  );
  return verdict(contract, 'schema_violation', errors);
}

/** Verify an answer against the structured-output contract of its request. */
export function verifyStructuredOutput(
  responseFormat: unknown,
  answer: string
): StructuredOutputVerdict {
  const contract = structuredOutputContract(responseFormat);
  if (!contract) {
    return { kind: 'structured_output', method: STRUCTURED_OUTPUT_METHOD, applicable: false, errors: [] };
  }
  if (answer.length > MAX_OUTPUT_CHARS) {
    return verdict(contract, 'unverifiable', [`answer larger than ${MAX_OUTPUT_CHARS} characters`]);
  }
  let value: unknown;
  try {
    value = JSON.parse(answer.trim());
  } catch (err) {
    return verdict(contract, 'invalid_json', [err instanceof Error ? err.message : 'not JSON']);
  }
  if (contract.type === 'json_object') {
    return isRecord(value)
      ? verdict(contract, 'passed')
      : verdict(contract, 'schema_violation', ['the answer is JSON but not an object']);
  }
  return checkSchema(contract, value);
}
