// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Server-side ceilings on what one request may ask for (R0-09 / S1-05).
 *
 * The chat schema had no `maximum` on `max_tokens`, no `maxItems` on `messages`
 * or `tools`, and the `n`, `thinking_budget` and constraint lists were not
 * looked at at all, so the size of a request's cost and CPU was whatever the
 * caller wrote. Each ceiling here is read from the environment on every call
 * (a live operation, reverted by clearing the value). A value that is not a
 * positive integer falls back to the default: a typo can never switch a limit
 * off.
 *
 *   REQUEST_MAX_MESSAGES            default 2048   entries of `messages` / `input`
 *   REQUEST_MAX_TOOLS               default 128    entries of `tools`
 *   REQUEST_MAX_TOKENS_CEILING      default 131072 absolute `max_tokens`
 *   REQUEST_MAX_TOKENS_FREE         default 16384  `max_tokens` on free tiers
 *   REQUEST_MAX_TOKENS_STANDARD     default 65536  `max_tokens` on every other tier but enterprise
 *   REQUEST_MAX_THINKING_BUDGET     default 131072
 *   REQUEST_MAX_N                   default 10     `n` on any route
 *   REQUEST_MAX_CONSTRAINT_ITEMS    default 64     entries of each `ailin_constraints` list
 *   TOOL_LOOP_MAX_ITERATIONS        default 10     hard ceiling of one tool-call loop
 *   ANSWER_CHECK_MAX_PATTERN_CHARS  default 512    `answer_check` regex pattern length
 *   ANSWER_CHECK_MAX_ITEMS          default 256    entries of `needles` / `accepted`
 *   ANSWER_CHECK_MAX_ITEM_CHARS     default 4000   length of one expected / needle / accepted string
 *
 * The enterprise tier is bounded by the absolute ceiling only.
 */

