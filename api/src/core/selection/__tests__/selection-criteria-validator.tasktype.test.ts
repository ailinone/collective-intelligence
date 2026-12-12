// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pins the taskType gate against the canonical TASK_TYPES const (2026-10-21):
 * the validator used to carry a private 9-entry copy of the TaskType union
 * (17 members), rejecting 'reasoning' at runtime — experiment-suite.ts sends
 * 'reasoning' in 7+ places (~129 "Invalid taskType: reasoning" errors/24h).
 * The union is now DERIVED from TASK_TYPES and the validator consumes it, so
 * every union member must validate.
 */
import { describe, it, expect } from 'vitest';
import { validateSelectionCriteria } from '../selection-criteria-validator';
import type { SelectionCriteria } from '../dynamic-model-selector';
import { TASK_TYPES } from '@/types';

const base = {
  complexity: 'medium',
  contextSize: 1000,
} as unknown as SelectionCriteria;

describe('validateSelectionCriteria — taskType matches the TaskType union', () => {
  it("accepts 'reasoning' (the prod regression)", () => {
    const r = validateSelectionCriteria({ ...base, taskType: 'reasoning' });
    expect(r.valid).toBe(true);
    expect(r.errors).toHaveLength(0);
    expect(r.sanitized?.taskType).toBe('reasoning');
  });

  it('accepts EVERY member of the canonical TASK_TYPES const', () => {
    for (const taskType of TASK_TYPES) {
      const r = validateSelectionCriteria({ ...base, taskType });
      expect(r.valid, `taskType '${taskType}' must validate`).toBe(true);
      expect(r.sanitized?.taskType).toBe(taskType);
    }
  });

  it('still rejects values outside the union', () => {
    const r = validateSelectionCriteria({ ...base, taskType: 'nonexistent-type' as never });
    expect(r.valid).toBe(false);
    expect(r.errors[0]).toContain('Invalid taskType: nonexistent-type');
  });
});
