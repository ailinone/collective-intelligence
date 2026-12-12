// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * single-model-stream.ts — the single-model streaming execution: plan one model, build the live
 * fallback chain, stream the provider's chunks to the client through a sink, and fail over.
 *
 * This was the "fast path" inside the chat route (`POST /v1/chat/completions`
 * with `stream: true` and no collective strategy), the most-used billed
 * surface. It lives with the engine now: `OrchestrationEngine.executeStream`
 * runs it when the caller hands a streaming sink for a `single`/`auto`
 * request, so the route no longer talks to provider adapters itself.
 *
 * Transport is a {@link ChatStreamSink} (SSE frames, comments, [DONE]); the
 * cross-cutting cares (hold and debit, anonymous audit, output moderation,
 * client disconnect, end-user memory) are the request's
 * {@link ChatExecutionEnvelope}, shared with the other chat paths.
 */
import type { Logger } from 'pino';
import type { ChatRequest, ChatResponse, ExecutionStrategyName, Model } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import type { StreamingExecutionPlan } from '@/core/orchestration/orchestration-engine';
import {
  requestRequiresFunctionCalling,
  explicitlyLacksFunctionCalling,
} from '@/core/orchestration/function-calling-guard';
import { isDeadCandidateProvider } from '@/core/orchestration/dead-candidate-skip';
import {
  NoFallbackCandidateError,
  FallbackExhaustedError,
} from '@/core/orchestration/execute-with-fallback';
import {
  StrictModelError,
  assertPlanHonoursPin,
  isStrictModelRequest,
} from '@/core/orchestration/strict-model';
import { getRequestLogger } from '@/services/request-logger';
import { buildSingleStreamTrace, isContentCaptureEnabled } from '@/services/systems-trace';
import { getProviderRegistry } from '@/providers/provider-registry';
import { getFailoverService } from '@/services/provider-failover-service';
import { getUserSpecifiedModelFlag } from '@/types/chat-request-extended';
import {
  StreamUsageMeter,
  isDiscardedAttemptBillingEnabled,
  isSingleStreamUsageEstimateEnabled,
} from '@/services/chat-stream-settlement';
import type {
  ChatExecutionEnvelope,
  ClientDisconnectSignal,
} from '@/services/chat-execution-envelope';
import { StreamHandler } from '@/utils/sse';
import { ApplicationError, ContextWindowExceededError } from '@/utils/custom-errors';
import { config } from '@/config';
import {
  recordChatStreamStarted,
  recordChatStreamUsageMissing,
  recordSingleStreamFirstChunk,
  recordSingleStreamOutcome,
  streamingTimeToFirstByte,
  type SingleStreamOutcome,
} from '@/observability/ci-metrics';
import type { SingleStreamExecutionPath } from './single-stream-rollout';
import { computeDynamicFirstChunkTimeoutMs } from './first-chunk-timeout';
import { raceFirstChunk } from './first-chunk-hedge';
import { estimateStreamCostUsd } from './catalog-cost-estimate';
import type { ChatStreamSink } from './stream-sink';

/**
 * Did a completed single-model streaming attempt actually deliver something
 * a caller could use — real assistant content, or a tool call?
 *
 * EMPTY-STREAM GUARD (2026-09-06 incident, ci-api production): a provider
 * stream that never throws but also never yields content or a tool call was
 * being recorded as a hub SUCCESS in the streaming loop below. Because
 * `isRouteHot()` only compares `lastSuccessAt` to `lastFailureAt`, that false
 * success kept a degenerate route "hot", so the hot-first candidate reorder
 * put the SAME broken route back at the front of the chain for every
 * subsequent `model=auto` request — reproduced live across four consecutive
 * user messages (a retry of a plain question, then unrelated image- and
 * video-generation prompts) that all surfaced the same empty/garbled output
 * from the same provider+model. Extracted as a pure predicate so the guard
 * can be unit-tested directly instead of only through a source-grep.
 */
export function hasMeaningfulStreamedOutput(
  totalContentLength: number,
  sawToolCalls: boolean
): boolean {
  return totalContentLength > 0 || sawToolCalls;
}

/**
 * Classifies WHY the tools-required streaming fallback chain emptied
 * (`candidates.length === 0` after the primary was demoted and every
 * resolved fallback was rejected), so the caller can fail closed with a
 * correctly-classified error instead of silently re-executing the
 * already-rejected primary.
 *
 * FAIL-CLOSED FIX (2026-09-08, mirrors acc0efee's hard-capability
 * fail-closed pattern): the escape hatch this replaces silently re-pushed
 * `plan.model` — the SAME primary this code had just proven, moments
 * earlier, to explicitly lack `function_calling` — with only a `warn` log.
 * A tools-bearing request would then be served by a model that can only
 * emit prose, and the calling IDE/agent either hangs waiting for a
 * `tool_call` that never arrives or mis-parses the response — exactly the
 * "registry resolution divergence" failure class (2026-08-20 incident) the
 * surrounding re-validation exists to prevent, reintroduced by its own
 * designed-in escape hatch.
 *
 * Two distinct outcomes (mirrors the `NoFallbackCandidateError` /
 * `FallbackExhaustedError` split already used by `executeWithFallback` for
 * embeddings/audio/images/rerank):
 *   - 'unsatisfiable': at least one candidate was rejected because the
 *     REGISTRY-resolved model explicitly lacks `function_calling` (or there
 *     were no fallback candidates to examine at all) — the capability
 *     genuinely cannot be satisfied for this request right now, independent
 *     of provider health.
 *   - 'exhausted': every rejection was instead "provider currently dead"
 *     (open circuit / no credits) — function-calling-capable candidates
 *     exist, they are just all transiently unreachable, which is a
 *     retryable outage rather than an unsatisfiable requirement.
 *
 * Extracted as a pure function so the classification can be unit-tested
 * directly instead of only through a source-grep (same rationale as
 * `hasMeaningfulStreamedOutput` above).
 */
export function classifyEmptyToolsFallbackChain(
  skippedNoFunctionCalling: number,
  fallbackModelCount: number
): 'unsatisfiable' | 'exhausted' {
  return skippedNoFunctionCalling > 0 || fallbackModelCount === 0 ? 'unsatisfiable' : 'exhausted';
}

/** What the single-model stream needs from the engine. */
export interface SingleModelStreamPlanner {
  createStreamingPlan(
    request: ChatRequest,
    organizationId: string,
    userId: string | undefined,
    requestId: string
  ): Promise<StreamingExecutionPlan>;
}

export interface SingleModelStreamInput {
  planner: SingleModelStreamPlanner;
  chatRequest: ChatRequest;
  organizationId: string;
  userId: string | undefined;
  requestId: string;
  requestLog: Logger;
  /** The request's execution envelope (path `single`). */
  envelope: ChatExecutionEnvelope;
  /** The client-disconnect signal the envelope was built with. */
  disconnectGuard: ClientDisconnectSignal;
  sink: ChatStreamSink;
  /** Caller identity for the request log rows. */
  identity: { apiKeyId?: string; ipAddress?: string };
  correlationId: () => string | undefined;
  /** The strategy string the client sent ('' when none). */
  requestedStrategy: string;
  /** The canonical strategy it resolves to (bounded metric label). */
  resolvedExecutionStrategy: ExecutionStrategyName | undefined;
  /** When the request started (TTFB and durations are measured from here). */
  startTime: number;
  /** Which entry runs the stream (rollout metrics label). Defaults to `route`. */
  executionPath?: SingleStreamExecutionPath;
}

