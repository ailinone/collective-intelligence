// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Workflow checkpoints must actually reach the database.
 *
 * `workflow_executions.id` is a UUID column and the engine used to write a
 * `wf_<nanoid>` execution id into it, so every checkpoint INSERT failed on the
 * cast and the failure was only logged: no run ever had a checkpoint row. The
 * fake `$executeRaw` below enforces the same constraint the column does, so a
 * non-UUID id fails here the way it fails in Postgres.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgenticWorkflowEngine, type WorkflowDefinition } from '../agentic-workflow-engine';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Row = { id: string; status: string; currentStepIdx: number };
const rows = new Map<string, Row>();
const events: string[] = [];

vi.mock('@/database/client', () => ({
  prisma: {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      // INSERT binds the id first; the UPDATE binds it last (`WHERE id = $n::uuid`).
      const isInsert = sql.includes('INSERT INTO workflow_executions');
      const id = String(isInsert ? values[0] : values[values.length - 1]);
      if (!UUID.test(id)) {
        throw new Error(`invalid input syntax for type uuid: "${id}"`);
      }
      if (isInsert) {
        events.push('insert');
        const existing = rows.get(id);
        rows.set(id, {
          id,
          status: existing?.status ?? 'running',
          currentStepIdx: Number(values.find((value) => typeof value === 'number')),
        });
      } else if (sql.includes('UPDATE workflow_executions')) {
        events.push('update');
        const row = rows.get(id);
        if (row) row.status = String(values[0]);
      }
      return 1;
    }),
  },
}));

const step = (id: string) => ({
  id,
  name: id,
  type: 'condition' as const,
  config: { condition: 'true' },
});

const workflow = (steps: ReturnType<typeof step>[]): WorkflowDefinition => ({
  id: 'wf_def_checkpoint',
  name: 'checkpoint',
  description: 't',
  version: '1',
  steps,
});

describe('workflow checkpoints', () => {
  beforeEach(() => {
    rows.clear();
    events.length = 0;
  });

  it('uses a UUID execution id, so the checkpoint row can be written', async () => {
    const engine = new AgenticWorkflowEngine();
    const result = await engine.execute({
      workflow: workflow([step('a'), step('b')]),
      organizationId: '11111111-1111-4111-8111-111111111111',
    });

    expect(result.workflowId).toMatch(UUID);
    expect(rows.size).toBe(1);
    const [row] = [...rows.values()];
    expect(row.id).toBe(result.workflowId);
    expect(row.currentStepIdx).toBe(2);
  });

  it('writes every checkpoint before the final status, so the row ends completed', async () => {
    const engine = new AgenticWorkflowEngine();
    await engine.execute({
      workflow: workflow([step('a'), step('b'), step('c')]),
      organizationId: '11111111-1111-4111-8111-111111111111',
    });

    expect(events).toEqual(['insert', 'insert', 'insert', 'update']);
    expect([...rows.values()][0].status).toBe('completed');
  });

  it('a checkpoint failure is logged and does not fail the workflow', async () => {
    const { prisma } = await import('@/database/client');
    vi.mocked(prisma.$executeRaw).mockRejectedValueOnce(new Error('db down'));

    const engine = new AgenticWorkflowEngine();
    const result = await engine.execute({
      workflow: workflow([step('a'), step('b')]),
      organizationId: '11111111-1111-4111-8111-111111111111',
    });

    expect(result.status).toBe('completed');
    expect(result.steps).toHaveLength(2);
  });
});
