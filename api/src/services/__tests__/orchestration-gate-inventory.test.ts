// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pin tests for orchestration admission-gate COVERAGE.
 *
 * S0-04 STATE (2026-11-27): every expensive entrypoint is admitted through one
 * of the classes in `RouteAdmission`, the known-gap list is EMPTY and asserted
 * empty, and `PAID_ENDPOINTS` enumerates each expensive endpoint with its wired
 * `paidRouteGuard`. A new expensive route without the guard breaks this file.
 *
 * The pins below were written when most of these routes were open doors; the
 * history that follows explains how the scanner works, and is still accurate.
 * These are source-text assertions, not behavioural ones, and that is the
 * point. The bug this whole workstream exists to fix was not a broken gate — it
 * was a gate that simply was not called from several routes, silently, for an
 * unknown period, while those routes executed real provider-billed inference. A
 * behavioural test cannot catch a new route being added next quarter with the
 * call omitted. A pin over the source can.
 *
 * WHAT AN EARLIER VERSION OF THIS FILE GOT WRONG — read before editing.
 * It matched execution by `source.includes(primitive)` against case-sensitive
 * substrings anchored on the CALL EXPRESSION, i.e. on the author's choice of
 * variable name. `engine.execute` does not match `orchestrationEngine.execute(`;
 * `pdf-service.ts` calls the engine on every request and scored zero. A
 * brand-new ungated route doing
 * `const orchestrator = getOrchestrationEngine(); await orchestrator.execute(…)`
 * passed the whole file. That is a guard that produces confidence without
 * providing safety, which is worse than no guard.
 *
 * Three things fix it, and each is asserted below:
 *
 *   1. Anchor on the IMPORT token (`getOrchestrationEngine`,
 *      `getCapabilityExecutionService`, …) rather than the call. Every consumer
 *      must contain the import regardless of what it names the local. Plus
 *      case-tolerant regexes for the call forms.
 *   2. Scan beyond `routes/`. The INDIRECT class — a route whose provider call
 *      happens one import away, in a service — was invisible by construction
 *      when only `routes/` was read. Reachability is now computed over the
 *      import graph, so `pdf-routes.ts -> pdf-service.ts -> engine.execute` is
 *      seen.
 *   3. Assert the known-gap lists are EXHAUSTIVE (scan result must EQUAL the
 *      pin), not merely that their members are ungated. The old file asserted
 *      only the latter, so a new gap could never make the list grow.
 *
 * `orchestration-gate-inventory-selftest` at the bottom mutation-tests the
 * matcher itself against synthetic sources, so the scanner cannot silently rot
 * back into a no-op.
 *
 * REMAINING BLIND SPOT, STATED PLAINLY: reachability follows STATIC IMPORTS. A
 * route that hands work to a queue and has the provider call happen in a worker
 * process is not connected by an import edge and will not be found. Those are
 * enumerated by hand in KNOWN_VIA_QUEUE. The worker modules themselves
 * ARE pinned by the non-route scan, so a NEW worker that executes inference
 * still fails this file — it is the route-to-worker association that is manual.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = path.resolve(__dirname, '../..');
const ROUTES_DIR = path.join(SRC_DIR, 'routes');

/**
 * Trees outside `routes/` that are scanned for execution primitives.
 *
 * `core/orchestration/**` is deliberately NOT scanned: everything under it (the
 * engine, `base-strategy`, all ~25 strategies, the aggregator, the critique and
 * quality helpers) is reached ONLY through `OrchestrationEngine.execute`, which
 * is itself downstream of every entrypoint this gate protects. A new strategy is
 * not a new door, and pinning 30-odd strategy files would produce constant churn
 * for zero admission-control signal.
 *
 * `core/agentic` IS scanned precisely because it is the exception: the agentic
 * workflow engine calls `adapter.chatCompletion` directly and never goes through
 * `OrchestrationEngine`, so it escapes even the engine-internal accounting.
 */
const SCANNED_NON_ROUTE_DIRS: ReadonlyArray<string> = [
  'services',
  'workers',
  'client',
  'core/agentic',
];

/**
 * Every orchestration entrypoint wired to the shared gate, and the file it
 * lives in. Adding a route here without wiring it fails; wiring a route without
 * listing it fails the exhaustiveness check below.
 *
 * "WIRED" IS NOT "ALWAYS EFFECTIVE". The gate returns allow immediately when
 * `organizationId` is empty, and `/v1/responses` authenticates WITHOUT requiring
 * tenant context (preHandler `authenticateRequest`, no `requireTenantContext`).
 * For an org-less principal on that route the gate is a documented no-op, which
 * also means its shadow-denial rate reads clean regardless of what would have
 * happened. That is a real limit on what this pin proves, and it is stated here
 * rather than left for the next reader to discover.
 *
 * The same limit applies to METERING on that route, for a harder reason: it is a
 * storage constraint rather than a policy choice.
 * `usage_events.organization_id` is `@db.Uuid` with a FK to `organizations`
 * (`schema.prisma:930`, `:938`), so an org-less principal cannot be recorded at
 * all. Making that route fully accountable means giving its principals an
 * organization — an auth change, not a billing one.
 *
 * SCOPE (2026-08-03). This list held five endpoints until #271 deleted
 * `/v1/chat/completions/intelligent` and `/v1/analyze-requirements` (and the
 * `intelligent-model-selection-service` they shared). The three below are the
 * entire surviving set of orchestration entrypoints this gate covers.
 */
const GATED_ENDPOINTS: ReadonlyArray<{ endpoint: string; file: string }> = [
  { endpoint: '/v1/responses', file: 'responses/responses-routes.ts' },
  {
    endpoint: '/v1/chat/completions/extended-thinking',
    file: 'extended-thinking/extended-thinking-routes.ts',
  },
  {
    endpoint: '/v1/chat/completions/ultra-thinking',
    file: 'extended-thinking/extended-thinking-routes.ts',
  },
];