export async function runSingleModelStream(input: SingleModelStreamInput): Promise<void> {
  const {
    planner,
    chatRequest,
    organizationId,
    userId,
    requestId,
    requestLog,
    envelope,
    disconnectGuard,
    sink,
    identity,
    correlationId,
    requestedStrategy,
    resolvedExecutionStrategy,
    startTime,
  } = input;
  const executionPath = input.executionPath ?? 'route';
  const recordOutcome = (outcome: SingleStreamOutcome): void =>
    recordSingleStreamOutcome({
      executionPath,
      outcome,
      deliveredChars: envelope.meter.deliveredChars,
    });
  // Candidates that streamed to the client and then failed over (R1-02).
  const discardedAttempts: StreamUsageMeter[] = [];
  const withDiscardedAttempts = (
    usage: { promptTokens: number; completionTokens: number } | undefined
  ): { promptTokens: number; completionTokens: number } | undefined => {
    if (!isDiscardedAttemptBillingEnabled() || discardedAttempts.length === 0) return usage;
    return discardedAttempts.reduce((total, meter) => {
      const discarded = meter.billableUsage(chatRequest);
      return {
        promptTokens: total.promptTokens + discarded.promptTokens,
        completionTokens: total.completionTokens + discarded.completionTokens,
      };
    }, usage ?? { promptTokens: 0, completionTokens: 0 });
  };
  const requestLogger = getRequestLogger();
  const streamHandler = new StreamHandler();
  const providerRegistry = getProviderRegistry();
  const failoverService = getFailoverService();

  // Track all attempts for comprehensive error logging
  const allAttempts: Array<{
    attempt: number;
    provider: string;
    model: string;
    success: boolean;
    error?: string;
    errorCode?: string;
    errorType?: string;
    latencyMs: number;
  }> = [];

  // One-shot wake-up so the chunk races below can notice the disconnect
  // immediately instead of waiting for the next provider chunk (which may
  // never come — a stalled provider plus a dead client is exactly the
  // combination this guard exists for). Resolves to `null`, a sentinel the
  // race consumers discriminate against IteratorResult.
  let abortRaceResolve: (() => void) | undefined;
  const abortRace: Promise<null> = new Promise((resolve) => {
    abortRaceResolve = () => resolve(null);
  });
  disconnectGuard.signal.addEventListener('abort', () => abortRaceResolve?.(), { once: true });

  try {
    requestLog.info('Starting SSE streaming');
    recordChatStreamStarted({ path: 'single', strategy: resolvedExecutionStrategy });
    sink.open();

    const plan = await planner.createStreamingPlan(
      chatRequest,
      organizationId,
      userId,
      requestId
    );
    assertPlanHonoursPin(chatRequest, plan.model);

    // Extract required capabilities from request
    const requiredCapabilities: string[] = ['streaming'];
    const toolsRequired = requestRequiresFunctionCalling(chatRequest.tools);
    if (toolsRequired) {
      requiredCapabilities.push('function_calling', 'tool_use');
    }

    // Select ALL capable fallback models (no artificial limit)
    const fallbackModels = isStrictModelRequest(chatRequest)
      ? []
      : await failoverService.selectFallbackOptions(
          plan.context.models,
          plan.model,
          plan.context.budget,
          plan.context.qualityTarget,
          {
            requireCapabilities: requiredCapabilities,
            // No maxFallbacks limit - try ALL capable models
          }
        );

    requestLog.info(
      {
        primaryModel: plan.model.id,
        primaryProvider: plan.model.provider,
        fallbackCount: fallbackModels.length,
        requiredCapabilities,
      },
      'Model selection complete - no artificial fallback limit'
    );

    const candidates: Array<{ model: Model; adapter: ProviderAdapter; request: ChatRequest }> = [];
    const seenModels = new Set<string>();

    const pushCandidate = (model: Model, adapter: ProviderAdapter, baseRequest: ChatRequest) => {
      if (seenModels.has(model.id)) {
        return;
      }
      seenModels.add(model.id);
      candidates.push({
        model,
        adapter,
        request: {
          ...baseRequest,
          model: model.id,
          stream: true,
        },
      });
    };

    // FUNCTION-CALLING RE-VALIDATION (2026-08-20 incident, request
    // 91YJ-kZPPLHjodsSSKLkz): the capability filter above runs on CATALOG/DB
    // rows, but the model actually executed is the one RESOLVED from the
    // provider registry — and the two can diverge (stale vendor listing,
    // different provider variant). The incident had 4 consecutive attempts
    // on registry models whose capabilities were
    // ["chat","text_generation","streaming"] (no function_calling) for a
    // tools request. So for tools requests we re-validate the RESOLVED model,
    // both for the PRIMARY and for fallback candidates. Conservative
    // semantics: reject only when capabilities are explicitly declared AND
    // lack function_calling (unknown metadata passes — see
    // function-calling-guard.ts). Never empties the chain: if every
    // candidate is rejected we fall back to today's behavior (primary as
    // last resort).
    let primaryPushed = false;
    if (!toolsRequired) {
      pushCandidate(plan.model, plan.adapter, plan.request);
      primaryPushed = true;
    } else {
      const resolvedPrimary = await providerRegistry.findModel(plan.model.id);
      const primaryModel = resolvedPrimary?.model ?? plan.model;
      if (explicitlyLacksFunctionCalling(primaryModel)) {
        requestLog.warn(
          {
            primaryModel: plan.model.id,
            resolvedProvider: primaryModel.provider,
            resolvedCapabilities: primaryModel.capabilities,
          },
          'Primary streaming model resolved WITHOUT function_calling for tools request — demoted from chain head'
        );
      } else {
        pushCandidate(primaryModel, resolvedPrimary?.adapter ?? plan.adapter, plan.request);
        primaryPushed = true;
      }
    }

    // Bound how many fallback candidates we RESOLVE up front. selectFallbackOptions
    // returns EVERY capable model ("no artificial limit") — in prod that is ~5000+
    // — and resolving each via `await providerRegistry.findModel()` SERIALLY before
    // the first stream attempt blocked the whole request for ~100s (firstByte never
    // arrived → the client aborted at its timeout). A streaming fallback CHAIN only
    // ever needs a handful: if the primary + N fallbacks all fail, the request is
    // doomed regardless. Env-tunable; not a model pin (it caps the chain length,
    // selection order is unchanged and fully dynamic).
    //
    // DEAD-CANDIDATE SKIP (2026-08-19): selectFallbackOptions ranks purely by
    // quality/cost/context — dead providers (open circuit breaker, exhausted
    // balance, invalid credentials) are usually the CHEAPEST, so they dominated
    // the top of the list and the whole capped chain could be dead providers,
    // failing the request without ever reaching a healthy one (live incident:
    // 9/9 attempts = alibaba access-denied / nanogpt+gmi no-balance / phala 401 /
    // openrouter model-404 → "Upstream provider error while streaming"). Skipped
    // candidates do NOT count toward the cap: we keep walking the ranked list
    // until maxStreamFallbacks LIVE candidates are resolved. Providers whose
    // circuit is HALF_OPEN are also skipped — a permanently-dead provider
    // oscillates OPEN→HALF_OPEN→OPEN forever (RC-3 lesson).
    // TOOLS-REQUIRED HEADROOM (2026-09-07 incident, requests i7fTRLVuNSY0ezeixeM3A
    // / 5zMk-k8bZ5hBCSwVwUAwG / edAGdf-ei9h1pYFvzyqE_): a request that carries
    // `tools` draws from a MUCH thinner, more provider-correlated eligible pool
    // than the flat cap was sized for — both real incident requests needed to
    // examine 324 ranked fallback candidates (237-238 rejected for lacking
    // function_calling, 33-78 already dead) just to fill a 9-slot chain, out of
    // 1479 total fallback options returned by selectFallbackOptions. With a flat
    // cap of 9, a coincident multi-provider outage window (billing exhaustion on
    // 3+ hubs, one bad API key, one Cloudflare IP-ban, one buggy tool-call JSON
    // encoder) exhausted every slot even though ~1150 further, likely-healthy
    // candidates sat unexamined below the cap. Give tools-required requests a
    // deeper cap — safe now that resolution below is parallelized instead of
    // serial (see FALLBACK_RESOLVE_CONCURRENCY). Env-tunable, not a model pin:
    // still the same dynamic ranked list, just walked deeper.
    const maxStreamFallbacks = toolsRequired
      ? Number(process.env.STREAMING_MAX_FALLBACKS_TOOLS ?? 20)
      : Number(process.env.STREAMING_MAX_FALLBACKS ?? 8);
    // PROVIDER DIVERSITY CAP (2026-08-21, request k0QPvOU6tetSXz9gOJU-k): the
    // ranked list clustered 5 of 9 chain slots on ONE provider (alibaba ×5);
    // when that provider died on attempt 1 (HTTP 400 billing), attempts 2-5
    // were guaranteed circuit-OPEN failures — 4 wasted slots while live
    // providers sat below the cap. Cap candidates per provider (selection
    // order is unchanged; excess models of a saturated provider simply yield
    // their slot to the next provider's model). Env-tunable, not a model pin.
    const maxPerProvider = Number(process.env.STREAMING_MAX_CANDIDATES_PER_PROVIDER ?? 2);
    const perProviderCount = new Map<string, number>();
    let skippedDeadCandidates = 0;
    let skippedNoFunctionCalling = 0;
    const isDeadCandidate = (adapterProvider: string, model: Model): boolean => {
      // Shared selection-time gate (dead-candidate-skip.ts) — same
      // PROVEN_BAD_STATES + OPEN/HALF_OPEN circuit semantics, now also applied
      // to the collective-strategy eligible pool in base-strategy.
      if (isDeadCandidateProvider(adapterProvider, model.id)) return true;
      if ((model as Model & { balanceStatus?: string }).balanceStatus === 'no-credits') return true;
      return false;
    };
    // PARALLEL RESOLUTION (2026-09-07 incident, same requests as above):
    // `providerRegistry.findModel()` is NOT free — it does real I/O (catalog +
    // operability lookups) averaging ~60ms/call in production. Resolving the
    // ranked list SERIALLY (one `await` per candidate, as this loop used to)
    // meant that whenever a request needed to walk deep into the list to find
    // enough live/qualifying candidates, the WHOLE cost landed on the request
    // before even the first streaming attempt started: the 5zM request above
    // spent ~19.9s of its 26.5s total duration just resolving 324 candidates
    // BEFORE the first byte was ever attempted. Resolving in bounded-concurrency
    // batches (order-preserving — results are still applied in ranked-list
    // order, so selection semantics are unchanged) cuts that wall-clock cost by
    // roughly the concurrency factor, which is what makes raising the
    // tools-required cap above safe rather than a straight latency trade.
    const FALLBACK_RESOLVE_CONCURRENCY = Number(
      process.env.STREAMING_FALLBACK_RESOLVE_CONCURRENCY ?? 10
    );
    for (
      let batchStart = 0;
      batchStart < fallbackModels.length && candidates.length <= maxStreamFallbacks;
      batchStart += FALLBACK_RESOLVE_CONCURRENCY
    ) {
      const batch = fallbackModels.slice(batchStart, batchStart + FALLBACK_RESOLVE_CONCURRENCY);
      const resolvedBatch = await Promise.all(
        batch.map((fallback) => providerRegistry.findModel(fallback.id))
      );
      for (const result of resolvedBatch) {
        if (candidates.length > maxStreamFallbacks) break;
        if (!result) continue;
        const adapterProvider = result.adapter.getName() || result.model.provider;
        // Tools requests: re-validate the RESOLVED registry model (see
        // FUNCTION-CALLING RE-VALIDATION note above). Skipped candidates do
        // not count toward the cap — we keep walking the ranked list.
        if (toolsRequired && explicitlyLacksFunctionCalling(result.model)) {
          skippedNoFunctionCalling += 1;
          continue;
        }
        // Keep the primary (already pushed) — only gate FALLBACK candidates, and
        // never let the skip empty the chain entirely.
        if (
          (primaryPushed || candidates.length > 0) &&
          isDeadCandidate(adapterProvider, result.model)
        ) {
          skippedDeadCandidates += 1;
          continue;
        }
        const providerCount = perProviderCount.get(adapterProvider) ?? 0;
        if (providerCount >= maxPerProvider) {
          continue;
        }
        perProviderCount.set(adapterProvider, providerCount + 1);
        pushCandidate(result.model, result.adapter, plan.request);
      }
    }
    if (skippedNoFunctionCalling > 0) {
      requestLog.warn(
        { skippedNoFunctionCalling, liveCandidates: candidates.length },
        'Skipped fallback candidates that explicitly lack function_calling for tools request'
      );
    }
    if (skippedDeadCandidates > 0) {
      requestLog.info(
        { skippedDeadCandidates, liveCandidates: candidates.length },
        'Skipped dead fallback candidates (open circuit / no credits / proven bad)'
      );
    }

    if (candidates.length === 0) {
      if (toolsRequired) {
        // FAIL CLOSED (2026-09-08 fix, mirrors acc0efee's hard-capability
        // fail-closed pattern): this branch is only reachable when
        // toolsRequired is true — the non-tools path already pushed the
        // primary unconditionally above, so candidates.length can never be
        // 0 there. Reaching here means the primary was demoted for
        // explicitly lacking function_calling AND every resolved fallback
        // was rejected too. See classifyEmptyToolsFallbackChain's doc
        // comment for why this fails closed instead of silently re-pushing
        // the already-demoted primary, and for the unsatisfiable/exhausted
        // distinction below.
        const classification = classifyEmptyToolsFallbackChain(
          skippedNoFunctionCalling,
          fallbackModels.length
        );
        requestLog.error(
          {
            primaryModel: plan.model.id,
            skippedNoFunctionCalling,
            skippedDeadCandidates,
            fallbackModelCount: fallbackModels.length,
            classification,
          },
          'No function-calling-capable live streaming candidates for tools request — failing closed instead of demoting to the already-rejected primary'
        );
        if (classification === 'unsatisfiable') {
          throw new NoFallbackCandidateError('function_calling');
        }
        throw new FallbackExhaustedError('function_calling', [
          {
            model: `${skippedDeadCandidates} function-calling-capable candidate(s)`,
            modelId: 'n/a',
            provider: 'multiple',
            status: 'failed',
            errorClass: 'provider_unavailable',
            errorMessage: 'dead (open circuit breaker / no credits) at chain-build time',
            durationMs: 0,
          },
        ]);
      }
      pushCandidate(plan.model, plan.adapter, plan.request);
    }

    // Hot-first reorder (residual-cascade fix, 2026-07-13): the hot-aware
    // ranking from e598553 (hub route states + isRouteHot) was only ever
    // applied to the buffered cross-provider retry in base-strategy.ts —
    // never to THIS chain, the most-used path. Consequence (measured): the
    // selector's #1 pick could be an unknown/cold route that accepts the
    // connection and stalls, burning the full 6s first-chunk deadline
    // before a route that is PROVEN SERVING RIGHT NOW (rank 3, e.g. kept
    // warm by the keep-warm cron) got its turn — the classic ~9s TTFT
    // spike (6s timeout + ~2s healthy TTFB). Rank convention matches
    // computeOperabilityRanks: 3=hot > 2=operable > 1=unknown >
    // 0=proven-bad. Sort is stable, so ties keep the selector's order —
    // within "all unknown" nothing changes. Rank by the EXECUTION provider
    // (adapter.getName()), not the catalog provider — same lesson as the
    // no-credits marking in base-strategy.
    // Kept outside the try so the streaming loop below can reuse the same
    // rank data to size the first-chunk timeout per candidate — a `null`
    // here (rank computation failed) makes every candidate fall back to the
    // static timeout, same as today.
    let candidateRanks: Map<(typeof candidates)[number], number> | null = null;
    try {
      const { getProviderOperabilityHub } = await import('@/core/provider-operability-hub');
      const hub = getProviderOperabilityHub();
      const PROVEN_BAD = new Set([
        'auth_failed',
        'no_credits',
        'rate_limited',
        'temporarily_unavailable',
      ]);
      const routeRank = (c: (typeof candidates)[number]): number => {
        const provider = (c.adapter.getName() || c.model.provider || '').toLowerCase();
        if (!provider) return 1;
        const st = hub.getRouteState(provider, c.model.id).operabilityState;
        if (PROVEN_BAD.has(st)) return 0;
        if (hub.isRouteHot(provider, c.model.id)) return 3;
        if (st === 'healthy' || st === 'recovering' || st === 'degraded') return 2;
        return 1;
      };
      const ranks = new Map(candidates.map((c) => [c, routeRank(c)] as const));
      candidates.sort((a, b) => (ranks.get(b) ?? 1) - (ranks.get(a) ?? 1));
      candidateRanks = ranks;
    } catch (rankError) {
      requestLog.warn(
        { error: rankError instanceof Error ? rankError.message : String(rankError) },
        'Hot-first candidate reorder failed — keeping selector order'
      );
    }

    requestLog.info(
      {
        totalCandidates: candidates.length,
        candidateList: candidates.map((c) => ({
          model: c.model.id,
          provider: c.model.provider,
        })),
      },
      'All capable models ready for fallback chain'
    );

    let lastError: unknown = null;
    // Cross-attempt abort accounting (fast-path disconnect guard): whether ANY
    // candidate managed to stream at least one chunk before the client
    // vanished — drives the `phase` field of the structured abort event, the
    // same mid_stream/before_first_chunk distinction the collective branch
    // logs (ci#751).
    let streamedAnyBytes = false;
    // Everything delivered to the client across attempts (envelope.meter) is
    // what a client disconnect is settled for.

    // ci#765 defect 1: flag carried onto every per-attempt failure log below so
    // a failing EXPLICIT-MODEL pin is distinguishable from an auto-selection
    // attempt in structured logs (prod evidence: a pinned @cf/deepseek model
    // died with no error line explaining why before the failover chain ran).
    const pinnedRequest = getUserSpecifiedModelFlag(chatRequest);

    for (let index = 0; index < candidates.length; index += 1) {
      let candidate = candidates[index];
      const attempt = index + 1;
      const attemptStart = Date.now();

      // INTER-ATTEMPT DEAD RE-CHECK (2026-08-21, request k0QPvOU6tetSXz9gOJU-k):
      // candidates are resolved UP FRONT, so a provider that dies mid-chain
      // (attempt 1 gets HTTP 402/401/400-billing → circuit opens) keeps its
      // remaining pre-resolved slots in the list and attempts 2..N fail with
      // "Circuit breaker X is OPEN" — wasted wall-clock on providers already
      // known dead, while live candidates wait below. Re-evaluate liveness
      // right before each attempt; skip (do not burn the attempt) when the
      // provider turned dead since the chain was built. Never empties the
      // chain alone: index 0 is never skipped (a chain of one dead candidate
      // still gets its attempt — same never-empty semantics as the build-time
      // skip above).
      if (
        index > 0 &&
        isDeadCandidate(candidate.adapter.getName() || candidate.model.provider, candidate.model)
      ) {
        requestLog.info(
          {
            attempt,
            provider: candidate.adapter.getName(),
            modelId: candidate.model.id,
          },
          'Candidate provider died mid-chain (circuit opened / proven bad since build) — skipping attempt'
        );
        continue;
      }
      // Fast-path disconnect guard: the client died during a previous
      // attempt's stream (or while the chain was being built). Do not open
      // another provider call for a socket nobody is reading.
      if (disconnectGuard.fired) {
        break;
      }
      let chunkCount = 0;
      let totalTokens = 0;
      let promptTokens = 0;
      let completionTokens = 0;
      let lastChunk: ChatResponse | null = null;
      let firstChunkSent = false;
      // Output text for the ailin.systems trace — accumulated ONLY when sealed
      // content capture is on (SYSTEMS_TRACE_CONTENT), and bounded.
      const traceCaptureContent = isContentCaptureEnabled();
      let traceOutputText = '';
      // EMPTY-STREAM GUARD (2026-09-06 incident): a provider stream that
      // completes without throwing but never delivers real content or a
      // tool call must not be recorded as a hub SUCCESS below — see the
      // usage site for the full incident writeup. Tracked per-candidate,
      // across every choice (not just choices[0]) so a provider that puts
      // its answer on a non-zero choice index is not misclassified.
      let totalContentLength = 0;
      let sawToolCalls = false;
      // What THIS candidate delivered (envelope.meter spans every attempt).
      const attemptMeter = new StreamUsageMeter();

      try {
        requestLog.info(
          {
            attempt,
            totalCandidates: candidates.length,
            provider: candidate.adapter.getName(),
            model: candidate.model.name,
            modelId: candidate.model.id,
            capabilities: candidate.model.capabilities,
          },
          'Streaming attempt started'
        );

        sink.comment(
          `streaming-provider attempt=${attempt}/${candidates.length} provider=${candidate.adapter.getName()} model=${candidate.model.name}`
        );

        const providerStream = streamHandler.handleProviderStream(
          candidate.adapter.chatCompletionStream(candidate.request),
          candidate.model.name
        );

        // Bound the provider stream so a STALLED provider (e.g. a HuggingFace
        // serverless cold-start that accepts the request then never emits a
        // token, or stops mid-answer without closing the SSE) cannot hang the
        // whole request with no error. A first-chunk timeout converts a pre-token
        // stall into a thrown error → the catch below falls through to the next
        // candidate (firstChunkSent is still false). An idle timeout closes a
        // mid-stream stall so the request finishes instead of hanging. Both are
        // TIMEOUTS, not model choices — env-tunable, selection stays dynamic.
        //
        // FAIL-FAST (2026-07-11): default lowered 20000ms -> 6000ms. Measured in
        // production (real benchmark, not simulated): a healthy provider's TTFB is
        // hundreds of ms to ~1-2s; the 20s default meant that whenever the
        // OPERABILITY-cache-selected primary candidate was degraded-but-not-yet-
        // marked-dead, the client sat for up to 20s before failover — this was the
        // dominant contributor to the measured p90 (~11.5s) for model=auto. 6s is
        // comfortably above any observed healthy TTFB (avoids false-positive aborts
        // on legitimately slower reasoning models) while cutting the worst-case tail
        // more than 3x.
        //
        // RELAXED (2026-08-22, request Td9Rzv...): 6s proved too tight for mid/large
        // open-weight models (arcee deepseek-v4-pro, empiriolabs mistral-small —
        // both aborted by "first-chunk timeout after 6000ms" while queueing).
        // Default raised 6000ms -> 10000ms. Env-tunable via STREAMING_FIRST_CHUNK_MS;
        // the dynamic shortening below (hot fallback waiting) still applies.
        let iterator: AsyncIterator<ChatResponse> = providerStream[Symbol.asyncIterator]();
        const staticFirstChunkTimeoutMs = Number(process.env.STREAMING_FIRST_CHUNK_MS ?? 10000);
        // Dynamic first-chunk deadline (2026-07-14) — see
        // streaming-first-chunk-timeout.ts for the rationale.
        const firstChunkTimeoutMs = computeDynamicFirstChunkTimeoutMs(
          candidates,
          index,
          candidateRanks,
          staticFirstChunkTimeoutMs,
          Number(process.env.STREAMING_FIRST_CHUNK_FALLBACK_MS ?? 1800)
        );
        const idleTimeoutMs = Number(process.env.STREAMING_IDLE_MS ?? 15000);
        if (firstChunkTimeoutMs !== staticFirstChunkTimeoutMs) {
          requestLog.debug(
            { attempt, firstChunkTimeoutMs, staticFirstChunkTimeoutMs },
            'Dynamic first-chunk timeout shortened — hot fallback candidate waiting in queue'
          );
        }
        const closeIterator = (): void => {
          try {
            const ret = iterator.return?.(undefined);
            if (ret && typeof (ret as Promise<unknown>).then === 'function') {
              (ret as Promise<unknown>).catch(() => {
                /* ignore */
              });
            }
          } catch {
            /* ignore */
          }
        };

        // First chunk under a hard deadline (rethrow on timeout → next candidate).
        // The abort sentinel races alongside: a client disconnect must end the
        // wait immediately, not on the provider's next convenience.
        // R2-14: STREAM_HEDGE_MODE=on may ask the next candidate after this route's p95 first chunk.
        let first: Awaited<ReturnType<typeof raceFirstChunk>>;
        try {
          first = await raceFirstChunk({
            candidates, index, iterator, timeoutMs: firstChunkTimeoutMs, abort: abortRace,
            open: (c) => streamHandler.handleProviderStream(c.adapter.chatCompletionStream(c.request), c.model.name)[Symbol.asyncIterator](),
            route: (c) => `${c.adapter.getName()}:${c.model.id}`,
          });
        } catch (firstErr) {
          closeIterator();
          throw firstErr;
        }
        if (first.hedged) requestLog.info({ attempt, served: candidates[index].model.id }, 'First chunk hedged: the winner takes this slot of the chain');
        candidate = candidates[index];
        iterator = first.iterator;
        let result = first.result;
        if (result === null) {
          // Client disconnected before the first chunk. Close the provider
          // stream (the cancellation channel for this path) and leave the
          // chain — the abort handler after the loop owns the response.
          requestLog.info(
            { attempt, provider: candidate.adapter.getName(), model: candidate.model.name },
            'Client disconnected before first chunk — closing provider stream'
          );
          closeIterator();
          break;
        }

        while (!result.done) {
          const chunk = result.value;
          chunkCount += 1;
          if (chunk.usage?.total_tokens) {
            totalTokens = chunk.usage.total_tokens;
          }
          // Wallet billing needs the SPLIT counts (debitChatRequest prices
          // input and output separately); total_tokens alone debited $0 on
          // this path. OpenAI-compatible streams carry the full usage object
          // on the final chunk — capture both directions when present.
          if (typeof chunk.usage?.prompt_tokens === 'number' && chunk.usage.prompt_tokens > 0) {
            promptTokens = chunk.usage.prompt_tokens;
          }
          if (
            typeof chunk.usage?.completion_tokens === 'number' &&
            chunk.usage.completion_tokens > 0
          ) {
            completionTokens = chunk.usage.completion_tokens;
          }
          lastChunk = chunk;
          if (traceCaptureContent && traceOutputText.length < 60_000) {
            const delta = chunk.choices?.[0]?.delta?.content;
            if (typeof delta === 'string') traceOutputText += delta;
          }
          if (!firstChunkSent) {
            streamingTimeToFirstByte.observe(
              { strategy: requestedStrategy || 'auto', result: 'success' },
              Date.now() - startTime
            );
          }
          if (!streamedAnyBytes) {
            // Once per request: the first byte the client received, by entry.
            recordSingleStreamFirstChunk({
              executionPath,
              result: 'success',
              elapsedMs: Date.now() - startTime,
            });
          }
          firstChunkSent = true;
          streamedAnyBytes = true;
          envelope.meter.observe(chunk);
          attemptMeter.observe(chunk);
          for (const streamedChoice of chunk.choices ?? []) {
            const streamedContent = streamedChoice.delta?.content;
            if (typeof streamedContent === 'string') {
              totalContentLength += streamedContent.length;
            }
            if (
              Array.isArray(streamedChoice.delta?.tool_calls) &&
              streamedChoice.delta.tool_calls.length > 0
            ) {
              sawToolCalls = true;
            }
          }
          // Anonymous tripwire, then the windowed output veto (ADR-029), BEFORE
          // the chunk goes on the wire. The tripwire's overlap window catches a
          // slur split across a chunk boundary ("va"|"dia"). A verdict replaces
          // the in-flight chunk with the refusal and terminates the stream
          // (iterator closed, loop broken — the sendSSEDone right after the loop
          // still runs exactly once). Text streamed BEFORE the verdict may
          // already have reached the client — accepted limitation of a
          // streaming output filter; the envelope keeps the full original text
          // for the anonymous audit row.
          envelope.noteServedModel(chunk.model);
          const verdict = await envelope.screenStreamDelta(
            chunk.choices?.[0]?.delta?.content,
            chunk.model
          );
          if (verdict) {
            chunk.choices = [
              {
                index: 0,
                delta: { content: verdict.refusal },
                finish_reason: 'stop',
              },
            ];
            sink.chunk(chunk);
            closeIterator();
            break;
          }
          sink.chunk(chunk);
          // Flush response if available
          sink.flush();
          // Subsequent chunks under an IDLE deadline.
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          let idledOut = false;
          const idleDeadline = new Promise<IteratorResult<ChatResponse, undefined>>((resolve) => {
            idleTimer = setTimeout(() => {
              idledOut = true;
              // done:true → the iterator "return" variant. Typing TReturn as
              // `undefined` makes `value` concretely undefined (not the default
              // `any` slot), so there is no double-cast AND no unsafe assignment.
              // The value is unused anyway (idledOut is checked before it is read).
              resolve({ done: true, value: undefined });
            }, idleTimeoutMs);
          });
          try {
            result = await Promise.race([iterator.next(), idleDeadline, abortRace]);
          } finally {
            if (idleTimer) clearTimeout(idleTimer);
          }
          if (result === null) {
            // Client disconnected mid-stream. Stop relaying into the dead
            // socket and tear the provider call down NOW — this is the
            // billing-stop: everything consumed past this point would be
            // usage the user never saw and (per the abort path below) never
            // pays for.
            requestLog.info(
              {
                attempt,
                provider: candidate.adapter.getName(),
                model: candidate.model.name,
                chunks: chunkCount,
              },
              'Client disconnected mid-stream — closing provider stream, aborting chain'
            );
            closeIterator();
            break;
          }
          if (idledOut) {
            requestLog.warn(
              { provider: candidate.adapter.getName(), model: candidate.model.name, idleTimeoutMs },
              'Single-stream idle past deadline — closing straggling provider stream'
            );
            closeIterator();
            break;
          }
        }

        if (disconnectGuard.fired) {
          // The loop above broke on the disconnect: no [DONE] into the dead
          // socket, and — deliberately, mirroring the collective branch's
          // ci#751 product decision — NO success accounting below (no success
          // request-log row, no hub success write, no trackChatUsage debit).
          // The abort handler after the candidate chain owns the response.
          break;
        }

        // Hub feedback — SUCCESS (2026-07-13): this streaming path — the
        // most-used one — never wrote to the operability hub, so no route it
        // served ever became "hot" (isRouteHot needs lastSuccessAt), which
        // made the hot-first candidate reorder above a permanent no-op for
        // streaming-only traffic, and the learning loop only saw the
        // buffered execute() path. Record the success so the route this
        // request just proved alive rises to #1 for the next request.
        //
        // EMPTY-STREAM GUARD (2026-09-06 incident, requests -kXgoqJ1wMeguw0,
        // wvLk_r6pxWu-, aFyPSyapYs6, U5C1zB-Fcvcx — all served by the same
        // route): a stream that never throws but also never delivers real
        // content or a tool call was still being recorded as a hub SUCCESS
        // here. Because isRouteHot() only looks at lastSuccessAt vs.
        // lastFailureAt, that false success kept a degenerate route "hot",
        // so the hot-first reorder above put it BACK at the front of the
        // candidate chain for every subsequent model=auto request — the
        // same broken route then won attempt #1 again and again, and every
        // one of four consecutive user messages (a retry, then unrelated
        // image/video-generation prompts) surfaced the same empty/garbled
        // output. Recording this as a failure (not success) demotes the
        // route out of "hot" so the next request's reorder gives a
        // healthier candidate a turn — classifyError() defaults an
        // unrecognized message like this one to 'unknown', not one of the
        // auth/credit/rate-limit states, so a single fluke does not get
        // quarantined as hard-dead the way a real 401/402 would.
        //
        // RELOCATED + EXTENDED (2026-10-31 incident, chat f32329b6): this
        // block used to run AFTER sendSSEDone() below, so an empty stream
        // was terminated with [DONE] before the guard even looked at it —
        // the client got a clean 200 with zero content and the chat UI
        // showed nothing (three silent empty turns in prod). Now evaluated
        // BEFORE sendSSEDone: with candidates remaining, emit the same
        // signalled restart the mid-stream failover uses (safe — nothing
        // was streamed to duplicate) and advance; on the LAST candidate,
        // emit the terminal no-choices/top-level-error frame ailin_chat's
        // streaming loop consumes (middleware.py: `if not choices: error =
        // data.get('error')`) — sendSSEError()'s choices-bearing frame
        // would be silently dropped there — after explicitly releasing the
        // wallet hold (this in-loop return bypasses both existing
        // settlement points; without the release the hold dangles to TTL).
        const hadMeaningfulOutput = hasMeaningfulStreamedOutput(totalContentLength, sawToolCalls);
        if (!hadMeaningfulOutput) {
          requestLog.warn(
            {
              attempt,
              provider: candidate.adapter.getName(),
              model: candidate.model.name,
              modelId: candidate.model.id,
              chunks: chunkCount,
            },
            'Streaming completed with no content and no tool calls — recording as a hub failure to prevent hot-route reinforcement'
          );
        }
        try {
          const { getProviderOperabilityHub } = await import('@/core/provider-operability-hub');
          getProviderOperabilityHub().recordRouteExecution(
            candidate.adapter.getName(),
            candidate.model.id,
            hadMeaningfulOutput,
            undefined,
            hadMeaningfulOutput ? undefined : 'empty streaming output (no content, no tool calls)'
          );
        } catch {
          /* hub unavailable — non-fatal */
        }
        if (!hadMeaningfulOutput) {
          allAttempts.push({
            attempt,
            provider: candidate.adapter.getName(),
            model: candidate.model.name,
            success: false,
            errorCode: 'empty_stream',
            errorType: 'upstream_stream_error',
            latencyMs: Date.now() - attemptStart,
          });

          if (index + 1 < candidates.length) {
            requestLog.warn(
              {
                attempt,
                totalCandidates: candidates.length,
                provider: candidate.adapter.getName(),
                model: candidate.model.name,
                chunks: chunkCount,
                nextProvider: candidates[index + 1].adapter.getName(),
                nextModel: candidates[index + 1].model.id,
              },
              'Empty stream with candidates remaining — signalling client and failing over to the next candidate'
            );
            sink.comment(
              `streaming-restart attempt=${attempt}/${candidates.length} provider=${candidate.adapter.getName()} model=${candidate.model.name} error_code=empty_stream reason=empty_stream`
            );
            sink.chunk(
              {
                id: `chatcmpl-${requestId}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: candidate.model.name,
                choices: [
                  {
                    index: 0,
                    delta: { content: '' },
                    finish_reason: null,
                    logprobs: null,
                  },
                ],
                ailin_metadata: {
                  type: 'error',
                  code: 'empty_stream',
                },
              } as ChatResponse
            );
            continue;
          }

          // Last candidate — terminal. Release the hold FIRST (in-loop
          // return never reaches the outer catch's settlement paths; no
          // debit — nothing was produced).
          await envelope.releaseHold();
          // Terminal error frame in the chat-consumable shape: NO choices
          // key, top-level error (written raw — formatSSE is typed to
          // ChatResponse and the oversized-fallback path destructures
          // .choices, which this frame deliberately has none of).
          const emptyStreamErrorFrame = {
            id: `error-${Date.now()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'error',
            error: {
              message: `All providers returned empty responses (request ${requestId}). Retry the request.`,
              code: 'empty_stream',
              type: 'upstream_stream_error',
            },
          };
          sink.rawFrame(emptyStreamErrorFrame);
          sink.done();
          envelope.recordAnonymousAudit({
            responseText: undefined,
            status: 'error',
            errorCode: 'empty_stream',
            metadata: {
              streaming: true,
              strategy: 'single-streaming',
              outputTripwire: envelope.tripwireCategory,
            },
          });
          recordOutcome('empty_stream');
          disconnectGuard.dispose();
          sink.end();
          return;
        }

        sink.done();

        // ADR-029: screen the final sub-window tail (detection + audit log
        // only — the text is already delivered, nothing to withhold).
        envelope.finishModeration();

        const durationMs = Date.now() - startTime;

        // F4 (STREAM_COST_ATTRIBUTION): the two known-false zeros in this
        // block (costUsd / totalCostOverride) are replaced TOGETHER by a
        // catalog-priced estimate so quota (usage_quotas.costUsd) and the
        // governance budget stay synchronized — see the header of
        // ./catalog-cost-estimate.ts. Flag off: byte-identical to the
        // historical zeros (conservative estimate returns 0 without
        // terminal-chunk usage or a model match).
        const streamCostAttribution = config.billing.streamCostAttribution;
        // Usage accounting (2026-11): same residual counter as the collective
        // path, by provider (the single path knows which adapter served).
        if (!(promptTokens > 0 || completionTokens > 0)) {
          recordChatStreamUsageMissing({ path: 'single', provider: candidate.adapter.getName() });
        }
        const streamCostUsd = streamCostAttribution
          ? estimateStreamCostUsd(candidates, lastChunk?.model, lastChunk?.usage)
          : 0;

        await requestLogger.logRequest({
          organizationId,
          userId,
          requestId,
          endpoint: '/v1/chat/completions',
          method: 'POST',
          apiKeyId: identity.apiKeyId,
          ipAddress: identity.ipAddress,
          strategyName: 'single-streaming',
          modelsUsed: [candidate.model.id],
          modelCount: 1,
          primaryModelId: candidate.model.id,
          durationMs,
          inputTokens: streamCostAttribution ? promptTokens : 0,
          outputTokens: streamCostAttribution ? completionTokens : 0,
          totalTokens,
          costUsd: streamCostUsd,
          status: 'success',
          metadata: {
            streaming: true,
            chunks: chunkCount,
            provider: candidate.adapter.getName(),
            fallbackAttempts: attempt - 1,
          },
          request: {
            model: candidate.model.id,
            stream: true,
            strategy: chatRequest.strategy ?? 'auto',
          },
          response: {
            id: lastChunk?.id,
            model: candidate.model.id,
            finish_reason: lastChunk?.choices?.[0]?.finish_reason ?? undefined,
          },
          // ailin.systems only (never persisted to request_logs).
          systemsTrace: buildSingleStreamTrace({
            correlationId: correlationId(),
            provider: candidate.adapter.getName(),
            modelId: candidate.model.id,
            durationMs,
            fallbackAttempts: attempt - 1,
            request: chatRequest,
            outputText: traceOutputText || undefined,
            captureContent: traceCaptureContent,
          }),
        });

        // A direction the provider did not report is estimated from the
        // request and the delivered text (the collective path's rule), so a
        // stream without usage is never settled at $0.
        // CHAT_SINGLE_STREAM_USAGE_ESTIMATE=false restores the provider-only split.
        const billedUsage = isSingleStreamUsageEstimateEnabled()
          ? attemptMeter.billableUsage(chatRequest)
          : null;
        await envelope.settleSingleStreamCompletion({
          totalTokens,
          costUsd: streamCostUsd,
          // Plus every candidate discarded after it had streamed to the client
          // (R1-02: the provider billed it and the client received it).
          tokenUsage: withDiscardedAttempts(
            billedUsage
              ? { promptTokens: billedUsage.promptTokens, completionTokens: billedUsage.completionTokens }
              : promptTokens > 0 || completionTokens > 0
                ? { promptTokens, completionTokens }
                : undefined
          ),
          model: {
            modelId: candidate.model.id,
            modelName: candidate.model.name,
            tokens: totalTokens,
          },
        });

        // Anonymous audit row (single/fast streaming path — previously
        // missing entirely; only the collective and non-streaming branches
        // persisted one). Fire-and-forget. Note the envelope keeps the FULL
        // original text even when the tripwire replaced what was streamed.
        envelope.recordAnonymousAudit({
          responseText: envelope.anonymousResponseText || undefined,
          inputTokens: 0,
          outputTokens: 0,
          status: 'success',
          metadata: {
            streaming: true,
            strategy: 'single-streaming',
            outputTripwire: envelope.tripwireCategory,
          },
        });

        requestLog.info(
          {
            attempt,
            provider: candidate.adapter.getName(),
            model: candidate.model.name,
            chunks: chunkCount,
            tokens: totalTokens,
            duration: durationMs,
          },
          'Streaming completed'
        );

        // Session affinity write (2026-09): this streaming fast
        // path is the dominant real-world path (stream:true, no explicit
        // collective strategy) and never went through the
        // strategy.recordExecution() sibling calls in
        // orchestration-engine.ts — record the model that actually served
        // this turn directly. Fire-and-forget; a missing
        // `sessionAffinityKey` (buildContext() didn't run, or ran on a
        // synthetic context) is a silent no-op.
        if (plan.context.sessionAffinityKey) {
          const { getSessionAffinityService } = await import('@/services/session-affinity-service');
          getSessionAffinityService()
            .recordOutcome({
              organizationId: plan.context.organizationId,
              identifier: plan.context.sessionAffinityKey.identifier,
              sessionKey: plan.context.sessionAffinityKey.sessionKey,
              modelId: candidate.model.id,
              provider: candidate.model.provider || candidate.adapter.getName(),
              triage: plan.context.triage,
            })
            .catch(() => {});
        }

        // Never for an answer the output veto cut (the envelope checks it).
        envelope.commitMemory();

        recordOutcome(
          envelope.outputVetoed
            ? 'output_veto'
            : envelope.tripwireCategory
              ? 'anonymous_tripwire'
              : 'completed'
        );
        disconnectGuard.dispose();
        sink.end();
        return;
      } catch (error: unknown) {
        // Fast-path disconnect guard: an exception unwinding while the guard
        // has fired is the CLIENT ABORT tearing through the adapter (e.g. the
        // stream body erroring out from the teardown), not a provider
        // failure. Exit the chain quietly — the abort handler after the loop
        // owns the response; never record a hub failure or a dead-attempt row
        // for a healthy route that merely had its client vanish.
        if (disconnectGuard.fired) {
          break;
        }
        lastError = error instanceof Error ? error : new Error(String(error));
        const attemptLatency = Date.now() - attemptStart;

        // Parse provider-specific error details
        interface ProviderError {
          message?: string;
          error?: { code?: string; type?: string; param?: string; message?: string };
          code?: string;
          type?: string;
          status?: number;
          response?: {
            data?: { error?: { code?: string; type?: string; param?: string } };
            status?: number;
          };
        }
        const errorObj: ProviderError | null =
          error && typeof error === 'object' && error !== null ? (error as ProviderError) : null;
        const errorDetails = {
          message: errorObj?.message || errorObj?.error?.message || String(error),
          code: errorObj?.error?.code || errorObj?.code || errorObj?.response?.data?.error?.code,
          type: errorObj?.error?.type || errorObj?.type || errorObj?.response?.data?.error?.type,
          param: errorObj?.error?.param || errorObj?.response?.data?.error?.param,
          status: errorObj?.status || errorObj?.response?.status,
        };

        // Record attempt for final summary
        allAttempts.push({
          attempt,
          provider: candidate.adapter.getName(),
          model: candidate.model.name,
          success: false,
          error: errorDetails.message,
          errorCode: errorDetails.code,
          errorType: errorDetails.type,
          latencyMs: attemptLatency,
        });

        requestLog.error(
          {
            attempt,
            totalCandidates: candidates.length,
            provider: candidate.adapter.getName(),
            model: candidate.model.name,
            modelId: candidate.model.id,
            latencyMs: attemptLatency,
            // ci#765 defect 1: flat errorCode + pinnedRequest so the failing
            // attempt is queryable/alertable without parsing the nested error
            // object (why did the pinned model die?).
            errorCode: errorDetails.code || errorDetails.type || 'UNKNOWN',
            pinnedRequest,
            error: {
              message: errorDetails.message,
              code: errorDetails.code,
              type: errorDetails.type,
              param: errorDetails.param,
              status: errorDetails.status,
            },
            remainingCandidates: candidates.length - attempt,
          },
          `Streaming attempt ${attempt}/${candidates.length} failed - ${errorDetails.code || 'UNKNOWN'}: ${errorDetails.message}`
        );

        // Hub feedback — FAILURE (2026-07-13, mirror of the success write
        // above): a 402/404/timeout here previously taught the hub NOTHING,
        // so the same dead/stalling candidate stayed #1 for every subsequent
        // request and the cascade repeated forever (measured: 15-19s TTFT
        // with 3 consistent runs, first candidate timing out every time).
        // recordRouteExecution classifies the status/message internally
        // (402 -> no_credits, 404 -> dead route, generic failure kills
        // hotness), sinking the route in the hot-first reorder.
        try {
          const { getProviderOperabilityHub } = await import('@/core/provider-operability-hub');
          getProviderOperabilityHub().recordRouteExecution(
            candidate.adapter.getName(),
            candidate.model.id,
            false,
            errorDetails.status,
            errorDetails.message
          );
        } catch {
          /* hub unavailable — non-fatal */
        }

        if (firstChunkSent) {
          // MID-STREAM FAILOVER (audit 2026-10-23). Previously ANY failure
          // after the first token rethrew straight to the outer handler: the
          // client got a truncated stream and every remaining live candidate
          // sat unused, even though the whole point of the pre-resolved chain
          // is to survive provider deaths. A SILENT restart would duplicate
          // tokens (the client already rendered the dead provider's partial
          // answer), so the restart is SIGNALLED, twice, with the two
          // mechanisms this codebase already uses:
          //   1. an SSE comment (`: streaming-restart ...`) — the same
          //      delimiter convention as the `: streaming-provider` /
          //      `: streaming-fallback` comments above; every SSE consumer
          //      ignores comment lines;
          //   2. a zero-delta frame carrying
          //      `ailin_metadata: { type: 'error', code:
          //      'upstream_midstream_failed' }` — the documented
          //      AilinErrorMetadata shape (types/index.ts). Zero delta means
          //      chatStream-classifying clients see an `ailin-metadata`
          //      status frame, NOT assistant text and NOT a terminal error
          //      (the terminal contract is a top-level `error` field, which
          //      this frame deliberately does not carry).
          // The next candidate then starts its fresh stream, delimited by its
          // own regular `: streaming-provider attempt=...` comment. Clients
          // that ignore the signal degrade to concatenated text (partial
          // answer + retry) — strictly better than the truncated stream they
          // got before.
          if (index + 1 < candidates.length) {
            requestLog.warn(
              {
                attempt,
                totalCandidates: candidates.length,
                provider: candidate.adapter.getName(),
                model: candidate.model.name,
                chunksSent: chunkCount,
                errorCode: errorDetails.code || 'UNKNOWN',
                nextProvider: candidates[index + 1].adapter.getName(),
                nextModel: candidates[index + 1].model.id,
              },
              'Mid-stream provider failure after first token — signalling client and failing over to the next candidate'
            );
            sink.comment(
              `streaming-restart attempt=${attempt}/${candidates.length} provider=${candidate.adapter.getName()} model=${candidate.model.name} error_code=${errorDetails.code || 'UNKNOWN'} reason=midstream_failure`
            );
            sink.chunk(
              {
                id: `chatcmpl-${requestId}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: candidate.model.name,
                choices: [
                  {
                    index: 0,
                    delta: { content: '' },
                    finish_reason: null,
                    logprobs: null,
                  },
                ],
                ailin_metadata: {
                  type: 'error',
                  code: 'upstream_midstream_failed',
                },
              } as ChatResponse
            );
            // Fall through to the next candidate — its fresh stream starts on
            // the next loop iteration. What this one delivered is still billed.
            discardedAttempts.push(attemptMeter);
            continue;
          }
          throw error;
        }

        sink.comment(
          `streaming-fallback attempt=${attempt}/${candidates.length} provider=${candidate.adapter.getName()} error_code=${errorDetails.code || 'UNKNOWN'} error_type=${errorDetails.type || 'unknown'} message=${errorDetails.message}`
        );
      }
    }

    // Client-disconnect abort (fast path, audit 2026-10-23 — mirrors the
    // collective branch): provider stream already torn down via
    // closeIterator. A disconnect after output reached the client settles the
    // reservation for what was delivered (prompt + streamed output, capped at
    // max_tokens); before the first chunk nothing was delivered and the hold
    // is released. Rollback: CHAT_STREAM_ABORT_PARTIAL_DEBIT=false. Structured
    // log feeds OPS-001, same event family as the collective branch.
    if (disconnectGuard.fired) {
      await envelope.settleClientAbort({
        streamedAny: streamedAnyBytes,
        strategy: 'single-streaming',
        metricStrategy: resolvedExecutionStrategy,
        startedAt: startTime,
      });
      recordOutcome('aborted');
      disconnectGuard.dispose();
      sink.end();
      return;
    }

    // Log comprehensive failure summary
    requestLog.error(
      {
        totalAttempts: allAttempts.length,
        totalCandidates: candidates.length,
        allAttempts: allAttempts.map((a) => ({
          attempt: a.attempt,
          provider: a.provider,
          model: a.model,
          errorCode: a.errorCode,
          errorType: a.errorType,
          latencyMs: a.latencyMs,
        })),
        uniqueErrorCodes: [...new Set(allAttempts.map((a) => a.errorCode).filter(Boolean))],
        uniqueProviders: [...new Set(allAttempts.map((a) => a.provider))],
      },
      'ALL streaming providers failed - comprehensive failure summary'
    );

    if (isStrictModelRequest(chatRequest)) {
      throw new StrictModelError('unavailable', String(chatRequest.model));
    }
    throw lastError ?? new Error(`All ${candidates.length} streaming providers failed`);
  } catch (error: unknown) {
    disconnectGuard.dispose();
    const durationMs = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    requestLog.error(
      { error: errorMessage, duration: durationMs, allAttempts },
      'Streaming failed'
    );

    // Client only ever sees a generic, request-ID-correlated message here —
    // errorObj/errorMessage (already logged above in full, including raw
    // upstream provider text) can contain vendor account/billing details
    // (e.g. "account balance is insufficient", internal transaction ids)
    // that must not be relayed to the API caller. Two deliberate exceptions,
    // both entirely our own message text (never vendor-derived, so relaying
    // verbatim is safe) and far more actionable for an agentic caller than a
    // generic "provider error" that invites a blind retry:
    //  - function-calling fail-closed errors (NoFallbackCandidateError /
    //    FallbackExhaustedError);
    //  - context-window-exceeded (2026-09 audit): detected either via our
    //    own pre-flight check (single-model-strategy.ts) throwing
    //    ContextWindowExceededError directly, or a real provider rejection
    //    whose message matches error-classification.ts's
    //    CONTEXT_EXCEEDED_KEYWORDS (this streaming path calls provider
    //    adapters directly, bypassing the strategy classes' own classified
    //    throws, so this is the only place to catch a raw provider-side
    //    rejection here) — CONTEXT_EXCEEDED_KEYWORDS never matches
    //    vendor-account/billing text, so this carve-out doesn't weaken that
    //    guarantee either.
    const isClassifiedCapabilityError =
      error instanceof NoFallbackCandidateError ||
      error instanceof FallbackExhaustedError ||
      error instanceof StrictModelError;
    const { classifyProviderError } = await import('@/core/operability');
    const isContextExceeded =
      error instanceof ContextWindowExceededError ||
      classifyProviderError(error).errorClass === 'context_exceeded';
    // A disconnect that latched mid-chain-build (guard fired, then the plan /
    // chain resolution threw) arrives here WITHOUT going through the loop's
    // abort handler. Never write error frames into the dead socket — the
    // abort handler after the chain (which already released the hold and
    // returned) covers the post-loop case; this covers the pre-loop throw.
    if (!disconnectGuard.fired) {
      sink.error(
        isClassifiedCapabilityError
          ? (error as Error)
          : isContextExceeded
            ? new ContextWindowExceededError(
                `Request context size exceeds the model's context window (request ${requestId}). Reduce the request (shorter history, fewer/smaller tool results) or choose a model with a larger context window.`
              )
            : new ApplicationError(
                `Upstream provider error while streaming (request ${requestId}).`,
                502,
                'upstream_stream_error'
              )
      );
      sink.done();
    }

    // Anonymous audit row (failed fast-path stream) — a failed anonymous run
    // is just as investigable as a successful one, mirroring the collective
    // branch's finally-block behavior.
    envelope.recordAnonymousAudit({
      responseText: envelope.anonymousResponseText || undefined,
      status: 'error',
      errorCode: error instanceof Error ? error.name : 'stream_error',
      metadata: {
        streaming: true,
        strategy: 'single-streaming',
        outputTripwire: envelope.tripwireCategory,
      },
    });

    requestLogger
      .logError(
        organizationId,
        userId,
        requestId,
        '/v1/chat/completions',
        'POST',
        error as Error,
        durationMs,
        chatRequest,
        {
          apiKeyId: identity.apiKeyId,
          ipAddress: identity.ipAddress,
        }
      )
      .catch((logError: unknown) => {
        const logErrorMessage = logError instanceof Error ? logError.message : String(logError);
        requestLog.error({ error: logErrorMessage }, 'Failed to log streaming error');
      });

    // Pre-loop disconnect (guard latched during chain build, then the plan/
    // chain threw): the loop's abort handler never ran, so settle the wallet
    // hold here — same no-debit semantics as the post-loop abort path.
    if (disconnectGuard.fired) {
      await envelope.releaseHold();
    } else {
      // Every candidate failed. Nothing reached the client: give the hold back
      // now instead of leaving it reserved until its TTL. Text did reach it
      // (the last candidate died mid-stream): settle what was delivered.
      await envelope.settleFailedSingleStream(envelope.meter.chunkCount > 0);
    }

    recordOutcome(disconnectGuard.fired ? 'aborted' : 'failed');
    sink.end();
  }
}
