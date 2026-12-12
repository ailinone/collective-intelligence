// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-09 / S1-05 — server ceilings on what one request may ask for.
 *
 * Before: `max_tokens` had no `maximum`, `messages` and `tools` no `maxItems`,
 * and `n`, `thinking_budget`, the constraint lists and the `answer_check` spec
 * were not looked at, so the cost and the CPU of a request were whatever the
 * caller wrote. A request above a ceiling is a 400 before any hold or provider
 * call.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkRequestLimits,
  clampToolLoopIterations,
  maxTokensForTier,
  requestLimitBody,
  resolveRequestLimits,
} from '../request-limits';

const env = (extra: Record<string, string | undefined> = {}) => extra;

describe('resolveRequestLimits', () => {
  it('has the documented defaults', () => {
    expect(resolveRequestLimits(env())).toEqual({
      maxMessages: 2048,
      maxTools: 128,
      maxTokensCeiling: 131_072,
      maxTokensFree: 16_384,
      maxTokensStandard: 65_536,
      maxThinkingBudget: 131_072,
      maxN: 10,
      maxConstraintItems: 64,
      maxToolLoopIterations: 10,
      maxAnswerCheckPatternChars: 512,
      maxAnswerCheckItems: 256,
      maxAnswerCheckItemChars: 4000,
    });
  });

  it('a value that is not a positive integer falls back to the default: a typo never lifts a limit', () => {
    const limits = resolveRequestLimits(
      env({
        REQUEST_MAX_MESSAGES: 'unlimited',
        REQUEST_MAX_TOOLS: '0',
        REQUEST_MAX_TOKENS_CEILING: '-1',
        REQUEST_MAX_N: '1e9',
        REQUEST_MAX_CONSTRAINT_ITEMS: '',
      })
    );
    expect(limits.maxMessages).toBe(2048);
    expect(limits.maxTools).toBe(128);
    expect(limits.maxTokensCeiling).toBe(131_072);
    expect(limits.maxN).toBe(10);
    expect(limits.maxConstraintItems).toBe(64);
  });

  it('plan ceilings never exceed the absolute ceiling', () => {
    const limits = resolveRequestLimits(
      env({ REQUEST_MAX_TOKENS_CEILING: '8000', REQUEST_MAX_TOKENS_STANDARD: '99999' })
    );
    expect(limits.maxTokensStandard).toBe(8000);
    expect(maxTokensForTier('enterprise', limits)).toBe(8000);
  });
});

describe('max_tokens by plan', () => {
  const limits = resolveRequestLimits(env());
  it.each([
    ['free', 16_384],
    ['sandbox', 16_384],
    ['FREE', 16_384],
    ['pro', 65_536],
    ['team', 65_536],
    [undefined, 65_536],
    ['enterprise', 131_072],
  ])('tier %j → %d', (tier, expected) => {
    expect(maxTokensForTier(tier, limits)).toBe(expected);
  });

  it('a free-plan request above its ceiling is refused, the same request on enterprise is not', () => {
    const body = { max_tokens: 100_000, messages: [{ role: 'user', content: 'x' }] };
    expect(checkRequestLimits(body, { tier: 'free' })).toMatchObject({
      code: 'max_tokens_exceeds_limit',
      param: 'max_tokens',
      limit: 16_384,
    });
    expect(checkRequestLimits(body, { tier: 'pro' })).toMatchObject({ limit: 65_536 });
    expect(checkRequestLimits(body, { tier: 'enterprise' })).toBeNull();
  });

  it('covers max_completion_tokens and max_output_tokens (Responses API)', () => {
    expect(checkRequestLimits({ max_completion_tokens: 999_999 }, { tier: 'enterprise' })?.param).toBe(
      'max_completion_tokens'
    );
    expect(checkRequestLimits({ max_output_tokens: 999_999 }, { tier: 'enterprise' })?.param).toBe(
      'max_output_tokens'
    );
  });
});

