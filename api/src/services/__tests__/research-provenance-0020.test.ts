// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0020 — research provenance guards.
 *
 * Two tripwires, both born from real findings (2026-10-23 audit):
 *
 * 1. research-synthesize narration must not call researcher REPORTS
 *    "sources" — the count is the number of researcher reports that came
 *    back, not the number of web sources behind them. Overstating it makes
 *    the progress narration claim evidence breadth it doesn't have.
 *
 * 2. The native-capability web_search path returns model PROSE — its links
 *    were never fetched or validated, unlike the Tavily path which returns
 *    API-resolved results. The tool result must say so explicitly and carry
 *    metadata.links_verified so UI consumers can render the distinction.
 *
 * These are source-scan guards (not behavioral) on purpose: the narration
 * copy and the two metadata literals live deep inside heavily-mocked
 * services, and a behavioral harness would test the mocks, not the copy.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const strategySrc = readFileSync(
  join(__dirname, '../../core/orchestration/strategies/research-synthesize-strategy.ts'),
  'utf-8'
);
const toolSrc = readFileSync(join(__dirname, '../tool-execution-service.ts'), 'utf-8');

describe('CI-CHAT-0020 research provenance', () => {
  it('narration never presents research-report counts as web-source counts', () => {
    expect(strategySrc).not.toMatch(/\$\{researchResults\.length\} sources/);
    expect(strategySrc).not.toMatch(/\{\{count\}\} sources/);
    expect(strategySrc).toContain('research reports');
  });

  it('native web_search path flags links as unverified; Tavily path as verified', () => {
    expect(toolSrc).toContain('links_verified: false');
    expect(toolSrc).toContain('links_verified: true');
    expect(toolSrc).toMatch(
      /model-surfaced, NOT independently fetched or verified/
    );
    // The caveat + flag belong to the native path specifically.
    const nativeIdx = toolSrc.indexOf("source: 'model_capability'");
    expect(nativeIdx).toBeGreaterThan(-1);
    expect(toolSrc.indexOf('links_verified: false')).toBeGreaterThan(nativeIdx - 400);
    expect(toolSrc.indexOf('links_verified: false')).toBeLessThan(nativeIdx + 400);
  });
});
