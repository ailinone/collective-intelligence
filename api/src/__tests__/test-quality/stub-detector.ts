// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * AST detector for tests that cannot fail (R1-16).
 *
 * A test that asserts nothing, asserts a tautology, is empty, is skipped or is focused with
 * `.only` counts as a green test and proves nothing. This module reads test files with the
 * TypeScript compiler (no regex over source text) and reports, per file, how many tests break
 * each rule. The gate (test-stub-gate.test.ts) compares the counts with a committed baseline and
 * fails on anything new, on a file it cannot parse, and on a baseline it cannot read.
 *
 * Rules
 *   no-assertion  the test body never calls expect, assert or fail (nor a helper whose name
 *                 starts with expect, assert, verify, check, ensure or should) and has no
 *                 `throw`.
 *   tautology     an assertion that compares a literal with itself: expect(true).toBe(true),
 *                 expect(1).toEqual(1), expect(x).toBe(x), expect(true).toBeTruthy().
 *   empty         the test body has no statement.
 *   skipped       it.skip / test.skip / it.todo / describe.skip / xit / xdescribe.
 *   only          it.only / test.only / describe.only: a focus left behind silently drops the rest
 *                 of the file from the run.
 *   self-scored   (tests/evals only) a function of the eval file that can only return constants
 *                 (its `return`s are string or number literals), or a `mock*` binding
 *                 imported from a local module: the eval would score output it generated itself.
 *
 * `it.skipIf(cond)` is a conditional environment gate, not a skip, and is not reported.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

export const RULES = ['no-assertion', 'tautology', 'empty', 'skipped', 'only', 'self-scored'] as const;
export type StubRule = (typeof RULES)[number];

export type RuleCounts = Partial<Record<StubRule, number>>;

export interface FileReport {
  file: string;
  counts: RuleCounts;
  tests: number;
  /** One entry per violation, for the human report. */
  findings: Array<{ rule: StubRule; line: number; name: string }>;
}

const TEST_FUNCTIONS = new Set(['it', 'test']);
const SUITE_FUNCTIONS = new Set(['describe', 'suite']);
const ASSERTION_ROOTS = new Set(['expect', 'assert', 'fail', 'expectTypeOf', 'assertType']);
const ASSERTION_HELPER = /^(?:assert|expect|verify|check|ensure|should)[A-Z_0-9]?/;

/** Leftmost identifier and every property name of a callee chain: `it.skip.each` -> ['it', 'skip', 'each']. */
function calleeChain(node: ts.Expression): string[] {
  const names: string[] = [];
  let current: ts.Node = node;
  for (;;) {
    if (ts.isCallExpression(current)) {
      current = current.expression;
    } else if (ts.isPropertyAccessExpression(current)) {
      names.unshift(current.name.text);
      current = current.expression;
    } else if (ts.isElementAccessExpression(current)) {
      current = current.expression;
    } else if (ts.isNonNullExpression(current) || ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current)) {
      current = current.expression;
    } else if (ts.isIdentifier(current)) {
      names.unshift(current.text);
      return names;
    } else {
      return names;
    }
  }
}

function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function literalText(node: ts.Expression): string | null {
  if (
    ts.isNumericLiteral(node) ||
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node)
  ) {
    return `${node.kind}:${node.text}`;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
    return `kw:${node.getText()}`;
  }
  return null;
}

const EQUALITY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual']);

/** True for `expect(<literal>).toBe(<same literal>)`, `expect(x).toBe(x)` and `expect(true).toBeTruthy()`. */
function isTautology(call: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(call.expression)) return false;
  const matcher = call.expression.name.text;
  let target = call.expression.expression;
  // expect(a).not.toBe(b) is not a tautology
  if (ts.isPropertyAccessExpression(target) && target.name.text === 'not') return false;
  if (!ts.isCallExpression(target)) return false;
  const root = calleeChain(target.expression);
  if (root[0] !== 'expect' || target.arguments.length !== 1) return false;
  const subject = target.arguments[0];
  if (EQUALITY_MATCHERS.has(matcher) && call.arguments.length === 1) {
    const expected = call.arguments[0];
    const a = literalText(subject);
    const b = literalText(expected);
    if (a !== null && a === b) return true;
    if (ts.isIdentifier(subject) && ts.isIdentifier(expected) && subject.text === expected.text) return true;
    return false;
  }
  if (matcher === 'toBeTruthy' && subject.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (matcher === 'toBeFalsy' && subject.kind === ts.SyntaxKind.FalseKeyword) return true;
  return false;
}

interface BodyFacts {
  hasAssertion: boolean;
  hasTautology: boolean;
}

