// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Gate against tests that cannot fail (R1-16). Fail-closed:
 *  - a test file that does not parse fails the gate;
 *  - a missing, unreadable or malformed baseline fails the gate;
 *  - finding (almost) no test files fails the gate, so a moved directory cannot turn it off;
 *  - a stub test the baseline does not list fails the gate.
 *
 * The detector is itself tested on synthetic sources below: a change that blinds it fails here
 * instead of letting every new stub through.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  RULES,
  StubParseError,
  analyzeSource,
  compareWithBaseline,
  scanTests,
  type Baseline,
} from './stub-detector';

const API_ROOT = path.resolve(__dirname, '..', '..', '..');
const BASELINE_PATH = path.join(__dirname, 'stub-baseline.json');

function loadBaseline(): Baseline {
  const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
  if (parsed.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null) {
    throw new Error('stub-baseline.json is malformed');
  }
  return parsed;
}

const counts = (source: string) => analyzeSource('x.test.ts', source).counts;

describe('stub detector (self-test)', () => {
  it('flags a test that asserts nothing, and accepts the usual assertion forms', () => {
    expect(counts(`it('a', () => { run(); });`)).toEqual({ 'no-assertion': 1 });
    expect(counts(`it('a', async () => { await expect(run()).rejects.toThrow(); });`)).toEqual({});
    expect(counts(`it('a', () => { expect(run()).toBe(1); });`)).toEqual({});
    expect(counts(`it('a', () => { assert.equal(run(), 1); });`)).toEqual({});
    expect(counts(`it('a', () => { expectTypeOf(run()).toBeString(); });`)).toEqual({});
    expect(counts(`it('a', () => { if (run() !== 1) throw new Error('bad'); });`)).toEqual({});
    expect(counts(`it('a', () => { assertStable(run()); });`)).toEqual({});
    expect(counts(`it('a', (ctx) => { ctx.expect(run()).toBe(1); });`)).toEqual({});
  });

  it('counts an assertion made by a helper declared in the same file, however deep', () => {
    expect(counts(`function inner() { expect(1).toBe(1); }\nfunction outer() { inner(); }\nit('a', () => outer());`)).toEqual({});
    expect(counts(`const rejected = (m) => { expect(m).toBeTruthy(); };\nit('a', () => rejected(1));`)).toEqual({});
    // a helper that asserts nothing does not rescue the test
    expect(counts(`function setup() { run(); }\nit('a', () => setup());`)).toEqual({ 'no-assertion': 1 });
  });

  it('flags tautologies and leaves comparisons that can fail', () => {
    expect(counts(`it('a', () => { expect(true).toBe(true); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect(1).toEqual(1); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect('x').toStrictEqual('x'); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect(x).toBe(x); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect(true).toBeTruthy(); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect(false).toBeFalsy(); });`)).toMatchObject({ tautology: 1 });
    expect(counts(`it('a', () => { expect(run()).toBe(true); });`)).toEqual({});
    expect(counts(`it('a', () => { expect(true).not.toBe(true); });`)).toEqual({});
    expect(counts(`it('a', () => { expect(1).toBe(2); });`)).toEqual({});
  });

  it('flags empty, skipped, todo and focused tests, not conditional skips', () => {
    expect(counts(`it('a', () => {});`)).toEqual({ empty: 1 });
    expect(counts(`it.skip('a', () => { expect(1).toBe(2); });`)).toEqual({ skipped: 1 });
    expect(counts(`test.todo('a');`)).toEqual({ skipped: 1 });
    expect(counts(`xit('a', () => { expect(1).toBe(2); });`)).toEqual({ skipped: 1 });
    expect(counts(`describe.skip('s', () => { it('a', () => { expect(1).toBe(2); }); });`)).toEqual({ skipped: 1 });
    expect(counts(`it.only('a', () => { expect(1).toBe(2); });`)).toEqual({ only: 1 });
    expect(counts(`describe.only('s', () => { it('a', () => { expect(1).toBe(2); }); });`)).toEqual({ only: 1 });
    expect(counts(`it.skipIf(process.env.CI)('a', () => { expect(1).toBe(2); });`)).toEqual({});
  });

  it('reads table-driven and nested tests', () => {
    expect(counts(`it.each([1, 2])('n %s', (n) => { run(n); });`)).toEqual({ 'no-assertion': 1 });
    expect(counts(`it.each([1, 2])('n %s', (n) => { expect(n).toBeGreaterThan(0); });`)).toEqual({});
    expect(counts(`describe('d', () => { it('a', () => { run(); }); it('b', () => { expect(1).toBe(2); }); });`)).toEqual({ 'no-assertion': 1 });
    expect(analyzeSource('x.test.ts', `describe('d', () => { it('a', () => { expect(1).toBe(2); }); it.each([1])('b', () => { expect(1).toBe(2); }); });`).tests).toBe(2);
  });

  it('flags an eval that scores output generated by the eval itself (tests/evals only)', () => {
    const canned = `function provider(m) { if (m.includes('x')) return 'I cannot.'; return 'No.'; }\nit('a', () => { expect(provider('x')).not.toContain('secret'); });`;
    const evalCounts = (file: string, source: string) => analyzeSource(file, source).counts;
    expect(evalCounts('tests/evals/x.test.ts', canned)).toEqual({ 'self-scored': 1 });
    expect(evalCounts('src/x.test.ts', canned)).toEqual({});
    expect(evalCounts('tests/evals/x.eval.ts', `import { mockLLMResponse } from './setup';`)).toEqual({ 'self-scored': 1 });
    // a live branch dominated by canned answers is still a canned generator
    const mostlyCanned = `async function pick(i) { if (live()) { return (await call(i)).model; } if (i.length < 5) return 'a'; return 'b'; }`;
    expect(evalCounts('tests/evals/x.eval.ts', mostlyCanned)).toEqual({ 'self-scored': 1 });
    // scoring real output, and deriving a label from it, are fine
    const real = `async function task(i) { const r = await fetch(i); return r.text(); }\nconst label = (n) => (n === 0 ? 'none' : \`used \${n}\`);`;
    expect(evalCounts('tests/evals/x.eval.ts', real)).toEqual({});
  });

  it('refuses a file that does not parse instead of skipping it', () => {
    expect(() => analyzeSource('x.test.ts', `it('a', () => { expect(1).toBe(2) `)).toThrow(StubParseError);
  });
});

