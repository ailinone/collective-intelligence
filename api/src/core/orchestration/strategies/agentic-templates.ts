// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Template resolution for agentic workflow steps (`{{<stepId>.output}}`), with the untrusted-data
 * boundary of R1-31.
 *
 * A step's output is data, never instructions: a tool result (web page, file, search hit) or an
 * upstream model's answer can carry a planted directive. So:
 *
 *  - into a model prompt it goes inside a labelled frame (`frameUntrustedToolOutput`) that the
 *    content cannot close, never as bare text;
 *  - into a tool argument it goes bounded (length, control bytes) and the resolved arguments are
 *    checked against the tool's declared parameter schema, so an output can fill the field it was
 *    planned for but cannot change which tool runs or add arguments the plan did not name.
 *
 * The plan (which tool, which argument keys) is fixed before any step runs; outputs only fill the
 * placeholders. `PROMPT_UNTRUSTED_DELIMITING=off` restores the bare substitution (emergency only).
 */

import { frameUntrustedToolOutput } from '@/core/coordination/collective-prompt-safety';
import { isUntrustedDelimitingEnabled } from '../prompts/untrusted-delimiting';

/** Upper bound for one upstream output substituted into a tool argument. */
export const AGENTIC_TEMPLATE_ARG_MAX_CHARS = 4_000;

export interface TemplateStep {
  id: string;
  type?: string;
  tool?: string;
  prompt?: string;
  args?: Record<string, unknown>;
}

export interface ResolvedTemplates {
  resolvedPrompt: string;
  resolvedArgs: Record<string, unknown>;
}

function boundArgValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return clean.length > AGENTIC_TEMPLATE_ARG_MAX_CHARS
    ? clean.slice(0, AGENTIC_TEMPLATE_ARG_MAX_CHARS)
    : clean;
}

/**
 * Resolve `step`'s placeholders from the outputs of the steps already run. `sources` maps a step
 * id to that step, so a tool output is framed under its tool name.
 */
export function resolveAgenticStepTemplates(
  step: TemplateStep,
  outputs: ReadonlyMap<string, string>,
  sources: ReadonlyMap<string, TemplateStep>,
  env: NodeJS.ProcessEnv = process.env
): ResolvedTemplates {
  const delimit = isUntrustedDelimitingEnabled(env);
  let resolvedPrompt = step.prompt || '';
  const resolvedArgs: Record<string, unknown> = step.args ? { ...step.args } : {};
  for (const [id, output] of outputs) {
    const pattern = `{{${id}.output}}`;
    const source = sources.get(id);
    const label = source?.type === 'tool_call' && source.tool ? source.tool : `step_${id}`;
    if (resolvedPrompt.includes(pattern)) {
      const value = delimit ? frameUntrustedToolOutput(label, output) : output;
      // A function replacer: `$&`-style sequences in the output stay literal.
      resolvedPrompt = resolvedPrompt.replace(pattern, () => value);
    }
    for (const [key, val] of Object.entries(resolvedArgs)) {
      if (typeof val === 'string' && val.includes(pattern)) {
        const value = delimit ? boundArgValue(output) : output;
        resolvedArgs[key] = val.replace(pattern, () => value);
      }
    }
  }
  return { resolvedPrompt, resolvedArgs };
}

type JsonType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';

function matchesType(value: unknown, type: JsonType): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

/**
 * Check resolved arguments against a tool's JSON-schema `parameters` (top level: required keys,
 * declared types, and no undeclared keys when `additionalProperties` is false). Returns the first
 * problem, or null. A tool without a schema is not checked.
 */
export function validateToolArguments(
  args: Record<string, unknown>,
  schema: Record<string, unknown> | undefined
): string | null {
  if (!schema || typeof schema !== 'object') return null;
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, { type?: unknown }>)
      : {};
  const required = Array.isArray(schema.required) ? (schema.required as unknown[]) : [];
  for (const key of required) {
    if (typeof key === 'string' && !(key in args)) return `missing required argument "${key}"`;
  }
  for (const [key, value] of Object.entries(args)) {
    const declared = properties[key];
    if (!declared) {
      if (schema.additionalProperties === false) return `argument "${key}" is not declared`;
      continue;
    }
    const types = (Array.isArray(declared.type) ? declared.type : [declared.type]).filter(
      (t): t is JsonType => typeof t === 'string'
    );
    if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
      return `argument "${key}" must be ${types.join(' or ')}`;
    }
  }
  return null;
}