/**
 * How a route file that can reach a provider is admitted, metered and billed.
 *
 *  - `shared-gate`   calls `evaluateOrchestrationGate` itself and keeps its own
 *                    wallet hold + `trackChatUsage` (responses, thinking).
 *  - `paid-guard`    every expensive endpoint in it is registered with
 *                    `paidRouteGuard` (`paid-route-admission.ts`): tenant context,
 *                    orchestration gate (enforce by default), wallet hold, settle
 *                    on the provenance cost, release on failure. Listed endpoint by
 *                    endpoint in PAID_ENDPOINTS below.
 *  - `own-admission` the chat entrypoint, which has its OWN gate + wallet + usage
 *                    recording (another workstream: S0-05/S0-06).
 *  - `admitted-by-caller` registers no route: a module another route file calls
 *                    after that file's own admission (named in the note).
 *  - `exempt`        reaches no paid execution (introspection) or is reachable by
 *                    platform administrators only. Each carries its reason.
 *
 * Asserted EXACTLY (the scan result must equal this list), so a new route that
 * runs inference — or imports a service that does — cannot appear without being
 * classified here, and `KNOWN_GAPS` below must stay EMPTY.
 */
type RouteAdmission = 'shared-gate' | 'paid-guard' | 'own-admission' | 'admitted-by-caller' | 'exempt';

const ROUTE_FILES_REACHING_PROVIDERS: ReadonlyArray<{
  file: string;
  admission: RouteAdmission;
  note: string;
}> = [
  {
    file: 'chat/chat-routes.ts',
    admission: 'own-admission',
    note: '/v1/chat/completions keeps its own inline quota + governance block, wallet hold (gateChatRequest) and trackChatUsage. It is the reference implementation the shared helper was extracted FROM. Its billing paths are owned by S0-05/S0-06.',
  },
  {
    file: 'chat/chat-streaming-handler.ts',
    admission: 'admitted-by-caller',
    note: 'The streaming half of /v1/chat/completions, called only by chat-routes.ts after its admission (quota, governance, moderation, wallet hold); settles through the chat execution envelope.',
  },
  {
    file: 'extended-thinking/extended-thinking-routes.ts',
    admission: 'shared-gate',
    note: 'extended-thinking + ultra-thinking. Metered and wallet-gated; the shared gate is additive.',
  },
  {
    file: 'responses/responses-routes.ts',
    admission: 'shared-gate',
    note: 'POST /v1/responses. Shared gate + wallet hold + trackChatUsage; tenant context and the free-tier key refusal were added by S0-04. GET/DELETE in the same file are read-only.',
  },
  {
    file: 'audio/audio-routes.ts',
    admission: 'paid-guard',
    note: '/v1/audio/speech|transcriptions|translations. Speech holds by input characters; the multipart routes admit from the handler once the upload size is known.',
  },
  {
    file: 'capabilities/capabilities-routes.ts',
    admission: 'paid-guard',
    note: '/v1/capabilities/:capability/execute and /media-plan/execute. Hold sized by capability class; capabilities that proxy to a billing route are delegated to it. /stream forwards to /v1/chat/completions.',
  },
  {
    file: 'collective-intelligence/ci-routes.ts',
    admission: 'paid-guard',
    note: '/v1/workflows/create|execute. Execute admits from the handler after the server-side limits check; the engine meters every provider call.',
  },
  {
    file: 'images/images-routes.ts',
    admission: 'paid-guard',
    note: '/v1/images/generations|edits|variations. Generations holds from the validated body; edits/variations admit from the handler once n is parsed.',
  },
  {
    file: 'moderations/moderations-routes.ts',
    admission: 'paid-guard',
    note: '/v1/moderations issues one provider call PER INPUT; the hold scales with the array, which is capped in the schema.',
  },
  {
    file: 'orchestration/orchestration-routes.ts',
    admission: 'exempt',
    note: 'BENIGN. Imports getOrchestrationEngine but only calls engine.getAvailableStrategies() — introspection, no execution.',
  },
  {
    file: 'pdf/pdf-routes.ts',
    admission: 'paid-guard',
    note: 'POST /v1/pdf/analyze. Admits from the handler once the upload is read; OCR pages and the analysis call are billed at what ran.',
  },
  {
    file: 'search/search-routes.ts',
    admission: 'paid-guard',
    note: '/v1/search and /v1/grounding/extract: real LLM inference behind an endpoint named "search".',
  },
  {
    file: 'tools/tools-routes.ts',
    admission: 'exempt',
    note: 'ADMIN ONLY: the whole plugin scope carries authenticate + requireRole(admin,owner) + a 120-capacity/2-per-second route rate limit; not reachable by a tenant.',
  },
  {
    file: 'videos/videos-routes.ts',
    admission: 'paid-guard',
    note: 'POST /v1/videos/generations. Hold = clips x seconds at the video ceiling; settled on the provider-reported cost.',
  },
  {
    file: 'videos/video-jobs-routes.ts',
    admission: 'paid-guard',
    note: 'POST /v1/videos (asynchronous job). The hold is handed off to the job, renewed while it runs and settled or released when it ends; GET status and cancel spend nothing.',
  },
];

/**
 * Known unguarded paid entrypoints. MUST BE EMPTY: S0-04's acceptance criterion
 * is that no module reaches a provider primitive outside the single admission
 * point. A temporary exception would be listed here with owner and date, and this
 * assertion would then fail loudly until it is removed.
 */
const KNOWN_GAPS: ReadonlyArray<{ file: string; owner: string; reason: string }> = [];

/**
 * EVERY expensive endpoint, with the file it lives in. Each must be registered
 * there AND carry a `paidRouteGuard({ endpoint })` whose hooks are wired
 * (`.preHandler` or `.admit(`, plus `onResponse: <guard>.onResponse`). The set of
 * `paidRouteGuard` endpoints in `routes/` must EQUAL this list, so a guard cannot
 * be added without being listed and a listed route cannot lose its guard.
 */
