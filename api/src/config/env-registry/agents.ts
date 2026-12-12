// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { int, mode } from './define';

/** Agent runtime: durable runs (R3-02), the agentic strategy (R3-01) and long-run robustness of the loop (R3-04). */
export const AGENT_SPECS = [
  mode('AGENT_DURABLE_RUNTIME', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description:
      'Durable agent runs: the worker takes the run lease (agent_run_leases) before claiming it, journals every model turn, tool call and step in agent_run_events, resumes a run from its last confirmed step and runs the reaper of orphaned runs. Anything but off is on.',
    rollback: 'off: agent jobs run without journal, lease or reaper, as before R3-02 (a dead worker leaves its run in_progress).',
  }),
  int('AGENT_RUN_LEASE_TTL_MS', 30_000, { min: 3_000, max: 600_000 }, {
    owner: 'orchestration',
    description:
      'TTL of an agent run lease; the holder renews it every TTL/3 and the reaper runs every TTL/2, so an orphaned run is requeued within 1.5x the TTL. Must exceed the clock skew between workers.',
    rollback: null,
  }),
  int('AGENT_RUN_MAX_ATTEMPTS', 4, { min: 1, max: 20 }, {
    owner: 'orchestration',
    description: 'Leases (attempts) a run may take before the reaper fails it with agent_run_abandoned instead of requeueing it.',
    rollback: null,
  }),
  int('AGENT_DURABLE_MAX_STEPS', 8, { min: 1, max: 512 }, {
    owner: 'orchestration',
    description: 'Step ceiling of a durable (journaled) agent run; clamped to 512. In-request runs keep AGENT_MAX_STEPS (ceiling 32).',
    rollback: 'Unset: 8 steps, the in-request default.',
  }),
  int('AGENT_DURABLE_MAX_DURATION_MS', 120_000, { min: 1_000, max: 14_400_000 }, {
    owner: 'orchestration',
    description: 'Wall-clock budget of a durable agent run, counted from its first start across every attempt; clamped to 4 hours.',
    rollback: 'Unset: 120000 ms, the in-request default.',
  }),
  int('AGENT_CONTEXT_MAX_CHARS', 240_000, { min: 2_000 }, {
    owner: 'orchestration',
    description:
      'Character budget of the transcript view an agent step sends to the model. Past it the oldest turn groups (an assistant turn with its tool results, never split) are compacted into a note until the view is under 60% of the budget.',
    rollback: 'A very large value disables compaction in practice.',
  }),
  int('AGENT_TOOL_OUTPUT_MAX_CHARS', 8_000, { min: 500 }, {
    owner: 'orchestration',
    description:
      'Longest tool result an agent transcript holds (head and tail with a marker); the full output is kept as an artifact in the run result and in the event log (up to 1,000,000 characters).',
    rollback: 'A very large value restores unbounded tool output.',
  }),
  int('AGENT_STEP_MAX_ATTEMPTS', 8, { min: 1, max: 12 }, {
    owner: 'orchestration',
    description:
      'Attempts of one agent step after a transient model failure (5xx, 429, timeout, reset connection), with exponential backoff from 500 ms capped at 8 s and never past the run deadline.',
    rollback: '1: a model failure ends the run at once, as before R3-04.',
  }),
  int('AGENT_REPETITION_MAX_REPEATS', 3, { min: 2 }, {
    owner: 'orchestration',
    description:
      'Identical consecutive tool calls (same tool and arguments) an agent may make before the call is refused; the third refusal stops the run with repetition_detected.',
    rollback: 'A large value effectively disables the detector.',
  }),
  int('AGENTIC_MAX_REPLANS', 2, { min: 0, max: 5 }, {
    owner: 'orchestration',
    description:
      'Plans the agentic strategy may send back to its planner: a plan that fails validation (schema, unknown tool, dangling dependency, cycle, too many steps) or a run with failed steps, replanned for the unfinished part.',
    rollback: '0: no repair and no replan (an invalid plan falls back to one direct call; a failed step leaves the run incomplete).',
  }),
  mode('AGENTIC_VERIFICATION', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description:
      'Verification of the agentic answer by a model of a different family than the executor (one revision after a failed verdict); skipped and reported when the pool has no model of another family. Anything but off is on.',
    rollback: 'off: no verification call (the answer is still synthesized from the step results).',
  }),
  mode('AGENT_MEMORY', ['on', 'off'], 'on', {
    owner: 'memory',
    description:
      'Agent memory (agent_memories, R3-12): user, organization and agent scopes, fail-closed; only trusted provenance (client API, end user) is injected into a run, as framed data in a user message. The /v1/agents/:agentId/memories routes answer 404 when off. Anything but off is on.',
    rollback: 'off: runs start without memory and the memory routes answer 404 (rows stay until they expire).',
  }),
  int('AGENT_MEMORY_RETENTION_DAYS', 90, { min: 1, max: 3650 }, {
    owner: 'memory',
    description: 'Lifetime of an agent memory row; the reaper tick of the agent worker deletes expired rows.',
    rollback: null,
  }),
  mode('AGENT_TRAJECTORY_EXPORT', ['on', 'off'], 'off', {
    owner: 'data',
    description:
      'Export of successful agent runs to the training directory (FEEDBACK_EXPORT_DIR, agent-trajectories-<day>.jsonl), only for organizations whose training consent includes content and only with FEEDBACK_HASH_PEPPER set; redacted, without organization, user or run ids, erased with the tenant on revocation. Only on enables it.',
    rollback: 'off (default): nothing is exported.',
  }),
  mode('AGENT_MODEL_AFFINITY', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description:
      'Model affinity per agent run: the model selected for the first step serves the next ones while it succeeds and the context fits 90% of its window. Anything but off is on.',
    rollback: 'off: the dynamic selector chooses a model on every step, as before R3-04.',
  }),
] as const;
