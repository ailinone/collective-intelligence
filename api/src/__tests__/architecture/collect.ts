// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reads the sources the architecture ratchet analyses. This is the only module of the guard that
 * touches the file system: it only reads, in sorted order, so the result does not depend on the
 * order the operating system lists a directory in.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isProductionPath } from './analyzer';

/** The `api` directory, whatever the working directory of the process is. */
export const API_ROOT = path.resolve(__dirname, '..', '..', '..');

const SCANNED_ROOTS = ['src', 'tests', 'scripts'] as const;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', '.git']);

function walk(absolute: string, relative: string, into: string[]): void {
  const entries = fs.readdirSync(absolute, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const childAbsolute = path.join(absolute, entry.name);
    const childRelative = `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(childAbsolute, childRelative, into);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      into.push(childRelative);
    }
  }
}

export interface CollectedSources {
  readonly production: Map<string, string>;
  readonly consumers: Map<string, string>;
}

export function collectSources(apiRoot: string = API_ROOT): CollectedSources {
  const files: string[] = [];
  for (const root of SCANNED_ROOTS) {
    const absolute = path.join(apiRoot, root);
    if (fs.existsSync(absolute)) walk(absolute, root, files);
  }
  const production = new Map<string, string>();
  const consumers = new Map<string, string>();
  for (const file of files) {
    const text = fs.readFileSync(path.join(apiRoot, file), 'utf8');
    (isProductionPath(file) ? production : consumers).set(file, text);
  }
  return { production, consumers };
}
