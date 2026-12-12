// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The reading half of the orphan-test guard (R1-22): the test files of the api, the vitest configurations
 * and the commands of the workflows. The decision itself is in test-wiring.ts and does not touch the disk.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { orphans, parseInvocations, workflowCommands, type ConfigSpec, type Invocation } from './test-wiring';

export const API_ROOT = path.resolve(__dirname, '..', '..', '..');
export const REPO_ROOT = path.resolve(API_ROOT, '..');
export const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github', 'workflows');
export const ORPHAN_BASELINE_PATH = path.join(__dirname, 'orphan-tests.baseline.json');

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|\.eval\.ts$/;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', 'generated']);

/** Every test file under `src/` and `tests/`, relative to the api directory, in sorted order. */
export function listTestFiles(apiRoot: string = API_ROOT): string[] {
  const found: string[] = [];
  const walk = (directory: string, relative: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(path.join(directory, entry.name), `${relative}/${entry.name}`);
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        found.push(`${relative}/${entry.name}`);
      }
    }
  };
  for (const root of ['src', 'tests']) {
    if (fs.existsSync(path.join(apiRoot, root))) walk(path.join(apiRoot, root), root);
  }
  return found;
}

/**
 * The vitest configurations of the api directory, by file name. Loading one runs its module, which sets the
 * test environment defaults; the environment is restored afterwards so that the guard leaves no trace in the
 * other test files of the same process.
 */
export async function loadConfigs(apiRoot: string = API_ROOT): Promise<Map<string, ConfigSpec>> {
  const before = { ...process.env };
  const configs = new Map<string, ConfigSpec>();
  try {
    for (const name of fs.readdirSync(apiRoot).filter((file) => /^vitest\..*config\.ts$/.test(file)).sort()) {
      const loaded = (await import(path.join(apiRoot, name))) as { default?: { test?: { include?: string[]; exclude?: string[] } } };
      configs.set(name, { name, include: loaded.default?.test?.include, exclude: loaded.default?.test?.exclude });
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    for (const [key, value] of Object.entries(before)) process.env[key] = value;
  }
  return configs;
}

export function loadInvocations(apiRoot: string = API_ROOT, workflowsDir: string = WORKFLOWS_DIR): Invocation[] {
  const manifest = JSON.parse(fs.readFileSync(path.join(apiRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
  const invocations: Invocation[] = [];
  for (const file of fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    for (const command of workflowCommands(fs.readFileSync(path.join(workflowsDir, file), 'utf8'))) {
      invocations.push(...parseInvocations(command, manifest.scripts ?? {}));
    }
  }
  return invocations;
}

export async function findOrphans(): Promise<{ files: string[]; orphans: string[]; invocations: Invocation[]; configs: Map<string, ConfigSpec> }> {
  const configs = await loadConfigs();
  const invocations = loadInvocations();
  const files = listTestFiles();
  return { files, orphans: orphans(files, configs, invocations), invocations, configs };
}
