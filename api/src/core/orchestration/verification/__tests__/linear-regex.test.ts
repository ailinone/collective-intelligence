// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-09 / OP038-F01 — the regex of an `answer_check` is matched in linear time.
 *
 * The pattern comes from the caller of the API. Matched by the JS engine, a
 * crafted pattern takes exponential time on a crafted answer and the thread is
 * stuck for the whole `vm` timeout, per voter and per candidate (7 calls = 5.2 s
 * of event loop for every tenant of the pod). `compileLinearRegex` simulates the
 * NFA with a set of live states, so no input makes it backtrack.
 */
import { describe, it, expect } from 'vitest';
import {
  compileLinearRegex,
  MAX_PATTERN_CHARS,
  MAX_PROGRAM_STATES,
} from '../linear-regex';
import { resolveAnswerChecker } from '../answer-check-resolver';

const match = (pattern: string, input: string, flags?: string): boolean => {
  const compiled = compileLinearRegex(pattern, flags);
  if (!compiled) throw new Error(`not compiled: ${pattern}`);
  return compiled.test(input);
};

describe('ReDoS: catastrophic patterns finish in milliseconds', () => {
  // Each of these makes the native engine take seconds to minutes on the hostile input.
  const HOSTILE: Array<[string, string]> = [
    ['(a+)+$', 'a'.repeat(5000) + '!'],
    ['^(a+)+$', 'a'.repeat(5000) + '!'],
    ['(a|a)*$', 'a'.repeat(5000) + '!'],
    ['(a*)*b', 'a'.repeat(5000)],
    ['(.*a){20}$', 'a'.repeat(3000) + '!'],
    ['^(([a-z])+.)+[A-Z]([a-z])+$', 'a'.repeat(5000) + '!'],
    ['(\\d+\\s?)+x', '1 '.repeat(2000)],
    ['(x+x+)+y', 'x'.repeat(5000)],
    ['(a?){200}a{200}', 'a'.repeat(200)],
  ];

  it.each(HOSTILE)('%s', (pattern, input) => {
    const compiled = compileLinearRegex(pattern);
    expect(compiled).not.toBeNull();
    const startedAt = performance.now();
    const result = compiled!.test(input);
    const elapsed = performance.now() - startedAt;
    expect(typeof result).toBe('boolean');
    expect(elapsed).toBeLessThan(750);
  });

  it('answers the same as the native engine where the native engine can answer', () => {
    // Small enough for the native engine to finish.
    for (const [pattern, input] of [
      ['(a+)+$', 'aaaaaaaaaaaa!'],
      ['(a+)+$', 'aaaaaaaaaaaa'],
      ['(a|a)*b', 'aaaaaaaaaa'],
      ['(a|a)*b', 'aaaaaaaaaab'],
      ['^(a+)+$', 'aaaa'],
    ] as const) {
      expect(match(pattern, input)).toBe(new RegExp(pattern).test(input));
    }
  });
});

describe('parity with the native engine on the supported subset', () => {
  // Deterministic generator of small patterns over a tiny alphabet.
  function makeRandom(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state / 4294967296;
    };
  }

  function randomPattern(rnd: () => number, depth = 0): string {
    const atoms = ['a', 'b', 'c', '.', '[ab]', '[^a]', '\\d', '\\w', '\\s', '[a-c]', '1', ' '];
    const quant = ['', '', '', '*', '+', '?', '{2}', '{1,2}', '{0,2}', '{2,}'];
    const parts: string[] = [];
    const count = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < count; i += 1) {
      let atom: string;
      if (depth < 2 && rnd() < 0.3) {
        const alt = `${randomPattern(rnd, depth + 1)}|${randomPattern(rnd, depth + 1)}`;
        atom = rnd() < 0.5 ? `(${alt})` : `(?:${alt})`;
      } else {
        atom = atoms[Math.floor(rnd() * atoms.length)];
      }
      parts.push(atom + quant[Math.floor(rnd() * quant.length)]);
    }
    let pattern = parts.join('');
    if (depth === 0) {
      if (rnd() < 0.25) pattern = `^${pattern}`;
      if (rnd() < 0.25) pattern = `${pattern}$`;
      if (rnd() < 0.1) pattern = `\\b${pattern}`;
    }
    return pattern;
  }

  function randomInput(rnd: () => number): string {
    const alphabet = ['a', 'b', 'c', 'A', '1', ' ', '\n', '-'];
    const length = Math.floor(rnd() * 9);
    let out = '';
    for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(rnd() * alphabet.length)];
    return out;
  }

  it.each(['', 'i', 'm', 's', 'im', 'u'])('2000 random patterns x inputs agree with RegExp (flags %j)', { timeout: 120_000 }, (flags) => {
    const rnd = makeRandom(flags.length * 7919 + 13);
    let compared = 0;
    for (let i = 0; i < 2000; i += 1) {
      const pattern = randomPattern(rnd);
      let native: RegExp;
      try {
        native = new RegExp(pattern, flags);
      } catch {
        continue;
      }
      const compiled = compileLinearRegex(pattern, flags);
      if (!compiled) continue;
      for (let j = 0; j < 6; j += 1) {
        const input = randomInput(rnd);
        expect(compiled.test(input), `/${pattern}/${flags} on ${JSON.stringify(input)}`).toBe(
          native.test(input)
        );
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(5000);
  });

  it('matches the patterns the experiment suite actually uses', () => {
    expect(match('O\\(\\s*log\\s*n\\s*\\)', 'FINAL: O( log  n )', 'i')).toBe(true);
    expect(match('O\\(\\s*n\\s*(?:\\^2|²|\\*\\*2)\\s*\\)', 'O(n^2)', 'i')).toBe(true);
    expect(match('O\\(\\s*n\\s*(?:\\^2|²|\\*\\*2)\\s*\\)', 'O(n log n)', 'i')).toBe(false);
    expect(match('\\b424\\b', 'the answer is 424.')).toBe(true);
    expect(match('\\b424\\b', 'the answer is 4245')).toBe(false);
    expect(match('53\\s*,\\s*59\\s*,\\s*61', '53 , 59,61')).toBe(true);
    expect(match('O\\(\\s*log[₂2_\\s]*\\(?\\s*n\\s*\\)?\\s*\\)', 'O(log₂ n)', 'i')).toBe(true);
    expect(match('^\\d{3}-\\d{4}$', '123-4567')).toBe(true);
    expect(match('^\\d{3}-\\d{4}$', '12-4567')).toBe(false);
  });

  it('honors unicode: code points, \\p{...} and case folding', () => {
    expect(match('^.$', '😀', 'u')).toBe(true);
    expect(match('^.$', '😀')).toBe(false); // two code units without `u`
    expect(match('^\\p{L}+$', 'ação', 'u')).toBe(true);
    expect(match('^\\p{L}+$', 'a1', 'u')).toBe(false);
    expect(match('straße', 'STRASSE', 'i')).toBe(new RegExp('straße', 'i').test('STRASSE'));
    expect(match('É', 'é', 'i')).toBe(true);
  });

  it('anchors and multiline', () => {
    expect(match('^b', 'a\nb', 'm')).toBe(true);
    expect(match('^b', 'a\nb')).toBe(false);
    expect(match('a$', 'a\nb', 'm')).toBe(true);
    expect(match('a$', 'a\nb')).toBe(false);
    expect(match('a.b', 'a\nb')).toBe(false);
    expect(match('a.b', 'a\nb', 's')).toBe(true);
    expect(match('^abc', 'xabc', 'y')).toBe(false);
    expect(match('abc', 'abcx', 'y')).toBe(true);
  });
});

