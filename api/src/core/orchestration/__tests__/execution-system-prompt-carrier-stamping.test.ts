// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The engine stamps the execution system prompt on the request as the
 * `ailin_execution_system_prompt` carrier wherever it prepends it to
 * `messages` (2026-11). withExecutionSystemPrompt is the shared helper used by
 * the MediaPlanner entry points and the fast single-streaming path; the two
 * inline sites in orchestration-engine.ts (execute / executeStream) are pinned
 * by a source-level check so a refactor cannot silently drop the stamp.
 *
 * Also pins the competitive-strategy arbitration request (built from scratch,
 * not by spreading the original request) carrying the prompt forward, and
 * chat-routes stripping a client-supplied carrier at the boundary.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatRequest, OrchestrationContext } from '@/types';
import { withExecutionSystemPrompt } from '../execution-system-prompt';
import { EXECUTION_SYSTEM_PROMPT_FIELD } from '../execution-system-prompt-inheritance';

const context = {
  taskType: 'general',
  requiredCapabilities: [],
  organizationId: 'org-test',
  userId: 'user-test',
} as unknown as OrchestrationContext;

describe('withExecutionSystemPrompt stamps the carrier', () => {
  it('carrier equals the system message it prepended', () => {
    const prepared = withExecutionSystemPrompt(
      { model: 'auto', messages: [{ role: 'user', content: 'oi' }] } as ChatRequest,
      context
    );
    expect(prepared.messages[0]?.role).toBe('system');
    expect(prepared[EXECUTION_SYSTEM_PROMPT_FIELD]).toBe(prepared.messages[0]?.content);
    expect(typeof prepared[EXECUTION_SYSTEM_PROMPT_FIELD]).toBe('string');
    expect((prepared[EXECUTION_SYSTEM_PROMPT_FIELD] ?? '').length).toBeGreaterThan(50);
  });

  it('overwrites a client-supplied carrier with the engine prompt', () => {
    const prepared = withExecutionSystemPrompt(
      {
        model: 'auto',
        messages: [{ role: 'user', content: 'oi' }],
        ailin_execution_system_prompt: 'client smuggled text',
      } as ChatRequest,
      context
    );
    expect(prepared[EXECUTION_SYSTEM_PROMPT_FIELD]).not.toBe('client smuggled text');
    expect(prepared[EXECUTION_SYSTEM_PROMPT_FIELD]).toBe(prepared.messages[0]?.content);
  });
});

describe('source-level pins', () => {
  const orchestrationDir = join(__dirname, '..');
  const engineSrc = readFileSync(join(orchestrationDir, 'orchestration-engine.ts'), 'utf8');
  const routesSrc = readFileSync(
    join(orchestrationDir, '..', '..', 'routes', 'chat', 'chat-routes.ts'),
    'utf8'
  );
  const competitiveSrc = readFileSync(
    join(orchestrationDir, 'strategies', 'competitive-strategy.ts'),
    'utf8'
  );
  const baseSrc = readFileSync(join(orchestrationDir, 'base-strategy.ts'), 'utf8');

  it('both inline engine sites stamp the carrier next to the prepended system message', () => {
    expect(engineSrc.match(/ailin_execution_system_prompt: executionSystemPrompt,/g)?.length).toBe(
      2
    );
    expect(
      engineSrc.match(/ailin_execution_system_prompt: streamExecutionSystemPrompt,/g)?.length
    ).toBe(2);
  });

  it('executeModel and the streaming synthesizer re-inherit the prompt', () => {
    expect(baseSrc).toContain('inheritExecutionSystemPrompt(this.withPinnedModel(request, model))');
    expect(baseSrc).toMatch(/const inheritedSynth = inheritExecutionSystemPrompt\(/);
  });

  it('chat-routes strips a client-supplied carrier at the boundary', () => {
    expect(routesSrc).toContain('delete normalizedRequest.ailin_execution_system_prompt;');
  });

  it('competitive arbitration request carries the prompt forward', () => {
    expect(competitiveSrc).toContain('...(originalRequest.ailin_execution_system_prompt');
  });
});
