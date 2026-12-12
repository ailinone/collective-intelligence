// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Registry of environment variables (R4-06): one declaration per variable (name, type, default,
 * owner, description, rollback), a check run at boot, typed readers for new code and the generator
 * of the document that lists them (api/docs/ENV_REGISTRY.md).
 *
 * A variable the code reads must be declared here. The test in config/__tests__/env-registry.test.ts
 * fails when a `process.env.X` appears that is neither declared nor in the shrinking list of names
 * still to be declared (env-registry.legacy.json).
 *
 * The module imports no configuration, logger or database code, so the boot check and the
 * generator can run without loading the application.
 */

import { AGENT_SPECS } from './agents';
import { AGENT_TOOL_SPECS } from './agent-tools';
import { BILLING_SPECS } from './billing';
import { DATA_PRIVACY_SPECS } from './data-privacy';
import { IDENTITY_SPECS } from './identity';
import { LATENCY_SPECS } from './latency';
import { LEARNING_SPECS } from './learning';
import { MECHANISM_SPECS } from './mechanisms';
import { MEDIA_SPECS } from './media';
import { ORCHESTRATION_SPECS } from './orchestration';
import { RUNTIME_SPECS } from './runtime';
import { SAFETY_SPECS } from './safety';
import type { EnvIssue, EnvKind, EnvOwner, EnvSpec } from './types';

export type { EnvIssue, EnvKind, EnvOwner, EnvSpec } from './types';

export const ENV_SPECS = [
  ...AGENT_SPECS,
  ...AGENT_TOOL_SPECS,
  ...BILLING_SPECS,
  ...DATA_PRIVACY_SPECS,
  ...IDENTITY_SPECS,
  ...LATENCY_SPECS,
  ...ORCHESTRATION_SPECS,
  ...LEARNING_SPECS,
  ...MECHANISM_SPECS,
  ...MEDIA_SPECS,
  ...RUNTIME_SPECS,
  ...SAFETY_SPECS,
] as const;

type AnySpec = (typeof ENV_SPECS)[number];
type NamesOfKind<K extends EnvKind> = Extract<AnySpec, { readonly kind: K }>['name'];

const ENV_OWNERS: readonly EnvOwner[] = ['billing', 'identity', 'safety', 'memory', 'orchestration', 'resilience', 'platform', 'data'];
const ENV_KINDS: readonly EnvKind[] = ['boolean', 'enum', 'integer', 'number', 'string', 'list', 'secret'];

const BY_NAME: ReadonlyMap<string, EnvSpec> = new Map(ENV_SPECS.map((spec) => [spec.name, spec as EnvSpec]));

export const isRegistered = (name: string): boolean => BY_NAME.has(name);
export const registeredNames = (): string[] => [...BY_NAME.keys()].sort();

type Env = Readonly<Record<string, string | undefined>>;

const NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const isSecret = (spec: EnvSpec): boolean => spec.secret === true || spec.kind === 'secret';
const shown = (raw: string): string => JSON.stringify(raw.length > 60 ? `${raw.slice(0, 60)}...` : raw);

// --------------------------------------------------------------------------------------------
// the declaration itself
// --------------------------------------------------------------------------------------------

/** Problems in one declaration (empty when it is sound). */
export function validateSpec(spec: EnvSpec): string[] {
  return [...identityProblems(spec), ...shapeProblems(spec), ...valueProblems(spec)];
}

function identityProblems(spec: EnvSpec): string[] {
  const problems: string[] = [];
  if (!NAME_PATTERN.test(spec.name)) problems.push('the name must be UPPER_SNAKE_CASE');
  if (!ENV_KINDS.includes(spec.kind)) problems.push(`unknown kind ${spec.kind}`);
  if (!ENV_OWNERS.includes(spec.owner)) problems.push(`unknown owner ${spec.owner}`);
  if (spec.description.trim().length < 20) problems.push('the description must say what the variable does');
  return problems;
}

function shapeProblems(spec: EnvSpec): string[] {
  const problems: string[] = [];
  if (spec.kind === 'enum' && (!spec.values || spec.values.length < 2)) problems.push('an enum lists its values');
  if (spec.kind !== 'enum' && spec.values) problems.push('only an enum has values');
  if (spec.kind === 'secret' && spec.defaultValue !== null) problems.push('a secret has no default');
  if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) problems.push('min is above max');
  return problems;
}

