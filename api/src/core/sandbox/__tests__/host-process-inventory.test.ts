// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-18: the API starts no process on its own host for tenant work.
 *
 * Static inventory of every non-test module under src/ that imports `child_process`: each one is
 * listed below with its purpose, and a new importer fails this test until it is reviewed and
 * listed. Within the listed modules, every process start that runs a tenant tool sits in a
 * function that first calls `assertHostProcessAllowed('tenant-tool')`, no call asks for a shell,
 * and nothing is resolved through a package runner (`npx`) outside the dev/test-only local
 * sandbox.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { isHostProcessAllowed, type HostProcessPurpose } from '../host-process-policy';

const SRC_DIR = fileURLToPath(new URL('../../../', import.meta.url));

type Purpose = HostProcessPurpose | 'offline-script' | 'sandbox-program-text';

/** Every module allowed to import child_process, and why. */
const HOST_PROCESS_MODULES: Record<string, Purpose> = {
  'database/client.ts': 'database-migration',
  'database/prisma-runner.ts': 'database-migration',
  'services/media/ffmpeg-media-toolkit.ts': 'media-probe',
  'core/sandbox/container-sandbox.ts': 'container-runtime',
  'providers/vertex-ai/vertex-ai-adapter.ts': 'cloud-cli-credentials',
  'services/model-fetchers/vertex-ai-model-fetcher.ts': 'cloud-cli-credentials',
  'runtime/local-process-sandbox.ts': 'local-sandbox',
  // Holds the TEXT of the programs a sandbox runs (R1-23). The Node harness mentions
  // `require('child_process')` inside a template literal; it never executes on the API host, and
  // the test below proves the module has no real import of its own.
  'runtime/sandbox-harness-sources.ts': 'sandbox-program-text',
  'services/tool-execution-service.ts': 'tenant-tool',
  'services/advanced-tool-execution-service.ts': 'tenant-tool',
  // Operator scripts run by hand with `tsx`; never imported by the server.
  'core/replay/scripts/export-all-c3-history-readonly.ts': 'offline-script',
  'core/replay/scripts/export-c3-history-readonly.ts': 'offline-script',
};

const PROCESS_CALLS = new Set([
  'exec',
  'execFile',
  'spawn',
  'fork',
  'execSync',
  'execFileSync',
  'spawnSync',
]);

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['__tests__', 'tests', 'node_modules', 'generated'].includes(entry.name)) {
        out.push(...listSourceFiles(full));
      }
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.(test|spec)\.ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = listSourceFiles(SRC_DIR).map((full) => ({
  rel: path.relative(SRC_DIR, full).split(path.sep).join('/'),
  text: readFileSync(full, 'utf8'),
}));

const CHILD_PROCESS_IMPORT =
  /from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)|import\(\s*['"](?:node:)?child_process['"]\s*\)/;

/** Names a module binds from child_process, plus promisified aliases of them. */
function processCallNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(
    /import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g
  )) {
    for (const part of match[1].split(',')) {
      const [imported, local] = part.trim().split(/\s+as\s+/);
      if (imported && PROCESS_CALLS.has(imported)) names.add((local ?? imported).trim());
    }
  }
  for (const match of text.matchAll(/const\s+(\w+)\s*=\s*promisify\((\w+)\)/g)) {
    if (names.has(match[2])) names.add(match[1]);
  }
  return names;
}