const PAID_ENDPOINTS: ReadonlyArray<{ file: string; method: 'post'; path: string }> = [
  { file: 'videos/videos-routes.ts', method: 'post', path: '/v1/videos/generations' },
  { file: 'videos/video-jobs-routes.ts', method: 'post', path: '/v1/videos' },
  { file: 'images/images-routes.ts', method: 'post', path: '/v1/images/generations' },
  { file: 'images/images-routes.ts', method: 'post', path: '/v1/images/edits' },
  { file: 'images/images-routes.ts', method: 'post', path: '/v1/images/variations' },
  { file: 'audio/audio-routes.ts', method: 'post', path: '/v1/audio/speech' },
  { file: 'audio/audio-routes.ts', method: 'post', path: '/v1/audio/transcriptions' },
  { file: 'audio/audio-routes.ts', method: 'post', path: '/v1/audio/translations' },
  { file: 'pdf/pdf-routes.ts', method: 'post', path: '/v1/pdf/analyze' },
  { file: 'translation/translation-routes.ts', method: 'post', path: '/v1/translation/session' },
  { file: 'embeddings/embeddings-routes.ts', method: 'post', path: '/v1/embeddings' },
  { file: 'embeddings/embeddings-routes.ts', method: 'post', path: '/v1/embeddings/create' },
  { file: 'fine-tuning/fine-tuning-routes.ts', method: 'post', path: '/v1/fine_tuning/jobs' },
  { file: 'moderations/moderations-routes.ts', method: 'post', path: '/v1/moderations' },
  { file: 'search/search-routes.ts', method: 'post', path: '/v1/search' },
  { file: 'search/search-routes.ts', method: 'post', path: '/v1/grounding/extract' },
  { file: 'rerank/rerank-routes.ts', method: 'post', path: '/v1/rerank' },
  { file: 'rerank/rerank-routes.ts', method: 'post', path: '/v1/retrieval' },
  { file: 'collective-intelligence/ci-routes.ts', method: 'post', path: '/v1/workflows/create' },
  { file: 'collective-intelligence/ci-routes.ts', method: 'post', path: '/v1/workflows/execute' },
  {
    file: 'capabilities/capabilities-routes.ts',
    method: 'post',
    path: '/v1/capabilities/:capability/execute',
  },
  {
    file: 'capabilities/capabilities-routes.ts',
    method: 'post',
    path: '/v1/capabilities/media-plan/execute',
  },
  { file: 'threads/threads-routes.ts', method: 'post', path: '/v1/threads/:thread_id/runs' },
  {
    file: 'threads/threads-routes.ts',
    method: 'post',
    path: '/v1/threads/:thread_id/runs/:run_id/submit_tool_outputs',
  },
  { file: 'agents/agents-routes.ts', method: 'post', path: '/v1/agents/:agentId/runs' },
  { file: 'agents/agent-approval-routes.ts', method: 'post', path: '/v1/agents/runs/:runId/approvals/:approvalId' },
];

/**
 * Files wholly dedicated to a paid family: every state-changing registration in
 * them must be a PAID_ENDPOINT or appear here with the reason it spends nothing.
 * A new POST/PUT/PATCH/DELETE in one of these files without a guard fails.
 */
const DEDICATED_PAID_FILES: ReadonlyArray<string> = [
  'videos/videos-routes.ts',
  'videos/video-jobs-routes.ts',
  'images/images-routes.ts',
  'audio/audio-routes.ts',
  'pdf/pdf-routes.ts',
  'translation/translation-routes.ts',
  'embeddings/embeddings-routes.ts',
  'fine-tuning/fine-tuning-routes.ts',
  'moderations/moderations-routes.ts',
  'search/search-routes.ts',
  'rerank/rerank-routes.ts',
];

const FREE_REGISTRATIONS_IN_DEDICATED_FILES: ReadonlyArray<{ file: string; path: string; reason: string }> = [
  {
    file: 'videos/video-jobs-routes.ts',
    path: '/v1/videos/:video_id/cancel',
    reason: 'POST: records a cancel on the job; spends nothing (the job settles or releases its own hold)',
  },
  {
    file: 'translation/translation-routes.ts',
    path: '/v1/translation/session/:id',
    reason: 'DELETE: tears a session down; spends nothing',
  },
  {
    file: 'translation/translation-routes.ts',
    path: '/v1/translation/text',
    reason: 'self-hosted NLLB-200: no third-party provider call',
  },
  {
    file: 'translation/translation-routes.ts',
    path: '/v1/translation/batch',
    reason: 'self-hosted NLLB-200: no third-party provider call',
  },
  {
    file: 'translation/translation-routes.ts',
    path: '/v1/translation/detect',
    reason: 'self-hosted language detection: no third-party provider call',
  },
  {
    file: 'fine-tuning/fine-tuning-routes.ts',
    path: '/v1/fine_tuning/jobs/:job_id/cancel',
    reason: 'cancels a job: stops spend',
  },
  {
    file: 'fine-tuning/fine-tuning-routes.ts',
    path: '/v1/fine_tuning/jobs/:job_id',
    reason: 'DELETE: removes a job record; spends nothing',
  },
  {
    file: 'moderations/moderations-routes.ts',
    path: '/v1/moderations/policies',
    reason: 'org policy CRUD: database only',
  },
  {
    file: 'moderations/moderations-routes.ts',
    path: '/v1/moderations/policies/:id',
    reason: 'org policy CRUD: database only',
  },
];

/**
 * Modules OUTSIDE `routes/` that invoke an execution primitive. Asserted
 * exactly. This is what makes the indirect class visible at all: a new
 * `xyz-orchestration-service` or a new queue worker that runs inference fails
 * this test until it is listed, whether or not any route imports it yet.
 */
