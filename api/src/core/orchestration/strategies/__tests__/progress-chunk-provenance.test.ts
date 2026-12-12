// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Progress channel provenance (0019 follow-up).
 *
 * progressChunk frames flow to the chat client as
 * `ailin_metadata.type === 'progress'` statuses; the chat FE renders
 * `$i18n.t(status.key, status.params)` when `key` is present. Two guards:
 *
 * 1. The provenance object actually lands on ailin_metadata (spread, not
 *    dropped).
 * 2. Every `yield this.progressChunk(...)` call site in strategies/ passes
 *    i18n provenance — otherwise a strategy silently regresses to raw-EN
 *    narration for locales other than en-US. The allowlist covers call
 *    sites whose message is built from dynamic identifiers (stage IDs,
 *    statuses) that have no stable UI string to localize.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PersonaExplorationStrategy } from '../persona-exploration-strategy';

describe('progressChunk provenance', () => {
  it('spreads key/params/models onto ailin_metadata', () => {
    const strategy = new PersonaExplorationStrategy();
    const chunk = (
      strategy as unknown as {
        progressChunk: (
          message: string,
          step: number,
          total: number,
          provenance?: { key?: string; params?: Record<string, string | number>; models?: string[] }
        ) => { ailin_metadata: Record<string, unknown> };
      }
    ).progressChunk('{{count}} perspectives collected. Synthesizing...', 1, 2, {
      key: '{{count}} perspectives collected. Synthesizing...',
      params: { count: 12 },
      models: ['model-a'],
    });

    expect(chunk.ailin_metadata).toMatchObject({
      type: 'progress',
      message: '{{count}} perspectives collected. Synthesizing...',
      step: 1,
      total: 2,
      key: '{{count}} perspectives collected. Synthesizing...',
      params: { count: 12 },
      models: ['model-a'],
    });
  });

  it('every strategies/ call site passes i18n provenance (allowlisted dynamic sites excepted)', () => {
    const dir = join(__dirname, '..');
    const files = readdirSync(dir).filter(
      (f) => f.endsWith('-strategy.ts') || f === 'base-strategy.ts'
    );
    expect(files.length).toBeGreaterThan(20);

    // Call sites whose message is composed from dynamic identifiers and has
    // no stable UI string — provenance is intentionally omitted.
    const allowlist = new Set<string>([
      // Compositor: `Stage ${o.id} (${o.strategy}): ${o.status}` — o.id and
      // o.status are runtime identifiers, not UI copy.
      join(dir, 'compositor-strategy.ts'),
    ]);

    const missing: string[] = [];
    for (const f of files) {
      const path = join(dir, f);
      const src = readFileSync(path, 'utf-8');
      const re = /yield this\.progressChunk\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const rest = src.slice(m.index, m.index + 800);
        const end = rest.indexOf(');');
        const stmt = rest.slice(0, end === -1 ? rest.length : end + 2);
        if (!stmt.includes('key:') && !allowlist.has(path)) {
          const line = src.slice(0, m.index).split('\n').length;
          missing.push(`${f}:${line}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