type Env = Record<string, string | undefined>;

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = (env[name] ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export interface RequestLimits {
  readonly maxMessages: number;
  readonly maxTools: number;
  readonly maxTokensCeiling: number;
  readonly maxTokensFree: number;
  readonly maxTokensStandard: number;
  readonly maxThinkingBudget: number;
  readonly maxN: number;
  readonly maxConstraintItems: number;
  readonly maxToolLoopIterations: number;
  readonly maxAnswerCheckPatternChars: number;
  readonly maxAnswerCheckItems: number;
  readonly maxAnswerCheckItemChars: number;
}

export function resolveRequestLimits(env: Env = process.env): RequestLimits {
  const maxTokensCeiling = positiveInt(env, 'REQUEST_MAX_TOKENS_CEILING', 131_072);
  return {
    maxMessages: positiveInt(env, 'REQUEST_MAX_MESSAGES', 2048),
    maxTools: positiveInt(env, 'REQUEST_MAX_TOOLS', 128),
    maxTokensCeiling,
    maxTokensFree: Math.min(maxTokensCeiling, positiveInt(env, 'REQUEST_MAX_TOKENS_FREE', 16_384)),
    maxTokensStandard: Math.min(
      maxTokensCeiling,
      positiveInt(env, 'REQUEST_MAX_TOKENS_STANDARD', 65_536)
    ),
    maxThinkingBudget: positiveInt(env, 'REQUEST_MAX_THINKING_BUDGET', 131_072),
    maxN: positiveInt(env, 'REQUEST_MAX_N', 10),
    maxConstraintItems: positiveInt(env, 'REQUEST_MAX_CONSTRAINT_ITEMS', 64),
    maxToolLoopIterations: positiveInt(env, 'TOOL_LOOP_MAX_ITERATIONS', 10),
    maxAnswerCheckPatternChars: positiveInt(env, 'ANSWER_CHECK_MAX_PATTERN_CHARS', 512),
    maxAnswerCheckItems: positiveInt(env, 'ANSWER_CHECK_MAX_ITEMS', 256),
    maxAnswerCheckItemChars: positiveInt(env, 'ANSWER_CHECK_MAX_ITEM_CHARS', 4000),
  };
}

const FREE_TIERS = new Set(['free', 'sandbox', 'anonymous', 'guest']);

/** The `max_tokens` ceiling that applies to a tier. */
export function maxTokensForTier(tier: string | undefined, limits: RequestLimits): number {
  const name = (tier ?? '').trim().toLowerCase();
  if (name === 'enterprise') return limits.maxTokensCeiling;
  if (FREE_TIERS.has(name)) return limits.maxTokensFree;
  return limits.maxTokensStandard;
}

/** A tool-call loop never runs more rounds than the server ceiling, whatever its caller asked. */
export function clampToolLoopIterations(requested: number, env: Env = process.env): number {
  const ceiling = resolveRequestLimits(env).maxToolLoopIterations;
  if (!Number.isFinite(requested) || requested < 1) return 1;
  return Math.min(Math.floor(requested), ceiling);
}

export type RequestLimitCode =
  | 'messages_exceed_limit'
  | 'tools_exceed_limit'
  | 'max_tokens_exceeds_limit'
  | 'thinking_budget_exceeds_limit'
  | 'n_exceeds_limit'
  | 'constraints_exceed_limit'
  | 'answer_check_exceeds_limit';

export interface RequestLimitViolation {
  code: RequestLimitCode;
  param: string;
  limit: number;
  received: number;
  message: string;
}

export interface RequestLimitBody {
  error: { message: string; type: 'invalid_request_error'; code: RequestLimitCode; param: string };
}

export function requestLimitBody(violation: RequestLimitViolation): RequestLimitBody {
  return {
    error: {
      message: violation.message,
      type: 'invalid_request_error',
      code: violation.code,
      param: violation.param,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const CONSTRAINT_LISTS = [
  'excludedProviders',
  'preferredProviders',
  'requiredCapabilities',
  'requiredTools',
] as const;

/**
 * The first ceiling a request body breaks, or `null`. Reads the fields the
 * chat, responses and extended-thinking bodies share; a field that is absent or
 * of another type is left to the route's own validation.
 */
export function checkRequestLimits(
  body: unknown,
  context: { tier?: string; env?: Env } = {}
): RequestLimitViolation | null {
  const record = asRecord(body);
  if (!record) return null;
  const limits = resolveRequestLimits(context.env ?? process.env);

  for (const key of ['messages', 'input']) {
    const list = record[key];
    if (Array.isArray(list) && list.length > limits.maxMessages) {
      return {
        code: 'messages_exceed_limit',
        param: key,
        limit: limits.maxMessages,
        received: list.length,
        message: `"${key}" has ${list.length} entries; at most ${limits.maxMessages} are accepted per request.`,
      };
    }
  }

  if (Array.isArray(record.tools) && record.tools.length > limits.maxTools) {
    return {
      code: 'tools_exceed_limit',
      param: 'tools',
      limit: limits.maxTools,
      received: record.tools.length,
      message: `"tools" has ${record.tools.length} entries; at most ${limits.maxTools} are accepted per request.`,
    };
  }

  const tokenCeiling = maxTokensForTier(context.tier, limits);
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    const value = finiteNumber(record[key]);
    if (value !== undefined && value > tokenCeiling) {
      return {
        code: 'max_tokens_exceeds_limit',
        param: key,
        limit: tokenCeiling,
        received: value,
        message: `"${key}" is ${value}; at most ${tokenCeiling} output tokens are accepted per request on this plan.`,
      };
    }
  }

  const thinking = finiteNumber(record.thinking_budget);
  if (thinking !== undefined && thinking > limits.maxThinkingBudget) {
    return {
      code: 'thinking_budget_exceeds_limit',
      param: 'thinking_budget',
      limit: limits.maxThinkingBudget,
      received: thinking,
      message: `"thinking_budget" is ${thinking}; at most ${limits.maxThinkingBudget} are accepted per request.`,
    };
  }

  const n = finiteNumber(record.n);
  if (n !== undefined && n > limits.maxN) {
    return {
      code: 'n_exceeds_limit',
      param: 'n',
      limit: limits.maxN,
      received: n,
      message: `"n" is ${n}; at most ${limits.maxN} are accepted per request.`,
    };
  }

  const constraints = asRecord(record.ailin_constraints);
  if (constraints) {
    for (const key of CONSTRAINT_LISTS) {
      const list = constraints[key];
      if (Array.isArray(list) && list.length > limits.maxConstraintItems) {
        return {
          code: 'constraints_exceed_limit',
          param: `ailin_constraints.${key}`,
          limit: limits.maxConstraintItems,
          received: list.length,
          message: `"ailin_constraints.${key}" has ${list.length} entries; at most ${limits.maxConstraintItems} are accepted per request.`,
        };
      }
    }
  }

  const answerCheck = constraints ? asRecord(constraints.answer_check) : undefined;
  if (answerCheck) {
    const tooBig = checkAnswerCheck(answerCheck, limits);
    if (tooBig) return tooBig;
  }

  return null;
}

function answerCheckViolation(
  param: string,
  limit: number,
  received: number,
  what: string
): RequestLimitViolation {
  return {
    code: 'answer_check_exceeds_limit',
    param: `ailin_constraints.answer_check.${param}`,
    limit,
    received,
    message: `"ailin_constraints.answer_check.${param}" ${what} ${received}; at most ${limit} are accepted per request.`,
  };
}

/** Size ceilings on a caller-supplied `answer_check` spec (the regex engine bounds CPU; these bound the spec). */
function checkAnswerCheck(
  spec: Record<string, unknown>,
  limits: RequestLimits
): RequestLimitViolation | null {
  if (typeof spec.pattern === 'string' && spec.pattern.length > limits.maxAnswerCheckPatternChars) {
    return answerCheckViolation(
      'pattern',
      limits.maxAnswerCheckPatternChars,
      spec.pattern.length,
      'has length'
    );
  }
  for (const key of ['needles', 'accepted']) {
    const list = spec[key];
    if (!Array.isArray(list)) continue;
    if (list.length > limits.maxAnswerCheckItems) {
      return answerCheckViolation(key, limits.maxAnswerCheckItems, list.length, 'has');
    }
    for (const item of list) {
      if (typeof item === 'string' && item.length > limits.maxAnswerCheckItemChars) {
        return answerCheckViolation(key, limits.maxAnswerCheckItemChars, item.length, 'holds an entry of length');
      }
    }
  }
  // execution_tests: bounded case count and serialized size (the harness
  // carries every vector into the sandbox run). Same ceilings as
  // EXECUTION_TESTS_MAX_CASES / _MAX_SERIALIZED_CHARS in execution-check.ts,
  // so an oversized spec is a 400 here instead of a silently unverified task.
  if (Array.isArray(spec.tests)) {
    const maxCases = Math.min(64, limits.maxAnswerCheckItems);
    if (spec.tests.length > maxCases) {
      return answerCheckViolation('tests', maxCases, spec.tests.length, 'has');
    }
    let size = 0;
    try {
      size = JSON.stringify(spec.tests).length;
    } catch {
      size = Number.POSITIVE_INFINITY;
    }
    const maxTestsChars = 64_000;
    if (size > maxTestsChars) {
      return answerCheckViolation('tests', maxTestsChars, Number.isFinite(size) ? size : -1, 'serializes to');
    }
  }
  if (typeof spec.expected === 'string' && spec.expected.length > limits.maxAnswerCheckItemChars) {
    return answerCheckViolation(
      'expected',
      limits.maxAnswerCheckItemChars,
      spec.expected.length,
      'has length'
    );
  }
  return null;
}