const PINNED_NON_ROUTE_EXECUTION_MODULES: ReadonlyArray<string> = [
  'client/provider-registry.ts',
  'core/agentic/agentic-workflow-engine.ts',
  'services/advanced-tool-execution-service.ts',
  'services/audio-orchestration-service.ts',
  'services/capability-execution-service.ts',
  'services/chat-request-processor.ts',
  'services/images-orchestration-service.ts',
  // V3-0005 (remediation wave 1): new execution module this PR adds - it
  // issues provider-billed moderation calls outside routes/, so it belongs
  // in this pin (kept in sorted position).
  'services/inline-moderation-service.ts',
  // Found only once the raw-adapter patterns stopped depending on the receiver
  // being named `adapter`: it issues real `providerAdapter.chatCompletion(…)`
  // and `.chatCompletionStream(…)` probes. No route imports it (only
  // `core/selection/dynamic-model-selector.ts` does), so it adds no route to
  // the inventory above — but it is a genuine provider-billed call site and it
  // was invisible to this file until now.
  'services/model-capability-validator.ts',
  'services/moderations-orchestration-service.ts',
  'services/pdf-service.ts',
  'services/provider-failover-service.ts',
  'services/search-orchestration-service.ts',
  'services/tool-execution-service.ts',
  // R3-20: the native video path of video_understanding. One execution call
  // with the whole clip, through the capability execution service, only to
  // providers whose adapter reads video; reached only through
  // video-understanding-service.ts below, so it is gated by the same route.
  'services/video-native-understanding.ts',
  'services/video-orchestration-service.ts',
  // Serves video_understanding / video_to_text / video_transcription
  // by demuxing the upload and fanning the two signals into pipelines that
  // BILL: the audio track goes to audio-orchestration-service (one STT call),
  // and each sampled frame goes to capability-execution-service (one vision
  // call per frame, bounded by VIDEO_UNDERSTANDING_MAX_FRAMES, default 6),
  // plus one synthesis call for video_understanding. So a single request costs
  // up to maxFrames + 2 provider calls — the highest per-request fan-out of
  // any module in this list, which is exactly why it is pinned here rather
  // than left to be noticed later. Reached only through
  // routes/capabilities/capabilities-routes.ts, which IS gated.
  'services/video-understanding-service.ts',
  'workers/batch-worker.ts',
  'workers/chat-request-worker.ts',
  'workers/thread-run-worker.ts',
];

/**
 * Routes whose provider call happens across a QUEUE hop, so no import edge
 * connects them and the reachability scan cannot see them. Enumerated by hand;
 * each must still be invisible to the scan (if one ever becomes visible, it
 * belongs in the list above instead), and each is asserted to be admitted.
 *
 * Admission happens in the ROUTE (tenant, gate, wallet hold); the hold travels
 * in the job and the WORKER settles it (`QUEUE_WORKER_SETTLEMENT` below).
 */
const KNOWN_VIA_QUEUE: ReadonlyArray<{
  file: string;
  admission: 'paid-guard' | 'metered-by-processor';
  note: string;
}> = [
  {
    file: 'batches/batches-routes.ts',
    admission: 'metered-by-processor',
    note: 'Enqueues to batch-worker/chat-request-worker, which run processChatRequest, and that meters at chat-request-processor.ts. The recharge-on-retry problem is S1-05.',
  },
  {
    file: 'threads/threads-routes.ts',
    admission: 'paid-guard',
    note: 'POST /v1/threads/:id/runs and /submit_tool_outputs admit, then hand the hold to thread-run-worker, which settles it on the engine cost.',
  },
  {
    file: 'fine-tuning/fine-tuning-routes.ts',
    admission: 'paid-guard',
    note: 'Job creation fails closed until FINE_TUNING_JOB_FLAT_CHARGE_USD is set; the flat charge is held and debited at creation.',
  },
];

/** Queue workers and what must stay in them for the hold the route reserved to end in a charge or a release. */
const QUEUE_WORKER_SETTLEMENT: ReadonlyArray<{ file: string; mustContain: ReadonlyArray<string> }> = [
  { file: 'workers/thread-run-worker.ts', mustContain: ['settlePaidHandOff(', 'releasePaidHandOff('] },
  // R3-02: the agent worker settles through agent-run-durability.ts, which bills a resumed run
  // once with the usage of every attempt (and settles or releases a run the reaper abandons).
  { file: 'workers/agent-run-worker.ts', mustContain: ['settleRunBilling('] },
  { file: 'workers/agent-run-durability.ts', mustContain: ['settlePaidHandOff(', 'releasePaidHandOff('] },
];

/**
 * Execution primitives, as REGEXES.
 *
 * Import-token anchors come first — those are the ones a consumer cannot avoid
 * containing. The call-expression forms are deliberately tolerant of the local
 * variable name and of case (`engine.execute`, `orchestrationEngine.execute`,
 * `orchestrator.execute` are all the same call).
 *
 * THE RAW-ADAPTER PATTERNS ARE RECEIVER-NAME TOLERANT TOO, and that was a real
 * hole rather than a hypothetical one. An earlier version required the receiver
 * to be spelled exactly `adapter` (or `…adapter)`), so
 * `const client = getProviderAdapter(…); await client.chatCompletion(…)` walked
 * straight through — the same class of bug as the `engine.execute` vs
 * `orchestrationEngine.execute` miss described above, one layer down. It was
 * also already costing us a live miss: `services/model-capability-validator.ts`
 * issues three real `providerAdapter.chatCompletion(…)` calls plus a
 * `providerAdapter.chatCompletionStream(…)` and scored zero, because
 * `\badapter` does not match the capital `A` in `providerAdapter`.
 *
 * So there are now two raw-adapter forms:
 *   - the CALL form, receiver-name tolerant (`<anything>.chatCompletion(`);
 *   - the original `adapter`-anchored form, which is kept because it also
 *     matches NON-call references — `narrowAs<X>(adapter).moderate` hands the
 *     method around as a value, and the moderations service really does that.
 *
 * The call form excludes `this.` and `super.` receivers deliberately. Those are
 * an adapter implementation delegating to itself (`provider-adapter.ts:423`,
 * `google-adapter.ts:1704`); counting them would match 17 files under
 * `providers/**` that are the adapters, not doors to them, and would drag
 * `embeddings-routes.ts` and `realtime-routes.ts` into the route inventory for
 * merely importing an adapter type.
 *
 * Requiring the `(` on the call form is a separate exclusion, and it is what
 * keeps a plain property read out: `webSearch: request.webSearch`
 * (`semantic-cache.ts:413`) is a capability flag being copied into a cache key,
 * and without the `(` it would have dragged in `ci-dashboard-routes.ts` too.
 *
 * Net effect of both, measured rather than assumed: the route inventory is
 * unchanged at 13 files, and the non-route list grows by exactly one —
 * `model-capability-validator.ts`, which is a real call site.
 *
 * WHAT STILL EVADES IT, stated rather than left to be discovered:
 *   - a NON-call reference whose receiver is not named `adapter`
 *     (`const fn = narrowAs<X>(client).moderate`), and computed access
 *     (`client['chatCompletion'](…)`);
 *   - a class under a scanned dir that EXTENDS a provider adapter and calls
 *     `this.chatCompletion(…)`. That would be an adapter living outside
 *     `providers/**`, which is its own problem.
 * Closing those properly means resolving the receiver's TYPE, which needs a
 * real TS AST pass rather than a regex. The selftest at the bottom pins every
 * shape above — both the ones that must match and the ones that must not — so
 * this cannot quietly regress to the name-dependent version again.
 */
