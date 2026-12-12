// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Static analysis behind the architecture and dead-code ratchet (R1-04).
 *
 * `analyze` is a pure function over source text held in memory: it reads no file, no clock and no
 * network, and its output does not depend on the order in which the sources were collected. It uses
 * only the TypeScript compiler the project already ships, so the guard adds no dependency (and so no
 * supply-chain surface).
 *
 * What is measured, for the production code of the API (everything under `src/` except tests,
 * `__tests__`, `tests/`, `generated/` and `.d.ts`):
 *
 *   - file size, in lines (a trailing newline counts as a line, like `wc -l` + 1, as the plan's
 *     measurement script does);
 *   - function size and cyclomatic complexity of every function, method and callback. Size counts
 *     the nested functions (as ESLint's `max-lines-per-function` does); complexity does not
 *     (as ESLint's `complexity` does), and it counts the same constructs, so the lint rules and the
 *     ratchet agree;
 *   - import cycles, as the import edges that sit inside a strongly connected component;
 *   - layer inversions (a lower layer importing a higher one), as file-to-file edges;
 *   - production code importing test code;
 *   - dead code: production files no entry point can reach, and exports nothing imports;
 *   - `*RawUnsafe` Prisma calls.
 */

import ts from 'typescript';

export interface Limits {
  readonly fileLines: number;
  readonly functionLines: number;
  readonly complexity: number;
}

export const LIMITS: Limits = { fileLines: 800, functionLines: 150, complexity: 15 };

/**
 * Layers, higher number = higher layer. Importing from a higher layer is a dependency inversion.
 * Directories that are not listed here are not part of the layer rule.
 */
export const LAYERS: Readonly<Record<string, number>> = {
  routes: 5,
  services: 4,
  jobs: 4,
  workers: 4,
  middleware: 4,
  core: 3,
  capability: 3,
  domain: 3,
  providers: 2,
  utils: 1,
  config: 1,
  database: 1,
  cache: 1,
  types: 0,
};

/** The root of the analysed tree, as it appears in every path this module handles. */
export const SRC_PREFIX = 'src/';

/** Directories whose files are not production code. */
export const NON_PRODUCTION_DIRS: ReadonlySet<string> = new Set(['__tests__', 'tests', 'generated', 'node_modules']);

export function isProductionPath(path: string): boolean {
  if (!path.startsWith(SRC_PREFIX) || !path.endsWith('.ts')) return false;
  if (/\.(test|spec|d)\.ts$/.test(path)) return false;
  return !path.split('/').slice(0, -1).some((segment) => NON_PRODUCTION_DIRS.has(segment));
}

/**
 * Import specifiers production code must never use: `__tests__` directories, test files and the
 * test runner. (`src/tests/` holds the product's own model-validation code, so it is not here; the
 * `tests/` and `scripts/` directories next to `src/` are, see `importsOutsideSrc`.)
 */
export const FORBIDDEN_IMPORT = /(^|\/)__tests__(\/|$)|\.(test|spec)(\.|$)|^vitest(\/|$)|^@vitest\//;

function importsTestOrScriptTree(from: string, spec: string): boolean {
  return FORBIDDEN_IMPORT.test(spec) || (spec.startsWith('.') && /^(tests|scripts)\//.test(normalize(`${dirname(from)}/${spec}`)));
}

/** Route files reach the database through services, not through the client. */
export const DATABASE_CLIENT = 'src/database/client.ts';
export const ROUTE_DIRECTORIES: readonly string[] = ['src/routes/', 'src/api/routes/'];

export interface FunctionMeasure {
  /** Stable identity inside the file: the chain of enclosing names, then the function's own. */
  readonly key: string;
  readonly lines: number;
  readonly complexity: number;
}

export interface AnalyzeInput {
  /** Production sources by path relative to the `api` directory (`src/core/...`). */
  readonly production: ReadonlyMap<string, string>;
  /** Everything else that may import production code: tests and operational scripts. */
  readonly consumers: ReadonlyMap<string, string>;
  /** Process entry points, relative to the `api` directory. */
  readonly entryPoints: readonly string[];
}

export interface Metrics {
  readonly fileLines: Readonly<Record<string, number>>;
  /** Only the functions over a limit. */
  readonly functions: Readonly<Record<string, readonly FunctionMeasure[]>>;
  readonly importEdges: number;
  readonly cycleCount: number;
  readonly cycleFiles: number;
  /** `a -> b` for every import edge whose two ends are in the same cycle. */
  readonly cycleEdges: readonly string[];
  readonly layerInversions: readonly string[];
  readonly forbiddenImports: readonly string[];
  /** Route files that import the database client directly. */
  readonly routeDatabaseImports: readonly string[];
  readonly entryPointsMissing: readonly string[];
  readonly unreachable: readonly string[];
  readonly unreachableLines: number;
  readonly unusedExports: Readonly<Record<string, readonly string[]>>;
  readonly rawUnsafe: Readonly<Record<string, number>>;
}

// --------------------------------------------------------------------------------------------
// module resolution
// --------------------------------------------------------------------------------------------

function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** Collapses `.` and `..`; a path that climbs above the root keeps its leading `..`. */
function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function resolveSpecifier(from: string, spec: string, known: ReadonlySet<string>): string | null {
  let base: string;
  if (spec.startsWith('@/')) base = `${SRC_PREFIX}${spec.slice(2)}`;
  else if (spec.startsWith('.')) base = normalize(`${dirname(from)}/${spec}`);
  else return null;
  const bare = base.replace(/\.js$/, '');
  for (const candidate of [`${base}.ts`, `${base}/index.ts`, base, `${bare}.ts`]) {
    if (known.has(candidate)) return candidate;
  }
  return null;
}

// --------------------------------------------------------------------------------------------
// one pass over the syntax tree of a file
// --------------------------------------------------------------------------------------------

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration;

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body !== undefined
  );
}

const LOGICAL_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/** Does this node add a branch to the function that contains it? Same set as ESLint's `complexity`. */
function addsBranch(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.CatchClause:
    case ts.SyntaxKind.ConditionalExpression:
    case ts.SyntaxKind.ForStatement:
    case ts.SyntaxKind.ForInStatement:
    case ts.SyntaxKind.ForOfStatement:
    case ts.SyntaxKind.IfStatement:
    case ts.SyntaxKind.WhileStatement:
    case ts.SyntaxKind.DoStatement:
    case ts.SyntaxKind.CaseClause:
      return true;
    case ts.SyntaxKind.BinaryExpression:
      return LOGICAL_OPERATORS.has((node as ts.BinaryExpression).operatorToken.kind);
    case ts.SyntaxKind.Parameter:
      return (node as ts.ParameterDeclaration).initializer !== undefined;
    case ts.SyntaxKind.BindingElement:
      return (node as ts.BindingElement).initializer !== undefined;
    case ts.SyntaxKind.ShorthandPropertyAssignment:
      return (node as ts.ShorthandPropertyAssignment).objectAssignmentInitializer !== undefined;
    case ts.SyntaxKind.PropertyAccessExpression:
    case ts.SyntaxKind.ElementAccessExpression:
    case ts.SyntaxKind.CallExpression:
      return (node as ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.CallExpression).questionDotToken !== undefined;
    default:
      return false;
  }
}