describe('size ceilings', () => {
  it('messages and input entries', () => {
    const many = Array.from({ length: 2049 }, () => ({ role: 'user', content: 'x' }));
    expect(checkRequestLimits({ messages: many })).toMatchObject({
      code: 'messages_exceed_limit',
      param: 'messages',
      limit: 2048,
      received: 2049,
    });
    expect(checkRequestLimits({ input: many })?.param).toBe('input');
    expect(checkRequestLimits({ messages: many.slice(0, 2048) })).toBeNull();
  });

  it('tools', () => {
    const tools = Array.from({ length: 129 }, (_, i) => ({ type: 'function', function: { name: `f${i}` } }));
    expect(checkRequestLimits({ tools })).toMatchObject({ code: 'tools_exceed_limit', limit: 128 });
    expect(checkRequestLimits({ tools: tools.slice(0, 128) })).toBeNull();
  });

  it('n and thinking_budget', () => {
    expect(checkRequestLimits({ n: 11 })).toMatchObject({ code: 'n_exceeds_limit', limit: 10 });
    expect(checkRequestLimits({ n: 10 })).toBeNull();
    expect(checkRequestLimits({ thinking_budget: 10_000_000 })).toMatchObject({
      code: 'thinking_budget_exceeds_limit',
    });
  });

  it('constraint lists', () => {
    const list = Array.from({ length: 65 }, (_, i) => `p${i}`);
    for (const key of ['excludedProviders', 'preferredProviders', 'requiredCapabilities', 'requiredTools']) {
      expect(checkRequestLimits({ ailin_constraints: { [key]: list } })).toMatchObject({
        code: 'constraints_exceed_limit',
        param: `ailin_constraints.${key}`,
      });
    }
    expect(checkRequestLimits({ ailin_constraints: { excludedProviders: list.slice(0, 64) } })).toBeNull();
  });

  it('answer_check execution_tests: at most 64 cases and 64 KB of vectors', () => {
    const at = (spec: Record<string, unknown>) => checkRequestLimits({ ailin_constraints: { answer_check: spec } });
    const base = { kind: 'execution_tests', language: 'python', function_name: 'f' };
    expect(at({ ...base, tests: Array.from({ length: 64 }, () => ({ args: [1], expected: 1 })) })).toBeNull();
    expect(at({ ...base, tests: Array.from({ length: 65 }, () => ({ args: [1], expected: 1 })) })).toMatchObject({
      code: 'answer_check_exceeds_limit',
      param: 'ailin_constraints.answer_check.tests',
    });
    expect(at({ ...base, tests: [{ args: ['x'.repeat(70_000)], expected: 1 }] })?.param).toBe(
      'ailin_constraints.answer_check.tests'
    );
  });

  it('answer_check spec: pattern, needles, accepted and expected', () => {
    const at = (spec: Record<string, unknown>) => checkRequestLimits({ ailin_constraints: { answer_check: spec } });
    expect(at({ kind: 'regex', pattern: 'a'.repeat(513) })).toMatchObject({
      code: 'answer_check_exceeds_limit',
      param: 'ailin_constraints.answer_check.pattern',
    });
    expect(at({ kind: 'regex', pattern: 'a'.repeat(512) })).toBeNull();
    expect(at({ kind: 'contains_all', needles: Array.from({ length: 257 }, () => 'x') })?.param).toBe(
      'ailin_constraints.answer_check.needles'
    );
    expect(at({ kind: 'one_of', accepted: ['x'.repeat(4001)] })?.param).toBe(
      'ailin_constraints.answer_check.accepted'
    );
    expect(at({ kind: 'string_equals', expected: 'x'.repeat(4001) })?.param).toBe(
      'ailin_constraints.answer_check.expected'
    );
  });

  it('ignores fields of another type (the route validates those) and non-object bodies', () => {
    expect(checkRequestLimits(null)).toBeNull();
    expect(checkRequestLimits('x')).toBeNull();
    expect(checkRequestLimits({ messages: 'x', tools: 5, max_tokens: 'many', n: null })).toBeNull();
  });

  it('the environment moves the ceilings', () => {
    expect(checkRequestLimits({ n: 20 }, { env: env({ REQUEST_MAX_N: '25' }) })).toBeNull();
    expect(checkRequestLimits({ n: 3 }, { env: env({ REQUEST_MAX_N: '2' }) })?.code).toBe('n_exceeds_limit');
  });

  it('the 400 body is an OpenAI-style invalid_request_error with the code and parameter', () => {
    const violation = checkRequestLimits({ n: 50 })!;
    expect(requestLimitBody(violation)).toEqual({
      error: {
        message: expect.stringContaining('"n" is 50'),
        type: 'invalid_request_error',
        code: 'n_exceeds_limit',
        param: 'n',
      },
    });
  });
});

describe('tool-call loop ceiling', () => {
  it('clamps whatever the caller asks for', () => {
    expect(clampToolLoopIterations(5, env())).toBe(5);
    expect(clampToolLoopIterations(1_000_000, env())).toBe(10);
    expect(clampToolLoopIterations(Number.POSITIVE_INFINITY, env())).toBe(1);
    expect(clampToolLoopIterations(0, env())).toBe(1);
    expect(clampToolLoopIterations(50, env({ TOOL_LOOP_MAX_ITERATIONS: '20' }))).toBe(20);
  });
});

describe('the routes apply the ceilings', () => {
  const SRC = join(__dirname, '..', '..');
  const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

  it('chat, responses and extended-thinking check the request before any gate', () => {
    for (const rel of [
      'routes/chat/chat-routes.ts',
      'routes/responses/responses-routes.ts',
      'routes/extended-thinking/extended-thinking-routes.ts',
    ]) {
      const text = read(rel);
      expect(text, rel).toContain('checkRequestLimits(');
      expect(text, rel).toContain('requestLimitBody(');
    }
  });

  it('the chat schema carries the same ceilings for the contract', () => {
    const chat = read('routes/chat/chat-routes.ts');
    expect(chat).toContain('maxItems: resolveRequestLimits().maxMessages');
    expect(chat).toContain('maximum: resolveRequestLimits().maxTokensCeiling');
    expect(chat).toContain('maxItems: resolveRequestLimits().maxTools');
  });

  it('the tool loop is clamped in the base strategy', () => {
    expect(read('core/orchestration/base-strategy.ts')).toContain('clampToolLoopIterations(maxToolIterations)');
  });

  it('the answer_check resolver no longer evaluates a caller regex with the JS engine', () => {
    const resolver = read('core/orchestration/verification/answer-check-resolver.ts');
    expect(resolver).not.toContain("from 'node:vm'");
    expect(resolver).not.toMatch(/new RegExp\(/);
    expect(resolver).toContain('compileLinearRegex(');
  });
});
