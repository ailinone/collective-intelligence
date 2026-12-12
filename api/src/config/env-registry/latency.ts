// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { int, mode, num, text } from './define';

/**
 * Latency before the first token (R2-13), hedging and streaming consensus (R2-14), and the cache
 * and reasoning economy (R2-15). Everything that changes what a request gets is off by default.
 */
export const LATENCY_SPECS = [
  mode('LOCAL_TRIAGE_MODE', ['off', 'shadow', 'enforce'], 'off', {
    owner: 'orchestration',
    description:
      'Local intent and complexity classifier in front of the triage LLM (core/orchestration/latency/local-triage-gate.ts). shadow runs it beside the LLM and counts agreement in ci_local_triage_total; enforce uses a label above LOCAL_TRIAGE_MIN_MARGIN, or a cached label for the same prompt, in place of the triage LLM call.',
    rollback: 'off: the triage LLM runs for every automatic request, as before.',
  }),
  num('LOCAL_TRIAGE_MIN_MARGIN', 0.4, { min: 0, max: 1 }, {
    owner: 'orchestration',
    description:
      'Probability margin between the local winner and its strongest competitor (another class or "unknown") above which the local label replaces the triage LLM.',
    rollback: '1: no local label is sure enough, every request defers to the LLM.',
  }),
  int('LOCAL_TRIAGE_CACHE_TTL_SECONDS', 600, { min: 0 }, {
    owner: 'orchestration',
    description:
      'How long the label the triage LLM produced for a prompt is reused for the same organization, strategy and last user turn (in-process, keyed by a SHA-256, no prompt stored).',
    rollback: '0: nothing is cached.',
  }),
  int('LOCAL_TRIAGE_CACHE_MAX_ENTRIES', 5000, { min: 0 }, {
    owner: 'orchestration',
    description: 'Entries of the in-process triage decision cache; the oldest is evicted first.',
    rollback: '0: nothing is cached.',
  }),
  mode('ADMISSION_FAST_PATH', ['off', 'on'], 'off', {
    owner: 'platform',
    description:
      'In-process memo, with a short time to live per read, for the admission reads of chat (quota rows, governance settings, month to date spend, billing tenant, plan entitlements) and one pipelined round trip for the plan daily counter (services/admission/admission-fast-path.ts). A governance change takes up to 30 s to reach other replicas and the budget cap does not see the last 10 s of spend.',
    rollback: 'off: every admission read goes to Postgres or Redis, as before.',
  }),
  int('ADMISSION_QUOTA_CACHE_MIN_HEADROOM', 1000, { min: 2 }, {
    owner: 'platform',
    description:
      'Requests a quota row must still have left (and no token, cost or file limit) for the fast path to keep it; a kept row serves at most half of this before it is reloaded.',
    rollback: 'A very large value: no quota row is kept.',
  }),
  mode('STREAM_HEDGE_MODE', ['off', 'on'], 'off', {
    owner: 'orchestration',
    description:
      'Hedged first chunk on the single-model stream (core/orchestration/streaming/first-chunk-hedge.ts): the next candidate is asked once the first has waited longer than the p95 first chunk of its route, the first to answer is kept and the other is closed. A route without STREAM_HEDGE_MIN_SAMPLES observations is never hedged.',
    rollback: 'off: one candidate at a time, as before.',
  }),
  int('STREAM_HEDGE_MIN_SAMPLES', 20, { min: 1 }, {
    owner: 'orchestration',
    description: 'First chunks a route must have recorded (in this process, last 200 kept) before its p95 can trigger a hedge.',
    rollback: null,
  }),
  num('STREAM_HEDGE_MAX_SHARE', 0.1, { min: 0, max: 1 }, {
    owner: 'orchestration',
    description:
      'Ceiling on the share of single-model streams of this process that may fire a hedge; each hedge costs the prompt of the candidate that loses.',
    rollback: '0: no hedge fires.',
  }),
  int('STREAM_HEDGE_MIN_DELAY_MS', 200, { min: 0 }, {
    owner: 'orchestration',
    description: 'Floor of the hedge delay, so a route with a very fast p95 is not hedged on noise.',
    rollback: null,
  }),
  mode('CONSENSUS_STREAM_MODE', ['off', 'early_exit'], 'off', {
    owner: 'orchestration',
    description:
      'Streaming consensus (core/orchestration/strategies/consensus/consensus-early-exit-stream.ts): the voters run cancellable, the first voter an objective verifier passes or a strict majority of identical short answers ends the fan-out, the others are aborted and that answer is streamed; without either the full consensus pipeline answers in one chunk.',
    rollback: 'off: consensus does not stream, the engine runs execute() as before.',
  }),
  mode('SELECTOR_CACHE_DISCOUNT', ['off', 'observed'], 'off', {
    owner: 'orchestration',
    description:
      'Cache discount in the selector cost fit (core/selection/selection-scoring.ts): observed prices the share of the prompt a model has actually served from the provider cache (measured on priced calls, providers/base/cache-share-observations.ts) at its cache-read rate.',
    rollback: 'off: the list input price, as before.',
  }),
  int('SELECTOR_CACHE_DISCOUNT_MIN_SAMPLES', 20, { min: 1 }, {
    owner: 'orchestration',
    description: 'Priced calls a model needs in this process before its observed cache share discounts its cost in the selector.',
    rollback: null,
  }),
  mode('ROLE_BUDGET_POLICY', ['off', 'on'], 'off', {
    owner: 'orchestration',
    description:
      'Reasoning effort and output ceiling per role of a collective call (core/orchestration/role-budget.ts): checks (judge, validator, reviewer, quality checker, arbitrator) at low effort and 1,024 tokens, planning roles at most medium and 2,048; the answer roles keep the client settings. Only lowers.',
    rollback: 'off: every role inherits the client reasoning effort and max_tokens.',
  }),
  mode('LEARNED_ROUTER_MODE', ['off', 'shadow'], 'off', {
    owner: 'orchestration',
    description:
      'Learned router v1 (core/routing/learned): kNN over past requests with Thompson exploration. shadow serves POST /v1/ensemble/decide (recommendation and exploration draw with its propensity, logged in decision_audit); it never routes a request or calls a provider. There is no enforcing mode.',
    rollback: 'off: the route answers 503 learned_router_disabled.',
  }),
  text('LEARNED_ROUTER_TRACES_FILE', null, {
    owner: 'orchestration',
    description:
      'JSON file of router traces (features, model, strategy, admitted reward, cost; no text) produced offline from consented training traces. Validated whole; synthetic rows are dropped.',
    rollback: 'Unset: the router has no traces and the route answers 503 learned_router_not_trained.',
  }),
  mode('STREAMING_COLLECTIVE_POLICY', ['off', 'shadow', 'enforce'], 'off', {
    owner: 'orchestration',
    description:
      'Collective eligible for automatic streaming (core/orchestration/latency/streaming-collective-policy.ts): for model auto with stream, a streaming family (cost-cascade, or consensus with CONSENSUS_STREAM_MODE=early_exit) may replace single only when the evidence gate admitted it for the task class, its first-token ratio fits STREAMING_COLLECTIVE_MAX_TTFB_RATIO and the client declared max_cost. shadow counts the decision without acting.',
    rollback: 'off: auto streaming is single, as before.',
  }),
  num('STREAMING_COLLECTIVE_MAX_TTFB_RATIO', 1.5, { min: 1 }, {
    owner: 'orchestration',
    description: 'Largest expected first-token time, as a multiple of single, a family may have to be chosen for automatic streaming.',
    rollback: '1: only families that stream as early as single (the cascade).',
  }),
] as const;
