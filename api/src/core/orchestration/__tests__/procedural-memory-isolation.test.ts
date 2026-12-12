// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The engine no longer writes memory from execution results.
 *
 * S0-09 restricted the engine's automatic procedural-memory write (prompt plus
 * the start of the answer) to requests cleared for per-user memory. R0-21 /
 * S1-07 removes it: model output is never stored as memory. The only memory
 * write is the end user's own turn, done by the route after a successful,
 * moderated response (core/memory/end-user-memory.ts). These invariants keep
 * the engine and strategies from growing a write path again.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import type { ProviderRegistry } from '@/providers/provider-registry';

const ORCHESTRATION_DIR = resolve(__dirname, '..');

describe('memory writes outside the route', () => {
  it('the engine has no procedural-memory writer', () => {
    const engine = new OrchestrationEngine({
      providerRegistry: { getProviderNames: () => [] } as unknown as ProviderRegistry,
      enableTriaging: false,
    });
    expect((engine as unknown as Record<string, unknown>).storeProceduralMemory).toBeUndefined();
  });

  it.each(['orchestration-engine.ts', 'base-strategy.ts'])(
    '%s never stores memory',
    (file) => {
      const source = readFileSync(resolve(ORCHESTRATION_DIR, file), 'utf8');
      expect(source).not.toMatch(/\.storeOutcome\(/);
      expect(source).not.toMatch(/store\.store\(/);
      expect(source).not.toMatch(/storeMemory\(/);
    }
  );
});