function valueProblems(spec: EnvSpec): string[] {
  const problems: string[] = [];
  const checked: Array<[string, string | null | undefined]> = [
    [`the default`, spec.defaultValue],
    [`the production expectation`, spec.production?.expect],
  ];
  for (const [label, value] of checked) {
    const issue = value === null || value === undefined ? null : describeInvalid(spec, value);
    if (issue) problems.push(`${label} ${shown(value as string)} ${issue}`);
  }
  return problems;
}

// --------------------------------------------------------------------------------------------
// the value of a variable
// --------------------------------------------------------------------------------------------

/** Why `raw` is not a valid value for `spec`, or null when it is. Never echoes a secret. */
function describeInvalid(spec: EnvSpec, raw: string): string | null {
  const value = raw.trim();
  const echo = isSecret(spec) ? '' : ` (got ${shown(raw)})`;
  switch (spec.kind) {
    case 'boolean':
      return value === 'true' || value === 'false' ? null : `must be exactly "true" or "false"${echo}`;
    case 'enum':
      return (spec.values ?? []).includes(value.toLowerCase()) ? null : `must be one of ${(spec.values ?? []).join(', ')}${echo}`;
    case 'integer':
    case 'number':
      return describeInvalidNumber(spec, value, echo);
    case 'list':
      return value.split(',').some((item) => item.trim() === '') ? `has an empty entry${echo}` : null;
    default:
      return null;
  }
}

function describeInvalidNumber(spec: EnvSpec, value: string, echo: string): string | null {
  const wantsInteger = spec.kind === 'integer';
  const wellFormed = wantsInteger ? /^-?\d+$/.test(value) : value !== '' && Number.isFinite(Number(value));
  if (!wellFormed) return `must be ${wantsInteger ? 'an integer' : 'a number'}${echo}`;
  const parsed = Number(value);
  if (wantsInteger && !Number.isSafeInteger(parsed)) return `must be a safe integer${echo}`;
  return rangeProblem(spec, parsed, echo);
}

function rangeProblem(spec: EnvSpec, parsed: number, echo: string): string | null {
  if (spec.positive && !(parsed > 0)) return `must be greater than zero${echo}`;
  if (spec.min !== undefined && parsed < spec.min) return `must be at least ${spec.min}${echo}`;
  if (spec.max !== undefined && parsed > spec.max) return `must be at most ${spec.max}${echo}`;
  return null;
}

/** What production is expected to have for one variable, as warnings. */
function productionIssues(spec: EnvSpec, raw: string | undefined, set: boolean): EnvIssue[] {
  const expectation = spec.production;
  if (!expectation) return [];
  const note = expectation.note ? `: ${expectation.note}` : '';
  if (!set) {
    return expectation.required ? [{ name: spec.name, severity: 'warning', message: `${spec.name} is not set in production${note}` }] : [];
  }
  if (expectation.expect === undefined || (raw ?? '').trim().toLowerCase() === expectation.expect.toLowerCase()) return [];
  const seen = isSecret(spec) ? '' : ` is ${shown(raw ?? '')} and`;
  return [{ name: spec.name, severity: 'warning', message: `${spec.name}${seen} production expects ${shown(expectation.expect)}${note}` }];
}

/**
 * Checks every declared variable that is set. A variable that is unset or empty takes its
 * default and is not checked. In production, also reports what production is expected to have
 * (a warning: the value may be deliberate, so it is never a reason to stop the boot).
 */
export function validateEnvironment(env: Env, specs: readonly EnvSpec[] = ENV_SPECS as readonly EnvSpec[]): EnvIssue[] {
  const issues: EnvIssue[] = [];
  const production = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  for (const spec of specs) {
    const raw = env[spec.name];
    const set = raw !== undefined && raw.trim() !== '';
    const problem = set ? describeInvalid(spec, raw) : null;
    if (problem) issues.push({ name: spec.name, severity: 'error', message: `${spec.name} ${problem}` });
    if (production) issues.push(...productionIssues(spec, raw, set));
  }
  return issues;
}

// --------------------------------------------------------------------------------------------
// the boot check
// --------------------------------------------------------------------------------------------

