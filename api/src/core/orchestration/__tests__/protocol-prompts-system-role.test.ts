// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Static guard: protocol prompts must travel with role 'system'.
 *
 * Three regressions of the same family have already shipped:
 *   (a) provider adapters dropped the system prompt (Vertex, Gemini, OpenAI Responses);
 *   (b) collective strategies built sub-requests whose ONLY message was a `role: 'user'`
 *       turn carrying the judge / critic / synthesizer instructions, so the model that wrote
 *       the final answer never saw a system role (no identity, no guardrails, no language
 *       directive) and read its own instructions as user input;
 *   (c) an engine entry point handed the raw request to MediaPlannerStrategy without
 *       `withExecutionSystemPrompt`.
 *
 * This test covers (b) and (c) by reading the sources with the TypeScript parser (no network,
 * no application module is imported, no clock). It enforces three rules:
 *
 *   user-only-protocol-messages
 *     An array literal that holds `role: 'user'` messages and nothing else that could carry a
 *     system role (no `role: 'system'` literal, no spread of an existing conversation, no
 *     opaque element such as `built.messages[0]`) is a freshly built sub-request with no
 *     system role.
 *
 *   role-prompt-in-user-turn
 *     A `role: 'user'` literal whose content references the role-prompt catalog
 *     (`PROMPTS`, `PROMPT_VARIANTS`, `buildIndependentRespondentPrompt` from
 *     prompts/sota-system-prompts) is a role prompt sent as user input, even when the array
 *     also has a system message.
 *
 *   media-planner-dispatch-unprepared
 *     `strategy.execute(...)` on a MediaPlannerStrategy obtained from
 *     `getMediaPlannerStrategy()` or `new MediaPlannerStrategy(...)` must receive a request
 *     produced by `withExecutionSystemPrompt(...)`.
 *
 * Approved patterns: a leading `{ role: 'system', content: PROMPTS.<role> }` element followed by
 * a user turn that carries data only; continuation turns that spread the existing conversation
 * (`[...request.messages, ...]`); engine entry points that call `withExecutionSystemPrompt`.
 *
 * Known limits (by design, a static check cannot prove prompts are well formed): content built
 * in a variable and passed by name is not inspected, namespace imports of the catalog are not
 * tracked, and an opaque array element is trusted. See docs/PROTOCOL-PROMPTS-CHECKLIST.md.
 *
 * Existing violations live in PROTOCOL_PROMPT_ALLOWLIST. The list may only shrink: an entry whose
 * file, rule or symbol no longer produces the recorded number of violations fails the test, so
 * the PR that fixes a site must delete its entry. The `since` field is documentation only and is
 * never compared with the current date.
 */
