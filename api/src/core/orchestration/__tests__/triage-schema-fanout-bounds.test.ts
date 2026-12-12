// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-09 / OP027-F02 — the triage plan's fan-out is bounded.
 *
 * The triage LLM reads the user's prompt, so a prompt can steer it into a plan
 * of dozens of stages, each with several roles, each role a paid call (the
 * engine runs every stage in sequence). The plan is truncated to at most
 * MAX_TRIAGE_STAGES stages and MAX_TRIAGE_ROLES_PER_STAGE roles, and the roles
 * of a stage to at most MAX_MODELS models in total. An over-long plan is
 * trimmed, not rejected: a rejection would drop the whole plan to heuristic
 * triage.
 */
import { describe, it, expect } from 'vitest';
import {
  MAX_TRIAGE_ROLES_PER_STAGE,
  MAX_TRIAGE_STAGES,
  TriageExecutionPlanSchema,
  TriageStageSchema,
} from '../triage-schema';

const role = (count: number, name = 'primary') => ({ role: name, count });

describe('triage plan fan-out', () => {
  it('keeps at most MAX_TRIAGE_STAGES stages', () => {
    const plan = TriageExecutionPlanSchema.parse({
      stages: Array.from({ length: 40 }, (_, i) => ({ name: `s${i}`, model_roles: [role(1)] })),
    });
    expect(plan.stages).toHaveLength(MAX_TRIAGE_STAGES);
    expect(plan.stages[0].name).toBe('s0');
  });

  it('keeps at most MAX_TRIAGE_ROLES_PER_STAGE roles per stage', () => {
    const stage = TriageStageSchema.parse({
      model_roles: Array.from({ length: 30 }, (_, i) => role(1, `r${i}`)),
    });
    expect(stage.model_roles).toHaveLength(MAX_TRIAGE_ROLES_PER_STAGE);
  });

  it('bounds the models of a stage: the sum of role counts never exceeds 9', () => {
    const stage = TriageStageSchema.parse({
      model_roles: [role(5, 'a'), role(5, 'b'), role(5, 'c')],
    });
    expect(stage.model_roles.map((r) => r.count)).toEqual([5, 4]);
    expect(stage.model_roles.reduce((sum, r) => sum + r.count, 0)).toBe(9);
  });

  it('leaves a plan within the bounds untouched', () => {
    const stage = TriageStageSchema.parse({ model_roles: [role(2, 'a'), role(3, 'b')] });
    expect(stage.model_roles.map((r) => r.count)).toEqual([2, 3]);
  });

  it('an over-long plan still parses (it is trimmed, not rejected)', () => {
    const parsed = TriageExecutionPlanSchema.safeParse({
      stages: Array.from({ length: 100 }, () => ({
        model_roles: Array.from({ length: 50 }, () => role(9)),
      })),
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.stages).toHaveLength(MAX_TRIAGE_STAGES);
      for (const stage of parsed.data.stages) {
        expect(stage.model_roles.reduce((sum, r) => sum + r.count, 0)).toBeLessThanOrEqual(9);
      }
    }
  });
});
