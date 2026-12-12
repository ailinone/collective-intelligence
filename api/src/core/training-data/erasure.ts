// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Erasure of one tenant from the training export (R0-33).
 *
 * Every row of the export carries `tenant_key`. Erasing a tenant rewrites each export file
 * without the rows of that key (write to a temporary file, then rename, so a reader never sees a
 * half-written file), recomputes the row count and SHA-256 of what is left, and patches the
 * manifests that name the file, so the checksum the consumer verifies stays true. After it runs,
 * no line of any `*.jsonl` in the directory carries the key.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ErasureResult {
  filesScanned: number;
  filesRewritten: number;
  rowsRemoved: number;
  manifestsUpdated: number;
}

interface RewrittenFile {
  file: string;
  rowCount: number;
  sha256: string;
  rowsRemoved: number;
}

function sha256Of(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rewriteFile(dir: string, file: string, tenantKey: string): RewrittenFile | null {
  const path = join(dir, file);
  const content = readFileSync(path, 'utf8');
  // Fast path: our records are serialized without spaces, so a file of other tenants never
  // contains this exact fragment and is not parsed at all.
  if (!content.includes(`"tenant_key":"${tenantKey}"`)) return null;

  const kept: string[] = [];
  let removed = 0;
  for (const line of content.split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A line that cannot be parsed cannot be proven free of the tenant: it goes.
      if (line.includes(tenantKey)) {
        removed += 1;
        continue;
      }
      kept.push(line);
      continue;
    }
    if (isRecord(parsed) && parsed.tenant_key === tenantKey) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  if (removed === 0) return null;

  const next = kept.length > 0 ? `${kept.join('\n')}\n` : '';
  const tmp = `${path}.erasing`;
  writeFileSync(tmp, next);
  renameSync(tmp, path);
  return { file, rowCount: kept.length, sha256: sha256Of(next), rowsRemoved: removed };
}

/** Patch every `{ file, row_count, sha256 }` entry of a manifest that names a rewritten file. */
function patchManifest(manifest: unknown, rewritten: Map<string, RewrittenFile>): Set<string> {
  const touched = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isRecord(node)) return;
    if (typeof node.file === 'string' && rewritten.has(node.file)) {
      const entry = rewritten.get(node.file) as RewrittenFile;
      node.row_count = entry.rowCount;
      node.sha256 = entry.sha256;
      touched.add(node.file);
    }
    Object.values(node).forEach(visit);
  };
  visit(manifest);
  return touched;
}

export function eraseTenantFromExportDir(dir: string, tenantKey: string): ErasureResult {
  const result: ErasureResult = {
    filesScanned: 0,
    filesRewritten: 0,
    rowsRemoved: 0,
    manifestsUpdated: 0,
  };
  if (!tenantKey || !existsSync(dir)) return result;

  const names = readdirSync(dir);
  const rewritten = new Map<string, RewrittenFile>();
  for (const name of names.filter((n) => n.endsWith('.jsonl')).sort()) {
    result.filesScanned += 1;
    const done = rewriteFile(dir, name, tenantKey);
    if (done) {
      rewritten.set(name, done);
      result.filesRewritten += 1;
      result.rowsRemoved += done.rowsRemoved;
    }
  }
  if (rewritten.size === 0) return result;

  const erasedAt = new Date().toISOString();
  for (const name of names.filter((n) => /^extraction-manifest-.*\.json$/.test(n))) {
    const path = join(dir, name);
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      continue;
    }
    const touched = patchManifest(manifest, rewritten);
    if (touched.size === 0 || !isRecord(manifest)) continue;
    const previous = Array.isArray(manifest.erasures) ? manifest.erasures : [];
    manifest.erasures = [
      ...previous,
      ...[...touched].map((file) => ({
        erased_at: erasedAt,
        file,
        rows_removed: (rewritten.get(file) as RewrittenFile).rowsRemoved,
      })),
    ];
    const tmp = `${path}.erasing`;
    writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    renameSync(tmp, path);
    result.manifestsUpdated += 1;
  }
  return result;
}