/** Text of the innermost function enclosing each process call in a module. */
function enclosingFunctionsOfProcessCalls(rel: string, text: string): string[] {
  const names = processCallNames(text);
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const bodies: string[] = [];
  const visit = (node: ts.Node, enclosing: ts.Node | undefined): void => {
    const next =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
        ? node
        : enclosing;
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.has(node.expression.text)
    ) {
      bodies.push((enclosing ?? source).getText(source));
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(source, undefined);
  return bodies;
}

describe('host process inventory', () => {
  it('scans the source tree (a broken scan must not pass vacuously)', () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it('only the reviewed modules import child_process', () => {
    const importers = files
      .filter((f) => CHILD_PROCESS_IMPORT.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(importers).toEqual(Object.keys(HOST_PROCESS_MODULES).sort());
  });

  it('every tenant-tool process start is preceded by the host-process check', () => {
    for (const [rel, purpose] of Object.entries(HOST_PROCESS_MODULES)) {
      if (purpose !== 'tenant-tool') continue;
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      const bodies = enclosingFunctionsOfProcessCalls(rel, text);
      expect(bodies.length, rel).toBeGreaterThan(0);
      const unguarded = bodies.filter(
        (body) => !body.includes("assertHostProcessAllowed('tenant-tool')")
      );
      expect(unguarded, rel).toEqual([]);
    }
  });

  it('no process is started through a shell or a package runner', () => {
    const offenders: string[] = [];
    for (const [rel, purpose] of Object.entries(HOST_PROCESS_MODULES)) {
      if (
        purpose === 'offline-script' ||
        purpose === 'local-sandbox' ||
        purpose === 'sandbox-program-text'
      ) {
        continue;
      }
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      if (/shell:\s*true/.test(text)) offenders.push(`${rel}: shell: true`);
      if (/\bexecSync\(/.test(text)) offenders.push(`${rel}: execSync`);
      if (/['"`]npx(?:\.cmd)?['"`]/.test(text)) offenders.push(`${rel}: npx`);
    }
    expect(offenders).toEqual([]);
  });

  it('a sandbox-program-text module only mentions child_process inside string text', () => {
    const listed = Object.entries(HOST_PROCESS_MODULES).filter(
      ([, purpose]) => purpose === 'sandbox-program-text'
    );
    expect(listed.length).toBeGreaterThan(0);
    for (const [rel] of listed) {
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const isChildProcess = (node: ts.Node | undefined): boolean =>
        !!node &&
        ts.isStringLiteralLike(node) &&
        /^(?:node:)?child_process$/.test(node.text);
      const real: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && isChildProcess(node.moduleSpecifier)) {
          real.push('import declaration');
        }
        if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          isChildProcess(node.moduleReference.expression)
        ) {
          real.push('import-equals');
        }
        if (ts.isCallExpression(node) && isChildProcess(node.arguments[0])) {
          const callee = node.expression;
          if (
            node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(callee) && callee.text === 'require')
          ) {
            real.push('require or dynamic import');
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(real, rel).toEqual([]);
    }
  });

  it('the tenant-tool modules no longer use the shell-string exec', () => {
    for (const [rel, purpose] of Object.entries(HOST_PROCESS_MODULES)) {
      if (purpose !== 'tenant-tool') continue;
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      expect(processCallNames(text).has('exec'), rel).toBe(false);
    }
  });

  it('the offline scripts are not imported by server code', () => {
    const importers = files
      .filter((f) => !f.rel.startsWith('core/replay/scripts/'))
      .filter((f) => /replay\/scripts\//.test(f.text))
      .map((f) => f.rel);
    expect(importers).toEqual([]);
  });

  it('the local sandbox backend checks the runtime before spawning', () => {
    const text = files.find((f) => f.rel === 'runtime/local-process-sandbox.ts')?.text ?? '';
    expect(text).toContain('isLocalSandboxAdmitted');
  });
});

describe('host process policy', () => {
  it('refuses tenant tools in production and in an unset runtime', () => {
    expect(isHostProcessAllowed('tenant-tool', { NODE_ENV: 'production' })).toBe(false);
    expect(isHostProcessAllowed('tenant-tool', {})).toBe(false);
    expect(isHostProcessAllowed('tenant-tool', { NODE_ENV: 'staging' })).toBe(false);
    expect(isHostProcessAllowed('local-sandbox', { NODE_ENV: 'production' })).toBe(false);
  });

  it('admits tenant tools in development/test and with the explicit operator opt-in', () => {
    expect(isHostProcessAllowed('tenant-tool', { NODE_ENV: 'test' })).toBe(true);
    expect(isHostProcessAllowed('tenant-tool', { NODE_ENV: 'development' })).toBe(true);
    expect(
      isHostProcessAllowed('tenant-tool', {
        NODE_ENV: 'production',
        TOOLS_HOST_PROCESS_MODE: 'allow',
      })
    ).toBe(true);
    expect(
      isHostProcessAllowed('tenant-tool', {
        NODE_ENV: 'production',
        TOOLS_HOST_PROCESS_MODE: 'yes',
      })
    ).toBe(false);
  });

  it('keeps the platform binaries', () => {
    for (const purpose of [
      'database-migration',
      'media-probe',
      'container-runtime',
      'cloud-cli-credentials',
    ] as const) {
      expect(isHostProcessAllowed(purpose, { NODE_ENV: 'production' }), purpose).toBe(true);
    }
  });
});