import { beforeAll, describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

type RuleId =
  'user-only-protocol-messages' | 'role-prompt-in-user-turn' | 'media-planner-dispatch-unprepared';

interface Violation {
  rule: RuleId;
  /** POSIX path relative to `api/src`. */
  file: string;
  /** `Class.method` (or `<module>` at top level) enclosing the violating site. */
  symbol: string;
  line: number;
}

interface AllowlistEntry {
  rule: RuleId;
  file: string;
  symbol: string;
  /** Exact number of violating sites in `symbol`. Never raise it; lower it or delete the entry. */
  count: number;
  reason: string;
  /** ISO date, documentation only. Never compared with the clock. */
  since: string;
}

const ORCHESTRATION_DIR = join(__dirname, '..');
const API_SRC = join(ORCHESTRATION_DIR, '..', '..');

/** Files outside `strategies/` whose sub-request construction is also scanned for message arrays. */
const EXTRA_MESSAGE_ARRAY_FILES: readonly string[] = ['core/orchestration/base-strategy.ts'];

/** Files that dispatch to MediaPlannerStrategy. A new file doing so must be added here. */
const MEDIA_PLANNER_DISPATCH_FILES: readonly string[] = [
  'core/orchestration/orchestration-engine.ts',
  'routes/capabilities/capabilities-routes.ts',
];

/** Where a MediaPlannerStrategy dispatch can live; the completeness check reads these trees. */
const MEDIA_PLANNER_DISPATCH_SEARCH_DIRS: readonly string[] = [
  'core/orchestration',
  'routes',
  'services',
];

const ROLE_PROMPT_CATALOG_MODULE = /(^|\/)sota-system-prompts$/;
const ROLE_PROMPT_CATALOG_EXPORTS: ReadonlySet<string> = new Set([
  'PROMPTS',
  'PROMPT_VARIANTS',
  'buildIndependentRespondentPrompt',
]);
const DISPATCH_METHODS: ReadonlySet<string> = new Set(['execute', 'executeStream']);

/**
 * Existing violations, recorded so the guard can be enabled without touching strategy code. Each
 * one is its own fix. Delete the entry in the same PR that fixes the site.
 */
const PROTOCOL_PROMPT_ALLOWLIST: readonly AllowlistEntry[] = [
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/blind-debate-strategy.ts',
    symbol: 'BlindDebateStrategy.executeCore',
    count: 1,
    reason:
      'Adjudicator request: PROMPTS.blindAdjudicator is concatenated into the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/blind-debate-strategy.ts',
    symbol: 'BlindDebateStrategy.executeStream',
    count: 1,
    reason:
      'Streaming adjudicator request: PROMPTS.blindAdjudicator is concatenated into the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/competitive-strategy.ts',
    symbol: 'CompetitiveStrategy.createArbitrationRequest',
    count: 1,
    reason:
      'Arbitration request built from scratch: the judge instructions and output contract are the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/devil-advocate-consensus-strategy.ts',
    symbol: 'DevilAdvocateConsensusStrategy.executeCore',
    count: 1,
    reason:
      'Synthesizer request: PROMPTS.devilAdvocateSynthesis is concatenated into the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/devil-advocate-consensus-strategy.ts',
    symbol: 'DevilAdvocateConsensusStrategy.executeStream',
    count: 1,
    reason:
      'Streaming synthesizer request: PROMPTS.devilAdvocateSynthesis is concatenated into the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/expert-panel-strategy.ts',
    symbol: 'ExpertPanelStrategy.execute',
    count: 1,
    reason: 'Cross-review request: the reviewer role instruction is the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/safety-quorum-strategy.ts',
    symbol: 'SafetyQuorumStrategy.arbitrateCloseVote',
    count: 1,
    reason: 'Vote arbitration request: the arbitrator instructions are the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/stigmergic-refinement-strategy.ts',
    symbol: 'StigmergicRefinementStrategy.executeCore',
    count: 1,
    reason: 'Synthesizer request: the synthesis instructions are the only user message.',
    since: '2026-11-06',
  },
  {
    rule: 'user-only-protocol-messages',
    file: 'core/orchestration/strategies/stigmergic-refinement-strategy.ts',
    symbol: 'StigmergicRefinementStrategy.executeStream',
    count: 2,
    reason:
      'Streaming path: the critic request and the synthesizer request each carry their instructions as the only user message.',
    since: '2026-11-06',
  },
  // The media-planner-dispatch-unprepared entry for
  // OrchestrationEngine.maybeRouteToMediaPlannerSafetyNet was removed on
  // 2026-11-08: #1062 fixed both routing points to call
  // withExecutionSystemPrompt before dispatching to MediaPlannerStrategy.
];

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

function parse(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

/** Strips parentheses, `as`, `satisfies`, `!` and `await` so initializers compare structurally. */
function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function propertyKey(property: ts.ObjectLiteralElementLike): string | undefined {
  if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
    return undefined;
  }
  const name = property.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
}

/**
 * Role of a message object literal: the literal string, `null` when `role` exists but is not a
 * string literal, `undefined` when the object has no `role` key.
 */
function staticRole(object: ts.ObjectLiteralExpression): string | null | undefined {
  for (const property of object.properties) {
    if (propertyKey(property) !== 'role') continue;
    if (!ts.isPropertyAssignment(property)) return null;
    const value = unwrap(property.initializer);
    return ts.isStringLiteralLike(value) ? value.text : null;
  }
  return undefined;
}

function contentOf(object: ts.ObjectLiteralExpression): ts.Expression | undefined {
  for (const property of object.properties) {
    if (propertyKey(property) === 'content' && ts.isPropertyAssignment(property)) {
      return property.initializer;
    }
  }
  return undefined;
}