/** Branches of a function, not counting the functions and class members nested in it. */
function complexityOf(fn: FunctionLike): number {
  let total = 1;
  const visit = (node: ts.Node): void => {
    if (addsBranch(node)) total += 1;
    ts.forEachChild(node, (child) => {
      if (isFunctionLike(child)) return;
      if (ts.isClassDeclaration(child) || ts.isClassExpression(child)) return;
      visit(child);
    });
  };
  ts.forEachChild(fn, (child) => {
    // the body of an arrow function may itself be the function-like we skip, so enter it
    if (isFunctionLike(child) && child !== fn.body) return;
    visit(child);
  });
  return total;
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line;
}

function propertyNameText(name: ts.PropertyName | undefined, sf: ts.SourceFile): string {
  if (!name) return '(anonymous)';
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) {
    return name.text;
  }
  return name.getText(sf);
}

function calleeText(call: ts.CallExpression, sf: ts.SourceFile): string {
  const text = call.expression.getText(sf).replace(/\s+/g, '');
  const first = call.arguments[0];
  const literal = first && ts.isStringLiteralLike(first) ? `'${first.text}'` : '';
  return `${text.length > 60 ? `${text.slice(0, 60)}...` : text}(${literal})`;
}

function ownName(fn: FunctionLike, sf: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) {
    const owner = fn.parent;
    const className = (ts.isClassDeclaration(owner) || ts.isClassExpression(owner)) && owner.name ? owner.name.text : '(object)';
    const prefix = ts.isGetAccessorDeclaration(fn) ? 'get ' : ts.isSetAccessorDeclaration(fn) ? 'set ' : '';
    return `${className}.${prefix}${propertyNameText(fn.name, sf)}`;
  }
  if (ts.isFunctionDeclaration(fn)) return fn.name ? fn.name.text : 'default';
  if (fn.name) return fn.name.text;
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent)) return propertyNameText(parent.name, sf);
  if (ts.isPropertyDeclaration(parent)) return propertyNameText(parent.name, sf);
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return parent.left.getText(sf).replace(/\s+/g, '');
  }
  if (ts.isCallExpression(parent)) return `(callback ${calleeText(parent, sf)})`;
  if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) return '(wrapped)';
  return '(anonymous)';
}