function inspectBody(body: ts.Node, helpers: ReadonlySet<string>): BodyFacts {
  const facts: BodyFacts = { hasAssertion: false, hasTautology: false };
  const visit = (node: ts.Node): void => {
    if (ts.isThrowStatement(node)) facts.hasAssertion = true;
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      const last = chain[chain.length - 1] ?? '';
      if (
        chain.some((name) => ASSERTION_ROOTS.has(name)) ||
        ASSERTION_HELPER.test(last) ||
        (chain.length === 1 && helpers.has(last))
      ) {
        facts.hasAssertion = true;
      }
      if (isTautology(node)) facts.hasTautology = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return facts;
}

/**
 * Functions declared in the file whose body asserts, directly or through another such function:
 * `function rejected(...) { expect(...) }` called from `it(..., () => rejected(...))` is an assertion.
 */
function localAssertionHelpers(sf: ts.SourceFile): Set<string> {
  const declared = new Map<string, ts.Node>();
  const collect = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) declared.set(node.name.text, node.body);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isFunctionLike(node.initializer)
    ) {
      declared.set(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const helpers = new Set<string>();
  // Fixed point: a helper that calls an asserting helper asserts too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [name, body] of declared) {
      if (helpers.has(name)) continue;
      if (inspectBody(body, helpers).hasAssertion) {
        helpers.add(name);
        changed = true;
      }
    }
  }
  return helpers;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function nameOf(call: ts.CallExpression): string {
  const first = call.arguments[0];
  if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) return first.text.slice(0, 80);
  return first ? first.getText().slice(0, 80) : '';
}

export class StubParseError extends Error {}

/** Eval files: their tests must score output of the code under test, never output they made. */
const EVAL_DIR = /^tests\/evals\//;

function isConstantReturn(expr: ts.Expression): boolean {
  let e: ts.Expression = expr;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
  if (ts.isConditionalExpression(e)) return isConstantReturn(e.whenTrue) && isConstantReturn(e.whenFalse);
  return (
    ts.isStringLiteral(e) ||
    ts.isNoSubstitutionTemplateLiteral(e) ||
    ts.isNumericLiteral(e)
  );
}