describe('what a linear matcher cannot honor is refused, never mis-matched', () => {
  it.each([
    ['backreference', '(a)\\1'],
    ['named backreference', '(?<x>a)\\k<x>'],
    ['lookahead', 'a(?=b)'],
    ['negative lookahead', 'a(?!b)'],
    ['lookbehind', '(?<=a)b'],
    ['negative lookbehind', '(?<!a)b'],
  ])('%s', (_label, pattern) => {
    expect(compileLinearRegex(pattern)).toBeNull();
  });

  it('refuses the v flag, duplicated flags and unknown flags', () => {
    expect(compileLinearRegex('a', 'v')).toBeNull();
    expect(compileLinearRegex('a', 'ii')).toBeNull();
    expect(compileLinearRegex('a', 'z')).toBeNull();
  });

  it('refuses a pattern that is not valid regex syntax', () => {
    for (const pattern of ['(', 'a**', '[a', '\\', '(?<n', 'a{2,1}']) {
      expect(compileLinearRegex(pattern)).toBeNull();
    }
  });

  it('bounds the pattern and the compiled program', () => {
    expect(compileLinearRegex('a'.repeat(MAX_PATTERN_CHARS + 1))).toBeNull();
    expect(compileLinearRegex('(a{1000}){1000}')).toBeNull();
    expect(compileLinearRegex(`a{${MAX_PROGRAM_STATES + 1}}`)).toBeNull();
    expect(compileLinearRegex('(?:(?:a{100}){100}){100}')).toBeNull();
  });
});

describe('answer_check regex through the resolver (the real call path)', () => {
  it('a catastrophic pattern costs microseconds and never stalls the event loop', async () => {
    const checker = resolveAnswerChecker({ kind: 'regex', pattern: '(a+)+$' })!;
    expect(checker).toBeTypeOf('function');
    const hostile = 'a'.repeat(40) + '!';

    let last = performance.now();
    let worstLag = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      worstLag = Math.max(worstLag, now - last - 5);
      last = now;
    }, 5);

    const startedAt = performance.now();
    // Twenty requests' worth of checks (3 per voter / candidate / synthesis, as the strategies do).
    let results = 0;
    for (let request = 0; request < 20; request += 1) {
      for (let call = 0; call < 7; call += 1) {
        if (checker(hostile) === false) results += 1;
        await Promise.resolve();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    const total = performance.now() - startedAt;
    clearInterval(tick);

    expect(results).toBe(140); // `(a+)+$` does not match `aaa...!`, and says so
    expect(total).toBeLessThan(2000); // the old engine spent ~750 ms PER call here
    expect(worstLag).toBeLessThan(50);
  });

  it('keeps the checker semantics: trimmed answer, flags, unverifiable on invalid or unsupported specs', () => {
    const phone = resolveAnswerChecker({ kind: 'regex', pattern: '^\\d{3}-\\d{4}$' })!;
    expect(phone('  123-4567 ')).toBe(true);
    expect(phone('12-4567')).toBe(false);
    expect(resolveAnswerChecker({ kind: 'regex', pattern: 'ok', flags: 'i' })!('OK')).toBe(true);
    expect(resolveAnswerChecker({ kind: 'regex', pattern: '(' })).toBeNull();
    expect(resolveAnswerChecker({ kind: 'regex', pattern: '(a)\\1' })).toBeNull();
    expect(resolveAnswerChecker({ kind: 'regex', pattern: 'a'.repeat(5000) })).toBeNull();
  });

  it('a stateful `g` flag no longer flips the answer between calls', () => {
    const checker = resolveAnswerChecker({ kind: 'regex', pattern: 'abc', flags: 'g' })!;
    expect([checker('abc'), checker('abc'), checker('abc')]).toEqual([true, true, true]);
  });
});
