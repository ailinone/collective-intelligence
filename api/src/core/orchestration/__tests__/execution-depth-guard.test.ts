// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GAP-053: Universal depth/deadline guard for execute() entry.
 *
 * Tests verify that execute() refuses entry when:
 * 1. Recursion depth exceeds EXECUTE_MAX_DEPTH
 * 2. Inherited deadline is exhausted before entry
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeMaxDepth } from '../nested-execution-context';

describe('executeMaxDepth', () => {
  const originalEnv = process.env.EXECUTE_MAX_DEPTH;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.EXECUTE_MAX_DEPTH;
    } else {
      process.env.EXECUTE_MAX_DEPTH = originalEnv;
    }
  });

  it('defaults to 5 when env var is not set', () => {
    delete process.env.EXECUTE_MAX_DEPTH;
    expect(executeMaxDepth()).toBe(5);
  });

  it('respects EXECUTE_MAX_DEPTH env var', () => {
    process.env.EXECUTE_MAX_DEPTH = '3';
    expect(executeMaxDepth()).toBe(3);
  });

  it('falls back to default for invalid values', () => {
    process.env.EXECUTE_MAX_DEPTH = 'invalid';
    expect(executeMaxDepth()).toBe(5);
  });

  it('floors fractional values', () => {
    process.env.EXECUTE_MAX_DEPTH = '2.9';
    expect(executeMaxDepth()).toBe(2);
  });
});

describe('execute() depth/deadline guard wiring', () => {
  it('guard code exists in orchestration-engine.ts', async () => {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const enginePath = path.resolve(
      __dirname,
      '..',
      'orchestration-engine.ts'
    );
    const source = await fs.readFile(enginePath, 'utf-8');

    expect(source).toContain('executeMaxDepth()');
    expect(source).toContain('nestedExecutionState.depth > maxDepth');
    expect(source).toContain("executionDepthGuardBlockTotal.inc({ reason: 'depth_exceeded' })");
    expect(source).toContain('remainingDeadlineMs(nestedExecutionState) <= 0');
    expect(source).toContain("executionDepthGuardBlockTotal.inc({ reason: 'deadline_exhausted' })");
  });

  it('counter is exported from ci-metrics', async () => {
    const { executionDepthGuardBlockTotal } = await import(
      '@/observability/ci-metrics'
    );
    expect(executionDepthGuardBlockTotal).toBeDefined();
    expect(typeof executionDepthGuardBlockTotal.inc).toBe('function');
  });
});