/** Returns of `body` that belong to it (not to nested functions). */
function ownReturns(body: ts.Node): ts.ReturnStatement[] {
  const out: ts.ReturnStatement[] = [];
  const visit = (node: ts.Node): void => {
    if (node !== body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isReturnStatement(node)) out.push(node);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return out;
}

/** True for a function whose every return yields a literal: a canned-answer generator. */
function isCannedGenerator(fn: ts.SignatureDeclaration & { body?: ts.Node }): boolean {
  const body = fn.body;
  if (!body) return false;
  if (!ts.isBlock(body)) return isConstantReturn(body as ts.Expression);
  const returns = ownReturns(body);
  const literal = returns.filter((r) => r.expression !== undefined && isConstantReturn(r.expression)).length;
  // Every return is a literal, or canned answers dominate a live branch (`if (live) fetch...; return 'x'`).
  return returns.length > 0 && (literal === returns.length || (literal >= 2 && literal > returns.length - literal));
}

function selfScoredFindings(sf: ts.SourceFile, add: (node: ts.Node, name: string) => void): void {
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const local = node.moduleSpecifier.text.startsWith('.');
      const named = node.importClause?.namedBindings;
      if (local && named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          if (/^mock[A-Z]/.test(el.name.text)) add(el, `imports ${el.name.text}`);
        }
      }
    }
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) &&
      isCannedGenerator(node)
    ) {
      const parent = node.parent;
      const name =
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name
          ? node.name.getText(sf)
          : parent && ts.isVariableDeclaration(parent)
            ? parent.name.getText(sf)
            : 'anonymous function';
      add(node, `returns only literals: ${name}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

/** Analyses one file's source. Throws StubParseError when the file does not parse. */
export function analyzeSource(file: string, source: string): FileReport {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const where = first.start !== undefined ? sf.getLineAndCharacterOfPosition(first.start).line + 1 : 0;
    throw new StubParseError(`${file}:${where}: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`);
  }

  const helpers = localAssertionHelpers(sf);
  const report: FileReport = { file, counts: {}, tests: 0, findings: [] };
  const add = (rule: StubRule, node: ts.Node, name: string): void => {
    report.counts[rule] = (report.counts[rule] ?? 0) + 1;
    report.findings.push({ rule, line: lineOf(sf, node), name });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const chain = calleeChain(node.expression);
      const root = chain[0];
      const modifiers = chain.slice(1);
      const isTest = root !== undefined && TEST_FUNCTIONS.has(root);
      const isSuite = root !== undefined && SUITE_FUNCTIONS.has(root);
      const legacySkip = root === 'xit' || root === 'xtest' || root === 'xdescribe';
      // `it.each(table)(name, fn)` is a call whose callee is itself a call: only the outer call
      // carries the test function. `it.each(table)` alone has no function argument.
      const fnArg = [...node.arguments].reverse().find((arg) => isFunctionLike(arg));

      if (legacySkip) add('skipped', node, nameOf(node));
      if (isTest || isSuite) {
        if (modifiers.includes('skip') || modifiers.includes('todo')) add('skipped', node, nameOf(node));
        if (modifiers.includes('only')) add('only', node, nameOf(node));
      }
      if (isTest && fnArg && !modifiers.includes('todo') && !modifiers.includes('skip')) {
        report.tests += 1;
        const body = (fnArg as ts.ArrowFunction | ts.FunctionExpression).body;
        const isEmpty = ts.isBlock(body) && body.statements.length === 0;
        if (isEmpty) {
          add('empty', node, nameOf(node));
        } else {
          const facts = inspectBody(body, helpers);
          if (!facts.hasAssertion) add('no-assertion', node, nameOf(node));
          if (facts.hasTautology) add('tautology', node, nameOf(node));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (EVAL_DIR.test(file)) selfScoredFindings(sf, (node, name) => add('self-scored', node, name));
  return report;
}

const TEST_FILE = /\.(?:test|spec|eval)\.ts$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'generated', '.git', 'coverage']);

/** Every test file under `roots` (relative to `base`), in a stable order. */
export function listTestFiles(base: string, roots: readonly string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (TEST_FILE.test(entry.name)) {
        out.push(path.relative(base, path.join(dir, entry.name)).split(path.sep).join('/'));
      }
    }
  };
  for (const root of roots) walk(path.join(base, root));
  return out.sort();
}

export interface Baseline {
  version: 1;
  files: Record<string, RuleCounts>;
}

export interface GateResult {
  filesScanned: number;
  testsScanned: number;
  parseErrors: string[];
  /** Counts above the baseline: new offenders and files that got worse. */
  regressions: Array<{ file: string; rule: StubRule; baseline: number; actual: number; examples: string[] }>;
  /** Baseline entries above the actual count: the baseline can be lowered. */
  stale: Array<{ file: string; rule: StubRule; baseline: number; actual: number }>;
  totals: Record<StubRule, number>;
}

export function scanTests(base: string, roots: readonly string[]): { reports: FileReport[]; parseErrors: string[] } {
  const reports: FileReport[] = [];
  const parseErrors: string[] = [];
  for (const file of listTestFiles(base, roots)) {
    try {
      reports.push(analyzeSource(file, fs.readFileSync(path.join(base, file), 'utf8')));
    } catch (error) {
      parseErrors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { reports, parseErrors };
}

export function compareWithBaseline(
  reports: readonly FileReport[],
  parseErrors: readonly string[],
  baseline: Baseline
): GateResult {
  const totals = Object.fromEntries(RULES.map((rule) => [rule, 0])) as Record<StubRule, number>;
  const regressions: GateResult['regressions'] = [];
  const stale: GateResult['stale'] = [];
  const seen = new Set<string>();
  let tests = 0;
  for (const report of reports) {
    seen.add(report.file);
    tests += report.tests;
    const allowed = baseline.files[report.file] ?? {};
    for (const rule of RULES) {
      const actual = report.counts[rule] ?? 0;
      totals[rule] += actual;
      const accepted = allowed[rule] ?? 0;
      if (actual > accepted) {
        regressions.push({
          file: report.file,
          rule,
          baseline: accepted,
          actual,
          examples: report.findings.filter((f) => f.rule === rule).map((f) => `line ${f.line}: ${f.name}`).slice(0, 5),
        });
      } else if (actual < accepted) {
        stale.push({ file: report.file, rule, baseline: accepted, actual });
      }
    }
  }
  for (const [file, counts] of Object.entries(baseline.files)) {
    if (seen.has(file)) continue;
    for (const rule of RULES) {
      if ((counts[rule] ?? 0) > 0) stale.push({ file, rule, baseline: counts[rule] ?? 0, actual: 0 });
    }
  }
  return {
    filesScanned: reports.length,
    testsScanned: tests,
    parseErrors: [...parseErrors],
    regressions,
    stale,
    totals,
  };
}

export function buildBaseline(reports: readonly FileReport[]): Baseline {
  const files: Record<string, RuleCounts> = {};
  for (const report of reports) {
    const counts: RuleCounts = {};
    for (const rule of RULES) if ((report.counts[rule] ?? 0) > 0) counts[rule] = report.counts[rule];
    if (Object.keys(counts).length > 0) files[report.file] = counts;
  }
  return { version: 1, files };
}
