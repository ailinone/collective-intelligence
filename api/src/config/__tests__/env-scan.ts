// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Finds the environment variables the production code reads or writes (R4-06).
 *
 * Syntactic, over the TypeScript syntax tree, and deliberately a floor: it sees
 *   process.env.NAME                  process.env['NAME']
 *   const { A, B } = process.env      (destructuring, defaults allowed)
 *   env.NAME / env['NAME']            when `env` is an identifier and NAME is UPPER_SNAKE (the
 *                                     injected-environment style: `fn(env = process.env)`)
 *   getEnv*('NAME', ...)              the loader helpers of config/index.ts
 * It cannot see a name that is built at run time or held in a constant (`const MODE_ENV = 'X'`);
 * those are declared in the registry by hand.
 */

import ts from 'typescript';

const UPPER_SNAKE = /^[A-Z][A-Z0-9_]*$/;
const LOADER_HELPERS = /^getEnv(?:Optional|Number|Float|Boolean|Array|AuthMode|Json)?$/;

function isProcessEnv(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'env' &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process'
  );
}

function literalKey(node: ts.Expression): string | null {
  return ts.isStringLiteralLike(node) ? node.text : null;
}

export function scanEnvNames(path: string, text: string): string[] {
  if (!text.includes('env') && !text.includes('Env')) return [];
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const add = (name: string | null): void => {
    if (name !== null && UPPER_SNAKE.test(name)) names.add(name);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      if (isProcessEnv(node.expression)) add(node.name.text);
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'env') add(node.name.text);
    } else if (ts.isElementAccessExpression(node)) {
      const key = literalKey(node.argumentExpression);
      if (isProcessEnv(node.expression) || (ts.isIdentifier(node.expression) && node.expression.text === 'env')) add(key);
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      const source = node.initializer;
      if (isProcessEnv(source) || (ts.isIdentifier(source) && source.text === 'env')) {
        for (const element of node.name.elements) {
          if (element.dotDotDotToken) continue;
          add(ts.isIdentifier(element.propertyName ?? element.name) ? (element.propertyName ?? element.name).getText(sf) : null);
        }
      }
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && LOADER_HELPERS.test(node.expression.text)) {
      const first = node.arguments[0];
      if (first) add(literalKey(first));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...names].sort();
}

export function scanAll(sources: ReadonlyMap<string, string>): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const [path, text] of [...sources].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const name of scanEnvNames(path, text)) byName.set(name, [...(byName.get(name) ?? []), path]);
  }
  return byName;
}

export interface RegistryComparison {
  /** Read by the code, declared nowhere: the regression this guard exists to stop. */
  readonly unregistered: readonly string[];
  /** In the legacy list although declared in the registry now: remove it from the list. */
  readonly declaredButListed: readonly string[];
  /** In the legacy list although the code no longer reads it: remove it from the list. */
  readonly listedButUnread: readonly string[];
}

export function compareWithRegistry(
  scanned: ReadonlyMap<string, readonly string[]>,
  registered: ReadonlySet<string>,
  legacy: readonly string[]
): RegistryComparison {
  const listed = new Set(legacy);
  return {
    unregistered: [...scanned.keys()].filter((name) => !registered.has(name) && !listed.has(name)).sort(),
    declaredButListed: legacy.filter((name) => registered.has(name)).sort(),
    listedButUnread: legacy.filter((name) => !registered.has(name) && !scanned.has(name)).sort(),
  };
}

/** The names the code reads that the registry does not declare: the content of the legacy list. */
export function legacyNames(scanned: ReadonlyMap<string, readonly string[]>, registered: ReadonlySet<string>): string[] {
  return [...scanned.keys()].filter((name) => !registered.has(name)).sort();
}

export function serializeLegacyList(names: readonly string[]): string {
  const body = names.map((name, i) => `    ${JSON.stringify(name)}${i < names.length - 1 ? ',' : ''}`).join('\n');
  return `{\n  "version": 1,\n  "names": [\n${body}\n  ]\n}\n`;
}