const EXECUTION_PRIMITIVES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  // ── Import-token anchors (name-independent) ──
  { name: 'getOrchestrationEngine', pattern: /\bgetOrchestrationEngine\b/ },
  { name: 'getCapabilityExecutionService', pattern: /\bgetCapabilityExecutionService\b/ },
  // ── Call expressions, variable-name and case tolerant ──
  { name: '<anything>Engine.execute(', pattern: /[\w$]*[Ee]ngine\s*\.\s*execute\s*\(/ },
  { name: 'orchestrator.execute(', pattern: /\borchestrator\s*\.\s*execute\s*\(/ },
  { name: 'executeStream(', pattern: /\bexecuteStream\s*\(/ },
  { name: 'executeWithIntelligentFallback', pattern: /\bexecuteWithIntelligentFallback\b/ },
  { name: 'executeStreamingWithFallback', pattern: /\bexecuteStreamingWithFallback\b/ },
  { name: 'executeExtendedThinking', pattern: /\bexecuteExtendedThinking\b/ },
  { name: 'executeUltraThinking', pattern: /\bexecuteUltraThinking\b/ },
  { name: 'createStreamingResponse', pattern: /\bcreateStreamingResponse\b/ },
  { name: 'processChatRequest', pattern: /\bprocessChatRequest\b/ },
  { name: 'executeWithCapabilities', pattern: /\bexecuteWithCapabilities\b/ },
  { name: 'executeVisionRequest', pattern: /\bexecuteVisionRequest\b/ },
  { name: 'executeWebSearchRequest', pattern: /\bexecuteWebSearchRequest\b/ },
  // ── Raw provider-adapter calls (the agentic + modality classes) ──
  // Call form: ANY receiver except `this`/`super`. This is the one that catches
  // a renamed local (`client.chatCompletion(…)`). The trailing `(` is required
  // so a property read (`webSearch: request.webSearch`) is not a call site.
  {
    name: '<anything>.<modality>(',
    pattern:
      /[\w$\])](?<!\bthis)(?<!\bsuper)\s*\.\s*(?:chatCompletion|chatCompletionStream|imageGenerate|imageEdit|imageVariation|textToSpeech|speechToText|videoGenerate|webSearch|moderate)\s*\(/,
  },
  // Reference form: `adapter`-anchored, no `(` required, so passing the method
  // around as a value (`narrowAs<X>(adapter).moderate`) still counts.
  {
    name: 'adapter.<modality>',
    pattern:
      /\badapter\)?\s*\.\s*(?:chatCompletion|chatCompletionStream|imageGenerate|imageEdit|imageVariation|textToSpeech|speechToText|videoGenerate|webSearch|moderate)\b/,
  },
];

/**
 * Strip comments before matching. Without this, a doc-comment that merely
 * MENTIONS `engine.execute` (several do — including `orchestration-context.ts`
 * and `ci-metrics.ts`) registers as an execution site, and the pin fills up with
 * files that never call anything. Only block comments and whole-line `//` / `*`
 * lines are removed, so a `//` inside a string literal (a URL) is left alone.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith('//') || trimmed.startsWith('*'));
    })
    .join('\n');
}

export function matchedExecutionPrimitives(source: string): string[] {
  const code = stripComments(source);
  return EXECUTION_PRIMITIVES.filter(({ pattern }) => pattern.test(code)).map(({ name }) => name);
}

function listSourceFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      out.push(...listSourceFiles(full, rel));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(rel);
    }
  }
  return out;
}

/** Every `.ts` under `api/src`, relative to it, with comments stripped. */
function loadSourceTree(): Map<string, string> {
  const tree = new Map<string, string>();
  for (const rel of listSourceFiles(SRC_DIR)) {
    tree.set(rel, stripComments(readFileSync(path.join(SRC_DIR, rel), 'utf8')));
  }
  return tree;
}

const SOURCES = loadSourceTree();

function readRoute(relPath: string): string {
  return SOURCES.get(`routes/${relPath}`) ?? '';
}

function executes(rel: string): boolean {
  const code = SOURCES.get(rel);
  if (code === undefined) return false;
  return EXECUTION_PRIMITIVES.some(({ pattern }) => pattern.test(code));
}

/** Resolve a `@/…` import specifier to a file in the tree. */
function resolveAlias(specifier: string): string | null {
  if (!specifier.startsWith('@/')) return null;
  const base = specifier.slice(2);
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    if (SOURCES.has(candidate)) return candidate;
  }
  return null;
}

function aliasImportsOf(rel: string): string[] {
  const code = SOURCES.get(rel) ?? '';
  const out = new Set<string>();
  for (const match of code.matchAll(/from\s+'(@\/[^']+)'/g)) {
    const resolved = resolveAlias(match[1]!);
    if (resolved) out.add(resolved);
  }
  return [...out];
}

