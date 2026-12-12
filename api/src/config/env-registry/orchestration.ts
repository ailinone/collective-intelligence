// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, list, mode, num, secret, text } from './define';

/** Moderation, memory, orchestration gates, the collective strategies and the data the CFM learns from. */
export const ORCHESTRATION_SPECS = [
  mode('MODERATION_PLATFORM_FLOOR', ['all', 'anonymous', 'off'], 'all', {
    owner: 'safety',
    description:
      'Platform moderation floor on every inference route, whatever the tenant policy says: all requests, only anonymous or policy-less ones, or none. Each covered request costs one classification call.',
    rollback: 'anonymous narrows the floor; off removes it.',
  }),
  mode('MODERATION_FAIL_MODE', ['closed', 'open'], 'closed', {
    owner: 'safety',
    description: 'When the moderation service does not answer: closed refuses with 503 `moderation_unavailable`, open admits.',
    rollback: 'open admits requests while the moderation service is down.',
  }),
  list('MODERATION_FLOOR_SURFACES', 'input', {
    owner: 'safety',
    description: 'Surfaces the moderation floor covers: any of `input`, `output`, `tool_args`, comma separated.',
    rollback: null,
  }),
  bool('CHAT_STREAM_OUTPUT_MODERATION', 'true', {
    owner: 'safety',
    description:
      'Streams are moderated in windows when a tenant policy or the floor covers the `output` surface. false (also 0 and off) is the explicit rollback.',
    rollback: 'false disables output moderation on streams.',
  }),
  bool('MEMORY_CONTEXT_ENABLED', 'true', {
    owner: 'memory',
    description: 'Semantic memory per end user (the `user` field of the request). Without an identified user nothing is remembered. Anything but false is on.',
    rollback: 'false turns memory off.',
  }),
  bool('SEMANTIC_CACHE_SIMILARITY_ENABLED', 'false', {
    owner: 'memory',
    description: 'Cache hits by embedding similarity. Off: only exact matches per user and API key hit.',
    rollback: 'Unset or false keeps exact-match hits only.',
  }),
  mode('ORCHESTRATION_GATE_MODE', ['off', 'shadow', 'enforce'], 'shadow', {
    owner: 'orchestration',
    description:
      'Global mode of the orchestration gate. Unset or unknown means shadow (it cannot deny), except for routes wired with an enforce fallback. With shadow set, the enforce of newly wired routes is cancelled.',
    rollback: 'off is the incident kill switch and always wins.',
    production: { expect: 'enforce', note: 'Leave it unset or enforce; shadow cancels the enforce of the routes wired after the first.' },
  }),
  list('ORCHESTRATION_GATE_ENFORCE_ENDPOINTS', null, {
    owner: 'orchestration',
    description: 'Endpoints promoted to enforce, comma separated; `*` promotes all of them. Read on every call.',
    rollback: 'Remove the endpoint from the list.',
  }),
  mode('ROUND_BUDGET_GUARD_MODE', ['enforce', 'shadow', 'off'], 'enforce', {
    owner: 'orchestration',
    description: 'Guard on the rounds of the collective strategies, so they cannot spend past the ceiling. Unknown values mean enforce. COLLECTIVE_ROUND_BUDGET_GUARD_MODE is the legacy name.',
    rollback: 'shadow records without stopping; off disables the guard.',
  }),
  mode('COLLECTIVE_TASK_CONTEXT', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description: 'The collective strategies receive the whole client task (system messages, history, media). Anything but off is on.',
    rollback: 'off: the strategies stop receiving the whole task (the previous behaviour).',
  }),
  int('COLLECTIVE_TASK_CONTEXT_MAX_TOKENS', 32000, { min: 2000, max: 400000 }, {
    owner: 'orchestration',
    description: 'Token budget of the task context; values outside the range are clamped.',
    rollback: null,
  }),
  bool('STRICT_MODEL_DEFAULT', 'false', {
    owner: 'orchestration',
    description: '`strict_model` on by default: the request fails (404, 424 or 409) instead of substituting the model that was asked for.',
    rollback: 'Unset or false keeps substitution unless the request asks for strict.',
  }),
  bool('COLLECTIVE_EXECUTION_VERIFIER_ENABLED', 'false', {
    owner: 'orchestration',
    description: 'Execution verifier for the `verified-code` strategy: generated tests run in a sandbox. Needs E2B_API_KEY or DAYTONA_API_KEY.',
    rollback: 'Unset or false disables the verifier (the strategy is still billed at the medium rate).',
  }),
  secret('E2B_API_KEY', {
    owner: 'orchestration',
    description: 'Credential of the E2B code sandbox. With neither this nor DAYTONA_API_KEY, and without NODE_ENV=development, no code runs.',
  }),
  secret('DAYTONA_API_KEY', {
    owner: 'orchestration',
    description: 'Credential of the Daytona code sandbox (alternative to E2B_API_KEY).',
  }),
  bool('TRAINING_TRACE_V2_ENABLED', 'true', {
    owner: 'data',
    description: 'Captures collective traces for training, only for organizations that opted in; without opt-in nothing is stored.',
    rollback: 'false stops the capture.',
  }),
  bool('FEEDBACK_EXPORT_ENABLED', 'true', {
    owner: 'data',
    description: 'Scheduled export of training data, only for organizations that opted in.',
    rollback: 'false stops the export.',
  }),
  bool('CI_ENSEMBLE_COORDINATOR_ENABLED', 'false', {
    owner: 'data',
    description: 'Calls the ensemble coordinator service on collective requests. Off by default until the coordinator task is redefined (R0-32).',
    rollback: 'Unset or false disables the coordinator.',
  }),
  list('ANTHROPIC_ADAPTIVE_THINKING_MODELS', null, {
    owner: 'orchestration',
    description:
      'Comma-separated model id prefixes of Anthropic models that accept only adaptive thinking (no manual budget_tokens). Added to what the adapter learns from a 400. Empty: only the learned ones.',
    rollback: 'Unset to rely on the 400 the provider returns.',
  }),
  text('BANDIT_REDIS_PREFIX', 'bandit:strategy:v2', {
    owner: 'orchestration',
    description:
      'Key prefix of the shared strategy bandit state on the noeviction Redis (BANDIT_USE_REDIS). Changing it starts the learned counts from zero under the new prefix.',
    rollback: 'Set it back to the previous prefix to recover the counts stored under it.',
  }),
  mode('CHAT_SINGLE_STREAM_EXECUTION', ['route', 'shadow', 'engine'], 'route', {
    owner: 'orchestration',
    description:
      'Which entry serves a single-model chat stream: route (the chat route runs the loop), shadow (a share, CHAT_SINGLE_STREAM_ENGINE_SHARE, goes through the engine) or engine (all). Nothing is executed twice. Anything unrecognised is route.',
    rollback: 'route returns all traffic to the route loop.',
  }),
  num('CHAT_SINGLE_STREAM_ENGINE_SHARE', 0.05, { min: 0, max: 1 }, {
    owner: 'orchestration',
    description:
      'Share of single-model streams served through the engine when CHAT_SINGLE_STREAM_EXECUTION is shadow, clamped to [0, 1]. An invalid value means the default.',
    rollback: '0 sends none through the engine.',
  }),
  mode('EXPERIMENT_CONTROLS_POLICY', ['restricted', 'open'], 'restricted', {
    owner: 'orchestration',
    description:
      'Experiment controls in a request (scoring_policy, ablation_disable, sync_judge, freeze_learning) apply only to the organizations in LEARNING_EXPERIMENT_ORG_IDS; from anyone else they are ignored and keep the run out of learning. open restores the previous behaviour, where anyone can set them. Anything but open is restricted.',
    rollback: 'open restores the previous behaviour (not recommended: it lets any caller steer or freeze learning).',
  }),
  list('LEARNING_EXPERIMENT_ORG_IDS', null, {
    owner: 'orchestration',
    description: 'Comma-separated organization ids allowed to send experiment controls. Empty means no one.',
    rollback: null,
  }),
  list('LEARNING_ORG_WEIGHTS', null, {
    owner: 'orchestration',
    description:
      'Trust weight by organization for the learning admission: `org1=0.5,org2=0`, each weight in [0, 1]. An organization not listed gets the weight of the selection calibration (defaultOrgWeight; anonymousWeight for anonymous traffic).',
    rollback: 'Unset to give every organization the weight of the selection calibration.',
  }),
  text('SELECTION_CALIBRATION_FILE', null, {
    owner: 'orchestration',
    description:
      'Path of a JSON file that overrides the selection thresholds and weights (config/selection-calibration.ts). The file is validated whole: an invalid file is rejected and the built-in values stay.',
    rollback: 'Unset to use the built-in values.',
  }),
  mode('SELECTION_SAB_CURATED_ORDER', ['measured', 'id'], 'measured', {
    owner: 'orchestration',
    description:
      'Order of the curated SAB and full-cache candidates: measured ranks by measured quality before the id; id is alphabetical. Anything but id is measured.',
    rollback: 'id restores the alphabetical order.',
  }),
  bool('STRATEGY_AUTO_EXCLUDE_FRAGILE', 'true', {
    owner: 'orchestration',
    description:
      'An automatic path (strategy auto, triage, adaptive) never picks a strategy classified as fragile. Anything but false excludes them.',
    rollback: 'false lets automatic paths pick fragile strategies again.',
  }),
  int('QUALITY_RUBRIC_SANDBOX_TIMEOUT_MS', 25_000, { min: 1_000, max: 120_000 }, {
    owner: 'orchestration',
    description:
      'Wall-clock budget, in ms, of one sandboxed rubric run in the quality benchmark. A value below 1000 or not a number means the default; above 120000 is capped.',
    rollback: null,
  }),
  int('EXECUTE_MAX_DEPTH', 5, { min: 0 }, {
    owner: 'orchestration',
    description:
      'Maximum recursion depth of execute() across every recursive path (strategy_invoke, invoker.chat(), file invoker, document review); a call past it is blocked. A fractional value is floored; a negative or non-numeric one means the default.',
    rollback: 'Raising it allows deeper nesting; lowering it blocks nested calls earlier.',
  }),
] as const;