interface BootLog {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

type ValidationMode = 'warn' | 'enforce' | 'off';

export function resolveValidationMode(env: Env): ValidationMode {
  const raw = (env.ENV_REGISTRY_VALIDATION ?? '').trim().toLowerCase();
  return raw === 'enforce' || raw === 'off' ? raw : 'warn';
}

/**
 * Run once at boot, after the secrets are loaded. `warn` (the default) logs what is wrong;
 * `enforce` also stops the boot when a declared variable holds an invalid value; `off` skips it.
 * Production expectations are only ever logged.
 */
export function checkEnvironmentAtBoot(env: Env, log: BootLog): EnvIssue[] {
  const mode = resolveValidationMode(env);
  if (mode === 'off') return [];
  const issues = validateEnvironment(env);
  const errors = issues.filter((issue) => issue.severity === 'error');
  for (const issue of issues) {
    const write = issue.severity === 'error' && mode === 'enforce' ? log.error : log.warn;
    write.call(log, { variable: issue.name, severity: issue.severity, mode }, `environment: ${issue.message}`);
  }
  if (mode === 'enforce' && errors.length > 0) {
    throw new Error(`Invalid environment (ENV_REGISTRY_VALIDATION=enforce): ${errors.map((e) => e.message).join('; ')}`);
  }
  return issues;
}

// --------------------------------------------------------------------------------------------
// typed readers for new code
// --------------------------------------------------------------------------------------------

function specOf(name: string): EnvSpec {
  const spec = BY_NAME.get(name);
  if (!spec) throw new Error(`${name} is not in the environment registry`);
  return spec;
}

/** `true` and `false`, exactly; anything else (and unset) is the declared default. */
export function readBoolean(name: NamesOfKind<'boolean'>, env: Env = process.env): boolean {
  const raw = env[name]?.trim();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return specOf(name).defaultValue === 'true';
}

/** The value as a number, or the declared default when unset or invalid; null when there is no default. */
export function readNumber(name: NamesOfKind<'number' | 'integer'>, env: Env = process.env): number | null {
  const spec = specOf(name);
  const raw = env[name];
  if (raw !== undefined && raw.trim() !== '' && describeInvalid(spec, raw) === null) return Number(raw.trim());
  return spec.defaultValue === null ? null : Number(spec.defaultValue);
}

/** The value in lower case when it is one of the declared values, else the declared default. */
export function readMode(name: NamesOfKind<'enum'>, env: Env = process.env): string | null {
  const spec = specOf(name);
  const raw = env[name]?.trim().toLowerCase();
  return raw !== undefined && (spec.values ?? []).includes(raw) ? raw : spec.defaultValue;
}

/** The trimmed value, or null when unset or empty. A secret is never read through the registry's logging paths. */
export function readText(name: NamesOfKind<'string' | 'list'>, env: Env = process.env): string | null {
  const raw = env[name]?.trim();
  return raw ? raw : specOf(name).defaultValue;
}

// --------------------------------------------------------------------------------------------
// the document
// --------------------------------------------------------------------------------------------

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

export function renderRegistryMarkdown(specs: readonly EnvSpec[], unregisteredCount: number): string {
  const lines = [
    '# Environment variables',
    '',
    'Generated from `api/src/config/env-registry/` by `pnpm exec tsx scripts/env-registry.ts`. Do not edit by hand:',
    'the test `env-registry.test.ts` fails when this file differs from what the registry generates.',
    '',
    `${specs.length} variables are registered. ${unregisteredCount} more are read by the code and are still to be declared (\`api/src/config/env-registry.legacy.json\`); that list can only shrink, and a variable the code starts to read must be declared here.`,
    '',
    'The registry covers the environment of the API and worker processes. Variables of the CI pipeline, the compose files and model-stack are not in it.',
    '',
    'Boot check: `ENV_REGISTRY_VALIDATION` is `warn` (default; logs invalid values), `enforce` (also stops the boot) or `off`.',
    'A variable that is unset or empty takes its default. Booleans are exactly `true` or `false`.',
  ];
  for (const owner of ENV_OWNERS) {
    const rows = specs.filter((spec) => spec.owner === owner).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (rows.length === 0) continue;
    lines.push('', `## ${owner}`, '', '| Variable | Type | Default | What it does | Rollback | In production |', '|---|---|---|---|---|---|');
    for (const spec of rows) {
      const type = spec.kind === 'enum' ? `enum: ${(spec.values ?? []).join(' \\| ')}` : spec.kind;
      const production = spec.production
        ? [spec.production.required ? 'required' : null, spec.production.expect !== undefined ? `expects \`${spec.production.expect}\`` : null, spec.production.note ?? null].filter(Boolean).join('; ')
        : '';
      lines.push(
        `| \`${spec.name}\` | ${cell(type)} | ${spec.defaultValue === null ? 'none' : `\`${cell(spec.defaultValue)}\``} | ${cell(spec.description)} | ${spec.rollback === null ? '' : cell(spec.rollback)} | ${cell(production)} |`
      );
    }
  }
  return `${lines.join('\n')}\n`;
}