function isNamedFunctionLike(node: ts.Node): string | undefined {
  if (
    (ts.isMethodDeclaration(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.name
  ) {
    return node.name.getText();
  }
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  return undefined;
}

function enclosingSymbol(node: ts.Node): string {
  const names: string[] = [];
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isClassLike(current) && current.name) {
      names.unshift(current.name.text);
      continue;
    }
    const name = isNamedFunctionLike(current);
    if (name) names.unshift(name);
  }
  return names.length > 0 ? names.join('.') : '<module>';
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** Local names bound to the role-prompt catalog exports, honoring `import { X as Y }`. */
function roleCatalogBindings(sourceFile: ts.SourceFile): ReadonlySet<string> {
  const bindings = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    if (!ROLE_PROMPT_CATALOG_MODULE.test(statement.moduleSpecifier.text)) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (ROLE_PROMPT_CATALOG_EXPORTS.has(imported)) bindings.add(element.name.text);
    }
  }
  return bindings;
}

function referencesAny(root: ts.Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const parent = node.parent;
      const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      if (!isMemberName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/** Rules 'user-only-protocol-messages' and 'role-prompt-in-user-turn'. */
function scanMessageArrays(file: string, text: string): Violation[] {
  const sourceFile = parse(file, text);
  const catalog = roleCatalogBindings(sourceFile);
  const violations: Violation[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node)) {
      const userMessages: ts.ObjectLiteralExpression[] = [];
      let hasSystem = false;
      let hasContinuationOrOpaque = false;
      for (const element of node.elements) {
        const unwrapped = ts.isSpreadElement(element) ? element : unwrap(element);
        if (!ts.isObjectLiteralExpression(unwrapped)) {
          hasContinuationOrOpaque = true;
          continue;
        }
        const role = staticRole(unwrapped);
        if (role === 'system') hasSystem = true;
        else if (role === 'user') userMessages.push(unwrapped);
        else if (role === null || role === undefined) hasContinuationOrOpaque = true;
      }

      if (userMessages.length > 0) {
        const symbol = enclosingSymbol(node);
        if (!hasSystem && !hasContinuationOrOpaque) {
          violations.push({
            rule: 'user-only-protocol-messages',
            file,
            symbol,
            line: lineOf(sourceFile, node),
          });
        } else {
          for (const message of userMessages) {
            const content = contentOf(message);
            if (content && referencesAny(content, catalog)) {
              violations.push({
                rule: 'role-prompt-in-user-turn',
                file,
                symbol,
                line: lineOf(sourceFile, message),
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

/** Variable declarations named `name` in the nearest enclosing scope that declares it. */
function declarationsInScope(from: ts.Node, name: string): ts.VariableDeclaration[] {
  for (let scope = from.parent; scope; scope = scope.parent) {
    if (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) continue;
    const found: ts.VariableDeclaration[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        found.push(node);
      }
      ts.forEachChild(node, collect);
    };
    ts.forEachChild(scope, collect);
    if (found.length > 0) return found;
  }
  return [];
}

function isMediaPlannerInstance(declaration: ts.VariableDeclaration): boolean {
  if (!declaration.initializer) return false;
  const initializer = unwrap(declaration.initializer);
  if (ts.isNewExpression(initializer)) {
    return (
      ts.isIdentifier(initializer.expression) &&
      initializer.expression.text === 'MediaPlannerStrategy'
    );
  }
  if (ts.isCallExpression(initializer)) {
    const callee = initializer.expression;
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ts.isIdentifier(callee)
        ? callee.text
        : undefined;
    return name === 'getMediaPlannerStrategy';
  }
  return false;
}

function isPreparedWithExecutionPrompt(argument: ts.Expression, call: ts.Node): boolean {
  const value = unwrap(argument);
  if (ts.isCallExpression(value)) {
    return (
      ts.isIdentifier(value.expression) && value.expression.text === 'withExecutionSystemPrompt'
    );
  }
  if (!ts.isIdentifier(value)) return false;
  const declarations = declarationsInScope(call, value.text);
  return (
    declarations.length > 0 &&
    declarations.every(
      (declaration) =>
        declaration.initializer !== undefined &&
        isPreparedWithExecutionPrompt(declaration.initializer, declaration)
    )
  );
}

/** Rule 'media-planner-dispatch-unprepared'. */
function scanMediaPlannerDispatch(file: string, text: string): Violation[] {
  const sourceFile = parse(file, text);
  const violations: Violation[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      DISPATCH_METHODS.has(node.expression.name.text) &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const receiver = node.expression.expression.text;
      const isMediaPlanner = declarationsInScope(node, receiver).some(isMediaPlannerInstance);
      const request = node.arguments[0];
      if (isMediaPlanner && (!request || !isPreparedWithExecutionPrompt(request, node))) {
        violations.push({
          rule: 'media-planner-dispatch-unprepared',
          file,
          symbol: enclosingSymbol(node),
          line: lineOf(sourceFile, node),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

// ---------------------------------------------------------------------------
// Repository walk
// ---------------------------------------------------------------------------

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

function isProductionSource(name: string): boolean {
  return name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts');
}

function listSources(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...listSources(full));
    else if (isProductionSource(entry.name)) out.push(full);
  }
  return out.sort();
}

function relativeToApiSrc(absolute: string): string {
  return toPosix(relative(API_SRC, absolute));
}

function messageArrayFiles(): string[] {
  const strategies = listSources(join(ORCHESTRATION_DIR, 'strategies')).map(relativeToApiSrc);
  return [...strategies, ...EXTRA_MESSAGE_ARRAY_FILES];
}

function scanRepository(): { violations: Violation[]; scannedFiles: number } {
  const violations: Violation[] = [];
  const messageFiles = messageArrayFiles();
  for (const file of messageFiles) {
    violations.push(...scanMessageArrays(file, readFileSync(join(API_SRC, file), 'utf-8')));
  }
  for (const file of MEDIA_PLANNER_DISPATCH_FILES) {
    violations.push(...scanMediaPlannerDispatch(file, readFileSync(join(API_SRC, file), 'utf-8')));
  }
  return { violations, scannedFiles: messageFiles.length + MEDIA_PLANNER_DISPATCH_FILES.length };
}

function keyOf(item: { rule: RuleId; file: string; symbol: string }): string {
  return `${item.rule} | ${item.file} | ${item.symbol}`;
}

function countByKey(violations: readonly Violation[]): Map<string, Violation[]> {
  const grouped = new Map<string, Violation[]>();
  for (const violation of violations) {
    const key = keyOf(violation);
    grouped.set(key, [...(grouped.get(key) ?? []), violation]);
  }
  return grouped;
}

const FIX_HINT =
  'Send the role prompt as { role: "system", content: PROMPTS.<role> } and keep the user turn for data only, ' +
  'or prepare MediaPlanner requests with withExecutionSystemPrompt. See docs/PROTOCOL-PROMPTS-CHECKLIST.md.';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('protocol prompts carry a system role: scanner on synthetic sources', () => {
  const header = 'import { PROMPTS } from "../prompts/sota-system-prompts";';
  const wrap = (body: string, imports = header): string =>
    [imports, 'class S {', '  run(request: any) {', body, '  }', '}'].join('\n');

  it('flags a sub-request whose only message is a user turn', () => {
    const source = wrap(
      '    return { ...request, messages: [{ role: "user", content: PROMPTS.judge + request.q }] };'
    );
    const found = scanMessageArrays('s.ts', source);
    expect(found.map((v) => [v.rule, v.symbol])).toEqual([
      ['user-only-protocol-messages', 'S.run'],
    ]);
  });

  it('flags a user-only array written with as const and single quotes', () => {
    const source = wrap(
      "    return { messages: [{ role: 'user' as const, content: 'You are the critic. ' + request.q }] };"
    );
    expect(scanMessageArrays('s.ts', source)).toHaveLength(1);
  });

  it('accepts a leading system message followed by a data-only user turn', () => {
    const source = wrap(
      [
        '    return { ...request, messages: [',
        '      { role: "system", content: PROMPTS.judge },',
        '      { role: "user", content: request.q },',
        '    ] };',
      ].join('\n')
    );
    expect(scanMessageArrays('s.ts', source)).toEqual([]);
  });

  it('accepts a continuation that spreads the existing conversation', () => {
    const source = wrap(
      '    return { messages: [...request.messages, { role: "user", content: "Refine it." }] };'
    );
    expect(scanMessageArrays('s.ts', source)).toEqual([]);
  });

  it('trusts an opaque element such as a reused system message', () => {
    const source = wrap(
      '    return { messages: [built.messages[0], { role: "user", content: request.q }] };'
    );
    expect(scanMessageArrays('s.ts', source)).toEqual([]);
  });

  it('does not inspect arrays without a user literal', () => {
    const source = wrap('    return { messages: [{ role: "assistant", content: "ok" }] };');
    expect(scanMessageArrays('s.ts', source)).toEqual([]);
  });

  it('flags a catalog role prompt sent as user content even next to a system message', () => {
    const source = wrap(
      [
        '    return { messages: [',
        '      { role: "system", content: "You are helpful." },',
        '      { role: "user", content: PROMPTS.judge + request.q },',
        '    ] };',
      ].join('\n')
    );
    const found = scanMessageArrays('s.ts', source);
    expect(found.map((v) => v.rule)).toEqual(['role-prompt-in-user-turn']);
  });

  it('follows an aliased catalog import', () => {
    const source = wrap(
      '    return { messages: [...request.messages, { role: "user", content: P.judge }] };',
      'import { PROMPTS as P } from "../prompts/sota-system-prompts";'
    );
    expect(scanMessageArrays('s.ts', source).map((v) => v.rule)).toEqual([
      'role-prompt-in-user-turn',
    ]);
  });

  it('ignores an unrelated identifier that happens to be called PROMPTS', () => {
    const source = wrap(
      '    return { messages: [...request.messages, { role: "user", content: PROMPTS.judge }] };',
      'import { PROMPTS } from "./local-prompts";'
    );
    expect(scanMessageArrays('s.ts', source)).toEqual([]);
  });

  const engine = (body: string): string =>
    ['class E {', '  private async route(request: any, context: any) {', body, '  }', '}'].join(
      '\n'
    );

  it('flags MediaPlanner dispatch with the raw request', () => {
    const source = engine(
      [
        '    const strategy = await this.getMediaPlannerStrategy();',
        '    return strategy.execute(request, context);',
      ].join('\n')
    );
    const found = scanMediaPlannerDispatch('e.ts', source);
    expect(found.map((v) => [v.rule, v.symbol])).toEqual([
      ['media-planner-dispatch-unprepared', 'E.route'],
    ]);
  });

  it('accepts MediaPlanner dispatch with a prepared request', () => {
    const source = engine(
      [
        '    const strategy = await this.getMediaPlannerStrategy();',
        '    const prepared = withExecutionSystemPrompt(request, { ...context, isCollectiveStrategy: true });',
        '    return strategy.execute(prepared, context);',
      ].join('\n')
    );
    expect(scanMediaPlannerDispatch('e.ts', source)).toEqual([]);
  });

  it('accepts an inline withExecutionSystemPrompt call and a constructed instance', () => {
    const source = engine(
      [
        '    const strategy = new MediaPlannerStrategy({});',
        '    return strategy.execute(withExecutionSystemPrompt(request, context), context);',
      ].join('\n')
    );
    expect(scanMediaPlannerDispatch('e.ts', source)).toEqual([]);
  });

  it('flags a prepared-looking variable that was not built by withExecutionSystemPrompt', () => {
    const source = engine(
      [
        '    const strategy = await this.getMediaPlannerStrategy();',
        '    const prepared = { ...request };',
        '    return strategy.execute(prepared, context);',
      ].join('\n')
    );
    expect(scanMediaPlannerDispatch('e.ts', source)).toHaveLength(1);
  });

  it('ignores execute on strategies other than MediaPlanner', () => {
    const source = engine(
      [
        '    const strategy = await this.getStrategy("single");',
        '    return strategy.execute(request, context);',
      ].join('\n')
    );
    expect(scanMediaPlannerDispatch('e.ts', source)).toEqual([]);
  });
});

describe('protocol prompts carry a system role: allowlist hygiene', () => {
  it('has well-formed, unique entries', () => {
    const seen = new Set<string>();
    for (const entry of PROTOCOL_PROMPT_ALLOWLIST) {
      const key = keyOf(entry);
      expect(seen.has(key), `duplicate allowlist entry: ${key}`).toBe(false);
      seen.add(key);
      expect(entry.since, `${key}: since must be an ISO date string`).toMatch(
        /^\d{4}-\d{2}-\d{2}$/
      );
      expect(
        entry.reason.trim().length,
        `${key}: reason must explain the exception`
      ).toBeGreaterThan(30);
      expect(Number.isInteger(entry.count) && entry.count >= 1, `${key}: count`).toBe(true);
    }
  });

  it('only lists files that are in the scan surface', () => {
    const surface = new Set([...messageArrayFiles(), ...MEDIA_PLANNER_DISPATCH_FILES]);
    for (const entry of PROTOCOL_PROMPT_ALLOWLIST) {
      expect(surface.has(entry.file), `${keyOf(entry)}: file is not scanned`).toBe(true);
    }
  });
});

// Reading the sources is cheap on CI but slow on some developer machines (antivirus on Windows),
// hence the explicit budgets instead of the default 30s.
const SCAN_BUDGET_MS = 120_000;

describe('protocol prompts carry a system role: repository scan', () => {
  let violations: Violation[] = [];
  let scannedFiles = 0;
  let grouped = new Map<string, Violation[]>();
  const allowed = new Map(PROTOCOL_PROMPT_ALLOWLIST.map((entry) => [keyOf(entry), entry]));

  beforeAll(() => {
    ({ violations, scannedFiles } = scanRepository());
    grouped = countByKey(violations);
  }, SCAN_BUDGET_MS);

  it('scans the expected surface', () => {
    expect(scannedFiles).toBeGreaterThan(40);
    const strategyFiles = messageArrayFiles();
    expect(strategyFiles).toContain('core/orchestration/strategies/debate-strategy.ts');
    expect(strategyFiles).toContain('core/orchestration/base-strategy.ts');
    expect(strategyFiles.some((file) => file.includes('/__tests__/'))).toBe(false);
  });

  it(
    'knows every file that dispatches to MediaPlannerStrategy',
    () => {
      const pattern = /getMediaPlannerStrategy\(|new MediaPlannerStrategy\(/;
      const dispatchers = MEDIA_PLANNER_DISPATCH_SEARCH_DIRS.flatMap((directory) =>
        listSources(join(API_SRC, directory))
      )
        .filter((absolute) => pattern.test(readFileSync(absolute, 'utf-8')))
        .map(relativeToApiSrc);
      const unknown = dispatchers.filter((file) => !MEDIA_PLANNER_DISPATCH_FILES.includes(file));
      expect(
        unknown,
        `Add these files to MEDIA_PLANNER_DISPATCH_FILES so their dispatch sites are checked: ${unknown.join(', ')}`
      ).toEqual([]);
      for (const file of MEDIA_PLANNER_DISPATCH_FILES) {
        expect(
          dispatchers,
          `${file} no longer dispatches to MediaPlannerStrategy; remove it`
        ).toContain(file);
      }
    },
    SCAN_BUDGET_MS
  );

  it('has no protocol prompt outside the approved patterns (beyond the allowlist)', () => {
    const unexpected: string[] = [];
    for (const [key, found] of grouped) {
      const entry = allowed.get(key);
      if (entry && found.length <= entry.count) continue;
      const allowedCount = entry ? entry.count : 0;
      unexpected.push(
        `${key} | found ${found.length}, allowed ${allowedCount} | lines ${found.map((v) => v.line).join(', ')}`
      );
    }
    expect(
      unexpected,
      `New protocol prompt sites outside the approved patterns:\n${unexpected.join('\n')}\n${FIX_HINT}`
    ).toEqual([]);
  });

  it('has no obsolete allowlist entries', () => {
    const obsolete: string[] = [];
    for (const entry of PROTOCOL_PROMPT_ALLOWLIST) {
      const found = grouped.get(keyOf(entry))?.length ?? 0;
      if (found < entry.count) {
        obsolete.push(
          `${keyOf(entry)} | allowlisted ${entry.count}, found ${found} | delete the entry or lower its count`
        );
      }
    }
    expect(
      obsolete,
      `The allowlist may only shrink. Obsolete entries:\n${obsolete.join('\n')}`
    ).toEqual([]);
  });
});