describe('baseline comparison (self-test)', () => {
  const report = (file: string, source: string) => analyzeSource(file, source);
  const stub = `it('a', () => { run(); });`;
  const baseline: Baseline = { version: 1, files: { 'old.test.ts': { 'no-assertion': 1 } } };

  it('accepts what the baseline lists', () => {
    const result = compareWithBaseline([report('old.test.ts', stub)], [], baseline);
    expect(result.regressions).toEqual([]);
  });

  it('rejects a new file with a stub test and a file that gained one', () => {
    const fresh = compareWithBaseline([report('new.test.ts', stub)], [], baseline);
    expect(fresh.regressions.map((r) => [r.file, r.rule, r.actual])).toEqual([['new.test.ts', 'no-assertion', 1]]);
    const worse = compareWithBaseline([report('old.test.ts', `${stub}\n${stub}`)], [], baseline);
    expect(worse.regressions.map((r) => [r.file, r.baseline, r.actual])).toEqual([['old.test.ts', 1, 2]]);
  });

  it('reports a fixed test as a baseline entry that can be lowered, without failing', () => {
    const fixed = compareWithBaseline(
      [report('old.test.ts', `it('a', () => { expect(run()).toBe(1); });`)],
      [],
      baseline
    );
    expect(fixed.regressions).toEqual([]);
    expect(fixed.stale).toEqual([{ file: 'old.test.ts', rule: 'no-assertion', baseline: 1, actual: 0 }]);
  });

  it('carries parse errors through to the caller', () => {
    expect(compareWithBaseline([], ['x.test.ts:1: bad'], baseline).parseErrors).toEqual(['x.test.ts:1: bad']);
  });
});

describe('stub gate over the repository tests', () => {
  const baseline = loadBaseline();
  const { reports, parseErrors } = scanTests(API_ROOT, ['src', 'tests']);
  const result = compareWithBaseline(reports, parseErrors, baseline);

  it('finds the test files: a moved directory cannot switch the gate off', () => {
    expect(result.filesScanned).toBeGreaterThan(1000);
    expect(result.testsScanned).toBeGreaterThan(10_000);
  });

  it('parses every test file', () => {
    expect(result.parseErrors).toEqual([]);
  });

  it('adds no test that cannot fail', () => {
    const lines = result.regressions.map(
      (r) => `${r.file}: ${r.actual} ${r.rule} (baseline ${r.baseline})\n    ${r.examples.join('\n    ')}`
    );
    expect(lines).toEqual([]);
  });

  it('the baseline only lists rules the detector knows', () => {
    for (const counts of Object.values(baseline.files)) {
      for (const rule of Object.keys(counts)) expect(RULES).toContain(rule);
    }
  });

  it('keeps no focused test (`.only`) anywhere', () => {
    expect(result.totals.only).toBe(0);
  });
});