interface ImportRef {
  readonly spec: string;
  /** Imported binding names; `*` when the whole module is taken. */
  readonly names: readonly string[];
  readonly reexport: boolean;
}

interface FileFacts {
  readonly lines: number;
  readonly functions: FunctionMeasure[];
  readonly imports: ImportRef[];
  readonly ownExports: Set<string>;
  /** exported name -> where it comes from */
  readonly reexports: Map<string, { spec: string; name: string }>;
  readonly starExports: string[];
  readonly rawUnsafe: number;
}

const DECLARATION_EXPORTS = (node: ts.Node): boolean =>
  (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

function isDefaultExported(node: ts.Node): boolean {
  return (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
}

function collectFacts(path: string, text: string, wantFunctions: boolean): FileFacts {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const facts: FileFacts = {
    lines: text.split('\n').length,
    functions: [],
    imports: [],
    ownExports: new Set(),
    reexports: new Map(),
    starExports: [],
    rawUnsafe: 0,
  };
  const importedBindings = new Map<string, { spec: string; name: string }>();

  // ---- top-level statements: import and export shape
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const spec = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      const names: string[] = [];
      if (!clause) {
        facts.imports.push({ spec, names: [], reexport: false });
        continue;
      }
      if (clause.name) {
        names.push('default');
        importedBindings.set(clause.name.text, { spec, name: 'default' });
      }
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        names.push('*');
      } else if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          names.push(imported);
          importedBindings.set(element.name.text, { spec, name: imported });
        }
      }
      facts.imports.push({ spec, names, reexport: false });
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      const expression = statement.moduleReference.expression;
      if (ts.isStringLiteralLike(expression)) facts.imports.push({ spec: expression.text, names: ['*'], reexport: false });
    } else if (ts.isExportDeclaration(statement)) {
      const spec = statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
      const clause = statement.exportClause;
      if (spec !== null) {
        if (!clause) {
          facts.starExports.push(spec);
          facts.imports.push({ spec, names: [], reexport: true });
        } else if (ts.isNamespaceExport(clause)) {
          facts.ownExports.add(clause.name.text);
          facts.imports.push({ spec, names: ['*'], reexport: false });
        } else {
          const names: string[] = [];
          for (const element of clause.elements) {
            const source = (element.propertyName ?? element.name).text;
            facts.reexports.set(element.name.text, { spec, name: source });
            names.push(source);
          }
          facts.imports.push({ spec, names: [], reexport: true });
        }
      } else if (clause && ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const local = (element.propertyName ?? element.name).text;
          const bound = importedBindings.get(local);
          if (bound) facts.reexports.set(element.name.text, bound);
          else facts.ownExports.add(element.name.text);
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      facts.ownExports.add('default');
    } else if (DECLARATION_EXPORTS(statement)) {
      if (isDefaultExported(statement)) {
        facts.ownExports.add('default');
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const collect = (name: ts.BindingName): void => {
            if (ts.isIdentifier(name)) facts.ownExports.add(name.text);
            else for (const element of name.elements) if (ts.isBindingElement(element)) collect(element.name);
          };
          collect(declaration.name);
        }
      } else if (
        (ts.isFunctionDeclaration(statement) ||
          ts.isClassDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement) ||
          ts.isTypeAliasDeclaration(statement) ||
          ts.isEnumDeclaration(statement) ||
          ts.isModuleDeclaration(statement)) &&
        statement.name &&
        ts.isIdentifier(statement.name)
      ) {
        facts.ownExports.add(statement.name.text);
      }
    }
  }

  // ---- whole tree: dynamic imports, `require`, import types, RawUnsafe calls, functions
  const nameStack: string[] = [];
  const seenKeys = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteralLike(first)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) facts.imports.push({ spec: first.text, names: ['*'], reexport: false });
        else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') facts.imports.push({ spec: first.text, names: ['*'], reexport: false });
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteralLike(argument.literal)) {
        facts.imports.push({ spec: argument.literal.text, names: ['*'], reexport: false });
      }
    } else if (ts.isPropertyAccessExpression(node) && node.name.text.endsWith('RawUnsafe')) {
      (facts as { rawUnsafe: number }).rawUnsafe += 1;
    }

    if (wantFunctions && isFunctionLike(node)) {
      const name = ownName(node, sf);
      const base = [...nameStack, name].join(' > ');
      const seen = (seenKeys.get(base) ?? 0) + 1;
      seenKeys.set(base, seen);
      const lines = lineOf(sf, node.end) - lineOf(sf, node.getStart(sf)) + 1;
      facts.functions.push({ key: seen === 1 ? base : `${base} #${seen}`, lines, complexity: complexityOf(node) });
      nameStack.push(name);
      ts.forEachChild(node, visit);
      nameStack.pop();
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}

