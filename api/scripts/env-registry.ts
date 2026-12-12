// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regenerates what is derived from the environment registry (R4-06).
 *
 *   pnpm exec tsx scripts/env-registry.ts                    write the document and the legacy list
 *   pnpm exec tsx scripts/env-registry.ts --check            write nothing; exit 1 when either is out of date
 *   pnpm exec tsx scripts/env-registry.ts --allow-growth     also let the legacy list gain names
 *
 * - docs/ENV_REGISTRY.md is the table of the registered variables.
 * - src/config/env-registry.legacy.json lists the variables the code reads that are not registered yet.
 *   It only shrinks: declare a variable in src/config/env-registry/ and it leaves the list. A new name
 *   is refused unless --allow-growth is given, because a variable the code starts to read must be declared.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { collectSources } from '../src/__tests__/architecture/collect';
import { ENV_SPECS, registeredNames, renderRegistryMarkdown, type EnvSpec } from '../src/config/env-registry';
import { legacyNames, scanAll, serializeLegacyList } from '../src/config/__tests__/env-scan';

const API_ROOT = path.resolve(__dirname, '..');
const DOC_PATH = path.join(API_ROOT, 'docs', 'ENV_REGISTRY.md');
const LEGACY_PATH = path.join(API_ROOT, 'src', 'config', 'env-registry.legacy.json');

function readIfPresent(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function main(): number {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const allowGrowth = args.has('--allow-growth');

  const { production } = collectSources();
  const scanned = scanAll(production);
  const legacy = legacyNames(scanned, new Set(registeredNames()));

  const previousLegacyText = readIfPresent(LEGACY_PATH);
  const previous: string[] = previousLegacyText === null ? [] : (JSON.parse(previousLegacyText) as { names: string[] }).names;
  const added = legacy.filter((name) => !previous.includes(name));
  const removed = previous.filter((name) => !legacy.includes(name));

  const legacyText = serializeLegacyList(legacy);
  const docText = renderRegistryMarkdown(ENV_SPECS as readonly EnvSpec[], legacy.length);
  const docStale = readIfPresent(DOC_PATH) !== docText;
  const legacyStale = previousLegacyText !== legacyText;

  console.log(`registered ${registeredNames().length}; read by the code and not registered ${legacy.length} (${added.length} new, ${removed.length} gone)`);
  for (const name of added.slice(0, 50)) console.log(`  NEW     ${name}: declare it in src/config/env-registry/`);
  if (checkOnly) {
    if (docStale) console.log('docs/ENV_REGISTRY.md is out of date');
    if (legacyStale) console.log('src/config/env-registry.legacy.json is out of date');
    return docStale || legacyStale || added.length > 0 ? 1 : 0;
  }
  if (added.length > 0 && !allowGrowth && previousLegacyText !== null) {
    console.error('\nRefusing to add names to the legacy list: declare the variables in src/config/env-registry/ instead (or pass --allow-growth).');
    return 1;
  }
  fs.mkdirSync(path.dirname(DOC_PATH), { recursive: true });
  fs.writeFileSync(DOC_PATH, docText, 'utf8');
  fs.writeFileSync(LEGACY_PATH, legacyText, 'utf8');
  console.log(`wrote ${path.relative(API_ROOT, DOC_PATH)} and ${path.relative(API_ROOT, LEGACY_PATH)}`);
  return 0;
}

process.exit(main());