/** Route files that execute directly, or import a module that does. */
function routeFilesReachingProviders(): string[] {
  return [...SOURCES.keys()]
    .filter((rel) => rel.startsWith('routes/'))
    .filter((rel) => executes(rel) || aliasImportsOf(rel).some((dep) => executes(dep)))
    .map((rel) => rel.slice('routes/'.length))
    .sort();
}

describe('orchestration gate coverage (pin)', () => {
  it.each(GATED_ENDPOINTS)('wires $endpoint to the shared gate in $file', ({ endpoint, file }) => {
    const source = readRoute(file);

    expect(source).toContain('evaluateOrchestrationGate');
    // The endpoint string must be passed as the gate's `endpoint` field —
    // that is the key the per-route enforcement allowlist matches on, so a
    // typo here would silently make the route un-flippable.
    expect(source).toMatch(new RegExp(`endpoint:\\s*'${endpoint.replace(/[/\-]/g, '\\$&')}'`));
  });

  it.each([...new Set(GATED_ENDPOINTS.map((e) => e.file))])(
    'consumes the gate result as a rejection in %s',
    (file) => {
      const source = readRoute(file);
      // The helper never touches `reply` — the route must actually honour a
      // denial, otherwise the enforcement flip would be a no-op. Two accepted
      // shapes: send it on the reply, or hand `{ httpStatus, body }` back to
      // `withIdempotency` (which finalises it and, being non-2xx, does not
      // cache it).
      const sendsOnReply =
        /if\s*\(!\w*[gG]ate\.allowed\)\s*\{\s*\n\s*return reply\s*\n?\s*\.?status\(\w*[gG]ate\.status\)/.test(
          source
        );
      const returnsIdempotentResult =
        /if\s*\(!\w*[gG]ate\.allowed\)\s*\{\s*\n\s*return \{\s*httpStatus:\s*\w*[gG]ate\.status,\s*body:\s*\w*[gG]ate\.body/.test(
          source
        );
      expect(
        sendsOnReply || returnsIdempotentResult,
        `${file} calls the gate but never honours a denial`
      ).toBe(true);
    }
  );

  it('gates every endpoint it claims to gate, and claims every endpoint it gates', () => {
    const declared = new Set(GATED_ENDPOINTS.map((e) => e.endpoint));

    const wired = new Set<string>();
    for (const file of new Set(GATED_ENDPOINTS.map((e) => e.file))) {
      const source = readRoute(file);
      for (const match of source.matchAll(
        /evaluateOrchestrationGate\(\{[\s\S]{0,400}?endpoint:\s*'([^']+)'/g
      )) {
        wired.add(match[1]!);
      }
    }

    expect([...wired].sort()).toEqual([...declared].sort());
  });

  it('pins EVERY route file that can reach a provider, directly or one import away', () => {
    const found = routeFilesReachingProviders();
    const pinned = ROUTE_FILES_REACHING_PROVIDERS.map((e) => e.file).sort();

    // A new route that runs inference — or that imports a service which does —
    // must be either gated (and added to GATED_ENDPOINTS) or consciously listed
    // above with a reason. Silence is not an option: silence is exactly how the
    // original hole opened, and how it stayed open.
    expect(found).toEqual(pinned);
  });

  it('pins the admission class of each of those route files', () => {
    for (const entry of ROUTE_FILES_REACHING_PROVIDERS) {
      const source = readRoute(entry.file);
      expect(source.length, `${entry.file} not found under routes/`).toBeGreaterThan(0);
      const callsSharedGate = source.includes('evaluateOrchestrationGate');
      const usesPaidGuard = source.includes('paidRouteGuard(');
      switch (entry.admission) {
        case 'shared-gate':
          expect(callsSharedGate, `${entry.file} must call evaluateOrchestrationGate`).toBe(true);
          break;
        case 'paid-guard':
          expect(usesPaidGuard, `${entry.file} must register its paid routes with paidRouteGuard`).toBe(
            true
          );
          break;
        case 'own-admission':
          expect(source.includes('gateChatRequest'), `${entry.file} lost its own wallet gate`).toBe(
            true
          );
          break;
        case 'admitted-by-caller': {
          // Registers nothing itself, and its caller (chat-routes.ts) keeps the
          // admission and calls it only after the wallet gate.
          expect(source, `${entry.file} must not register routes`).not.toMatch(
            /\.(post|get|put|patch|delete|route)\(\s*['"]\//
          );
          const caller = readRoute('chat/chat-routes.ts');
          const gateAt = caller.indexOf('await gateChatRequest(');
          const callAt = caller.indexOf('return handleStreamingRequest(');
          expect(gateAt, 'chat-routes.ts lost its wallet gate').toBeGreaterThan(-1);
          expect(callAt, `${entry.file} is called before the wallet gate`).toBeGreaterThan(gateAt);
          break;
        }
        case 'exempt':
          expect(entry.note.length, `${entry.file} is exempt without a reason`).toBeGreaterThan(20);
          break;
      }
    }
  });

  it('has no known gap: every paid entrypoint goes through the single admission point', () => {
    // S0-04 acceptance: the exception list is empty.
    expect(KNOWN_GAPS).toEqual([]);
    const unadmitted = ROUTE_FILES_REACHING_PROVIDERS.filter(
      (entry) => entry.admission === 'exempt'
    ).map((entry) => entry.file);
    // The only exemptions are introspection and an admin-only plugin scope.
    expect(unadmitted.sort()).toEqual(['orchestration/orchestration-routes.ts', 'tools/tools-routes.ts']);
  });

  it('pins EVERY execution module outside routes/ (the indirect class)', () => {
    const found: string[] = [];
    for (const dir of SCANNED_NON_ROUTE_DIRS) {
      const abs = path.join(SRC_DIR, dir);
      if (!existsSync(abs)) continue;
      for (const rel of listSourceFiles(abs)) {
        const key = `${dir}/${rel}`;
        if (executes(key)) found.push(key);
      }
    }

    // Asserted EXACTLY, not just "these are ungated". The previous version only
    // checked that the listed files lacked a gate, which meant a NEW indirect
    // entrypoint could never make the list grow — the comment claiming the gap
    // "cannot grow silently" was not true of the code beneath it.
    expect(found.sort()).toEqual([...PINNED_NON_ROUTE_EXECUTION_MODULES].sort());
  });

  it('pins the queue-hop routes the import scan cannot see, and their admission', () => {
    const visible = new Set(routeFilesReachingProviders());
    for (const entry of KNOWN_VIA_QUEUE) {
      const source = readRoute(entry.file);
      expect(source.length, `${entry.file} not found under routes/`).toBeGreaterThan(0);
      expect(
        visible.has(entry.file),
        `${entry.file} is now reachable by import — move it into ROUTE_FILES_REACHING_PROVIDERS`
      ).toBe(false);
      if (entry.admission === 'paid-guard') {
        expect(source.includes('paidRouteGuard('), `${entry.file} lost its paid guard`).toBe(true);
      }
    }
  });

  it.each(QUEUE_WORKER_SETTLEMENT)(
    '$file settles or releases the hold the route reserved',
    ({ file, mustContain }) => {
      const source = SOURCES.get(file) ?? '';
      expect(source.length, `${file} not found`).toBeGreaterThan(0);
      for (const needle of mustContain) {
        expect(source.includes(needle), `${file} no longer contains ${needle}`).toBe(true);
      }
    }
  );
});

/**
 * THE INVENTORY OF EXPENSIVE ENDPOINTS. Each one is registered, carries a
 * `paidRouteGuard` for exactly its path, and has the guard's hooks wired. Because
 * the guard set must EQUAL this list, a new expensive route cannot ship without
 * the guard, and a guard cannot be dropped without this file noticing.
 */
const GUARD_DECLARATION =
  /const\s+(\w+)\s*=\s*paidRouteGuard\(\{\s*endpoint:\s*'([^']+)'/g;
const REGISTRATION = /server\.(post|put|patch|delete)\s*(?:<[\s\S]*?>)?\s*\(\s*'([^']+)'/g;

export function guardDeclarations(source: string): Array<{ variable: string; endpoint: string }> {
  return [...source.matchAll(GUARD_DECLARATION)].map((m) => ({
    variable: m[1]!,
    endpoint: m[2]!,
  }));
}

export function stateChangingRegistrations(source: string): Array<{ method: string; path: string }> {
  return [...source.matchAll(REGISTRATION)].map((m) => ({ method: m[1]!, path: m[2]! }));
}

/**
 * Route source with whole-line comments removed but block comments left alone.
 * `stripComments` also removes `/* ... *\/` spans, and a glob such as `'/v1/x/*'`
 * inside a string would open one that swallows real code up to the next `*\/`;
 * the wiring checks below must never be blinded that way.
 */
function readRouteCode(relPath: string): string {
  const file = path.join(ROUTES_DIR, relPath);
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'));
    })
    .join('\n');
}

describe('paid endpoint inventory', () => {
  it.each(PAID_ENDPOINTS)('$method $path in $file is registered with a wired paid guard', ({
    file,
    path: routePath,
  }) => {
    const source = readRouteCode(file);
    expect(source.length, `${file} not found under routes/`).toBeGreaterThan(0);

    expect(
      stateChangingRegistrations(source).some((r) => r.path === routePath),
      `${file} no longer registers ${routePath}`
    ).toBe(true);

    const declaration = guardDeclarations(source).find((d) => d.endpoint === routePath);
    expect(declaration, `${routePath} has no paidRouteGuard({ endpoint: '${routePath}' })`).toBeDefined();

    const guard = declaration!.variable;
    // Admission is wired either as a preHandler (body known up front) or from the
    // handler (`admit`, multipart / resolved-definition routes); never both missing.
    expect(
      source.includes(`${guard}.preHandler`) || source.includes(`${guard}.admit(`),
      `${routePath}: the guard is declared but neither ${guard}.preHandler nor ${guard}.admit( is used`
    ).toBe(true);
    // The safety net that bills a success nobody settled and releases a failure.
    expect(
      source.includes(`onResponse: ${guard}.onResponse`),
      `${routePath}: onResponse: ${guard}.onResponse is not wired`
    ).toBe(true);
  });

  it('the set of paid guards in routes/ equals the inventory', () => {
    const declared: string[] = [];
    for (const rel of SOURCES.keys()) {
      if (!rel.startsWith('routes/')) continue;
      for (const { endpoint } of guardDeclarations(readRouteCode(rel.slice('routes/'.length)))) {
        declared.push(endpoint);
      }
    }
    expect(declared.sort()).toEqual(PAID_ENDPOINTS.map((e) => e.path).sort());
  });

  it('a dedicated paid file has no unguarded state-changing route', () => {
    const allowed = new Set(
      FREE_REGISTRATIONS_IN_DEDICATED_FILES.map((e) => `${e.file}::${e.path}`)
    );
    const guarded = new Set(PAID_ENDPOINTS.map((e) => `${e.file}::${e.path}`));
    const unguarded: string[] = [];
    for (const file of DEDICATED_PAID_FILES) {
      for (const { method, path: routePath } of stateChangingRegistrations(readRouteCode(file))) {
        const key = `${file}::${routePath}`;
        if (!guarded.has(key) && !allowed.has(key)) unguarded.push(`${method.toUpperCase()} ${routePath} (${file})`);
      }
    }
    expect(unguarded).toEqual([]);
  });

  it('the realtime socket admits, caps and settles through the session billing module', () => {
    const source = readRouteCode('realtime/realtime-routes.ts');
    for (const needle of [
      'createRealtimeSessionBilling(',
      'billing.ensureAdmitted(',
      'billing.markUpstreamLive(',
      'billing.close()',
    ]) {
      expect(source.includes(needle), `realtime-routes.ts lost ${needle}`).toBe(true);
    }
  });

  it('every guard is exercised with a tenant requirement: no route can be admitted without an organization', () => {
    const admission = SOURCES.get('services/paid-route-admission.ts') ?? '';
    expect(admission).toContain("'tenant_context_required'");
    expect(admission).toMatch(/if \(!input\.organizationId\)/);
  });
});

describe('paid-endpoint-inventory-selftest', () => {
  it('finds guard declarations and state-changing registrations', () => {
    const synthetic = `
      const paidX = paidRouteGuard({
        endpoint: '/v1/zz/x',
        family: 'images',
      });
      server.post<{ Body: Foo }>(
        '/v1/zz/x',
        { onResponse: paidX.onResponse },
        handler
      );
      server.get('/v1/zz/read', handler);
      server.delete('/v1/zz/x/:id', handler);
    `;
    expect(guardDeclarations(synthetic)).toEqual([{ variable: 'paidX', endpoint: '/v1/zz/x' }]);
    expect(stateChangingRegistrations(synthetic)).toEqual([
      { method: 'post', path: '/v1/zz/x' },
      { method: 'delete', path: '/v1/zz/x/:id' },
    ]);
  });

  it('would flag a new unguarded POST in a dedicated file', () => {
    const synthetic = `
      server.post('/v1/videos/generations', {}, h);
      server.post('/v1/videos/brand-new-expensive-thing', {}, h);
    `;
    const guarded = new Set(['/v1/videos/generations']);
    const unguarded = stateChangingRegistrations(synthetic)
      .map((r) => r.path)
      .filter((p) => !guarded.has(p));
    expect(unguarded).toEqual(['/v1/videos/brand-new-expensive-thing']);
  });
});

/**
 * The scanner scanning itself. Every case here is a real shape that the previous
 * substring-based matcher missed; if any of these stops matching, the pin above
 * has silently become decorative again.
 */
describe('orchestration-gate-inventory-selftest', () => {
  it('detects a new ungated route that renames the engine local', () => {
    const synthetic = `
      import { getOrchestrationEngine } from '@/core/orchestration/orchestration-engine';
      server.post('/v1/zztemp/run', async (request, reply) => {
        const orchestrator = getOrchestrationEngine();
        const result = await orchestrator.execute(chatRequest, orgId, userId);
        return reply.send(result);
      });
    `;
    expect(matchedExecutionPrimitives(synthetic)).toContain('getOrchestrationEngine');
  });

  it('detects the capitalised call form the old substring list missed', () => {
    // `pdf-service.ts` literally contains this and scored zero against
    // `engine.execute`, because of the capital E in `…Engine.execute`.
    expect(matchedExecutionPrimitives('await orchestrationEngine.execute(req, org, user);')).toEqual(
      expect.arrayContaining(['<anything>Engine.execute('])
    );
  });

  it('detects raw provider-adapter calls that bypass the engine entirely', () => {
    expect(
      matchedExecutionPrimitives('const r = await result.adapter.chatCompletion({ model });')
    ).toEqual(expect.arrayContaining(['adapter.<modality>']));
    expect(matchedExecutionPrimitives('await adapter.videoGenerate(model, req);')).toEqual(
      expect.arrayContaining(['adapter.<modality>'])
    );
    // `narrowAs<…>(adapter).moderate` — the moderations service's shape. No
    // call parens, so only the reference form can catch it.
    expect(matchedExecutionPrimitives('const moderate = narrowAs<X>(adapter).moderate;')).toEqual(
      expect.arrayContaining(['adapter.<modality>'])
    );
  });

  it('detects a raw provider call whose local is NOT named `adapter`', () => {
    // The evasion the `adapter`-anchored pattern used to wave through. Nothing
    // else in this source is a primitive token, so the call form is the only
    // thing that can catch it.
    const synthetic = `
      import { getProviderAdapter } from '@/providers/provider-registry';
      server.post('/v1/zzprobe/run', async (request, reply) => {
        const client = getProviderAdapter(request.body.provider);
        const result = await client.chatCompletion(request.body);
        return reply.send(result);
      });
    `;
    expect(matchedExecutionPrimitives(synthetic)).toEqual(['<anything>.<modality>(']);

    // The live regression this fix surfaced: `providerAdapter` — capital `A`,
    // so `\badapter` never matched it.
    expect(
      matchedExecutionPrimitives('const response = await providerAdapter.chatCompletion(req);')
    ).toEqual(expect.arrayContaining(['<anything>.<modality>(']));
    expect(executes('services/model-capability-validator.ts')).toBe(true);
  });

  it('does NOT count adapter self-delegation or a plain property read', () => {
    // An adapter implementation calling itself is the adapter, not a door to
    // one. Counting these pins every file under `providers/**`.
    expect(matchedExecutionPrimitives('const r = await this.chatCompletion({ model });')).toEqual(
      []
    );
    expect(matchedExecutionPrimitives('return super.chatCompletion(request);')).toEqual([]);
    // `semantic-cache.ts:413` — a capability flag being copied, not a call.
    expect(matchedExecutionPrimitives('const key = { webSearch: request.webSearch };')).toEqual([]);
    expect(matchedExecutionPrimitives('const cfg = { moderate: true, webSearch: false };')).toEqual(
      []
    );
  });

  it('does NOT count a primitive that only appears in a comment', () => {
    const commentOnly = `
      /**
       * Downstream this becomes engine.execute(chatRequest, orgId, userId).
       */
      // getOrchestrationEngine is not called here.
      export const NOTES = 1;
    `;
    expect(matchedExecutionPrimitives(commentOnly)).toEqual([]);
  });

  it('finds the real files the old matcher missed', () => {
    // Regression anchors on live source, not synthetic strings.
    expect(executes('services/pdf-service.ts')).toBe(true);
    expect(executes('workers/thread-run-worker.ts')).toBe(true);
    expect(executes('core/agentic/agentic-workflow-engine.ts')).toBe(true);
    expect(executes('services/moderations-orchestration-service.ts')).toBe(true);
  });
});