// --------------------------------------------------------------------------------------------
// graph algorithms
// --------------------------------------------------------------------------------------------

/** Tarjan's algorithm, iterative so a deep import chain cannot overflow the stack. */
function stronglyConnected(nodes: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const out = edges.get(frame.node) ?? [];
      if (frame.next < out.length) {
        const target = out[frame.next];
        frame.next += 1;
        if (!index.has(target)) {
          index.set(target, counter);
          low.set(target, counter);
          counter += 1;
          stack.push(target);
          onStack.add(target);
          work.push({ node: target, next: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.node, Math.min(low.get(frame.node) as number, index.get(target) as number));
        }
      } else {
        if (low.get(frame.node) === index.get(frame.node)) {
          const component: string[] = [];
          let member: string;
          do {
            member = stack.pop() as string;
            onStack.delete(member);
            component.push(member);
          } while (member !== frame.node);
          if (component.length > 1) components.push(component);
        }
        work.pop();
        const parent = work[work.length - 1];
        if (parent) low.set(parent.node, Math.min(low.get(parent.node) as number, low.get(frame.node) as number));
      }
    }
  }
  return components;
}

function reachableFrom(roots: readonly string[], edges: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set<string>(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    for (const next of edges.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

const layerOf = (path: string): number | undefined => LAYERS[path.slice(SRC_PREFIX.length).split('/')[0]];

// --------------------------------------------------------------------------------------------
// the analysis
// --------------------------------------------------------------------------------------------

export function analyze(input: AnalyzeInput, limits: Limits = LIMITS): Metrics {
  const productionPaths = [...input.production.keys()].sort();
  const known = new Set(productionPaths);

  const facts = new Map<string, FileFacts>();
  for (const path of productionPaths) facts.set(path, collectFacts(path, input.production.get(path) as string, true));

  // import graph between production files
  const edges = new Map<string, string[]>();
  const forbidden: string[] = [];
  for (const path of productionPaths) {
    const targets = new Set<string>();
    for (const ref of (facts.get(path) as FileFacts).imports) {
      if (importsTestOrScriptTree(path, ref.spec)) forbidden.push(`${path} -> ${ref.spec}`);
      const resolved = resolveSpecifier(path, ref.spec, known);
      if (resolved && resolved !== path) targets.add(resolved);
    }
    edges.set(path, [...targets].sort());
  }

  // files
  const fileLines: Record<string, number> = {};
  for (const path of productionPaths) fileLines[path] = (facts.get(path) as FileFacts).lines;

  // functions over a limit
  const functions: Record<string, FunctionMeasure[]> = {};
  for (const path of productionPaths) {
    const over = (facts.get(path) as FileFacts).functions.filter((f) => f.lines > limits.functionLines || f.complexity > limits.complexity);
    if (over.length > 0) functions[path] = over.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  // cycles
  const components = stronglyConnected(productionPaths, edges);
  const componentOf = new Map<string, number>();
  components.forEach((component, i) => component.forEach((file) => componentOf.set(file, i)));
  const cycleEdges: string[] = [];
  for (const [from, targets] of edges) {
    for (const to of targets) {
      const a = componentOf.get(from);
      if (a !== undefined && a === componentOf.get(to)) cycleEdges.push(`${from} -> ${to}`);
    }
  }
  cycleEdges.sort();

  // layer inversions
  const layerInversions: string[] = [];
  for (const [from, targets] of edges) {
    for (const to of targets) {
      const a = layerOf(from);
      const b = layerOf(to);
      if (a !== undefined && b !== undefined && a < b) layerInversions.push(`${from} -> ${to}`);
    }
  }
  layerInversions.sort();

  // routes that import the database client
  const routeDatabaseImports = productionPaths.filter(
    (path) => ROUTE_DIRECTORIES.some((directory) => path.startsWith(directory)) && (edges.get(path) ?? []).includes(DATABASE_CLIENT)
  );

  // reachability from the entry points
  const entryPointsMissing = input.entryPoints.filter((p) => !known.has(p)).sort();
  const roots = input.entryPoints.filter((p) => known.has(p));
  const reachable = reachableFrom(roots, edges);
  const unreachable = productionPaths.filter((p) => !reachable.has(p));
  const unreachableLines = unreachable.reduce((sum, p) => sum + fileLines[p], 0);

  // exports nobody imports
  const used = new Set<string>();
  const wholesale = new Set<string>();
  const mark = (path: string, name: string): void => {
    const stack: Array<[string, string]> = [[path, name]];
    while (stack.length > 0) {
      const [module, exported] = stack.pop() as [string, string];
      const id = `${module}\0${exported}`;
      if (used.has(id)) continue;
      used.add(id);
      const f = facts.get(module);
      if (!f) continue;
      const re = f.reexports.get(exported);
      if (re) {
        const target = resolveSpecifier(module, re.spec, known);
        if (target) stack.push([target, re.name]);
      }
      if (!f.ownExports.has(exported) && !re) {
        for (const star of f.starExports) {
          const target = resolveSpecifier(module, star, known);
          if (target) stack.push([target, exported]);
        }
      }
    }
  };
  const markWholesale = (path: string): void => {
    const stack = [path];
    while (stack.length > 0) {
      const module = stack.pop() as string;
      if (wholesale.has(module)) continue;
      wholesale.add(module);
      const f = facts.get(module);
      if (!f) continue;
      for (const re of f.reexports.values()) {
        const target = resolveSpecifier(module, re.spec, known);
        if (target) stack.push(target);
      }
      for (const star of f.starExports) {
        const target = resolveSpecifier(module, star, known);
        if (target) stack.push(target);
      }
    }
  };
  const consume = (from: string, refs: readonly ImportRef[]): void => {
    for (const ref of refs) {
      const target = resolveSpecifier(from, ref.spec, known);
      if (!target) continue;
      for (const name of ref.names) {
        if (name === '*') markWholesale(target);
        else mark(target, name);
      }
    }
  };
  for (const path of productionPaths) consume(path, (facts.get(path) as FileFacts).imports);
  for (const path of [...input.consumers.keys()].sort()) {
    const f = collectFacts(path, input.consumers.get(path) as string, false);
    consume(path, f.imports);
    for (const ref of f.imports) {
      // `export * from` in a test helper that re-exports production code takes all of it
      const target = ref.reexport && ref.names.length === 0 ? resolveSpecifier(path, ref.spec, known) : null;
      if (target) markWholesale(target);
    }
  }
  const entry = new Set(roots);
  const unusedExports: Record<string, string[]> = {};
  for (const path of productionPaths) {
    if (entry.has(path) || !reachable.has(path) || wholesale.has(path)) continue;
    const unused = [...(facts.get(path) as FileFacts).ownExports].filter((name) => !used.has(`${path}\0${name}`)).sort();
    if (unused.length > 0) unusedExports[path] = unused;
  }

  // RawUnsafe
  const rawUnsafe: Record<string, number> = {};
  for (const path of productionPaths) {
    const count = (facts.get(path) as FileFacts).rawUnsafe;
    if (count > 0) rawUnsafe[path] = count;
  }

  return {
    fileLines,
    functions,
    importEdges: [...edges.values()].reduce((sum, targets) => sum + targets.length, 0),
    cycleCount: components.length,
    cycleFiles: components.reduce((sum, c) => sum + c.length, 0),
    cycleEdges,
    layerInversions,
    forbiddenImports: forbidden.sort(),
    routeDatabaseImports,
    entryPointsMissing,
    unreachable,
    unreachableLines,
    unusedExports,
    rawUnsafe,
  };
}
