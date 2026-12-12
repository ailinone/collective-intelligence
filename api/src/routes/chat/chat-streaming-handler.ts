// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Streaming half of POST /v1/chat/completions, after admission: the media-generation redirect,
 * the zero-cost identity answer, the collective SSE branch (engine.executeStream relayed to the
 * client) and the single-model stream (run by the engine, see core/orchestration/streaming).
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ChatRequest, ChatResponse, ChatMessage } from '@/types';
import type { Logger } from 'pino';
import type { TierContext } from '@/services/pricing-tier-billing';
import {
  OrchestrationEngine,
  detectMediaGenerationModality,
  detectMediaGenerationModalities,
} from '@/core/orchestration/orchestration-engine';
import { inferCapabilities } from '@/core/orchestration/capability-inference';
import { extractLastUserTurnText } from '@/core/orchestration/execution-system-prompt';
import {
  buildAilinIdentityResponse,
  isAilinIdentityQuestion,
} from '@/core/orchestration/prompts/identity-policy';
import { isPlatformAdminRequest } from '@/middleware/auth-middleware';
import { processChatRequest } from '@/services/chat-request-processor';
import { getRequestLogger } from '@/services/request-logger';
import { getCorrelationId } from '@/api/middleware/request-context';
import {
  setupSSEHeaders,
  startSSEKeepalive,
  buildMediaProgressChunk,
  formatSSE,
  sendSSEChunk,
  sendSSEDone,
  sendSSEError,
} from '@/utils/sse';
import {
  annotateStreamChunk,
  bufferStreamEvent,
  bufferStreamOwner,
} from '@/cache/stream-event-buffer';
import { applyBranding, type BrandingOptions } from '@/utils/branding';
import { releaseChatHold } from '@/services/prepaid-wallet-gate';
import { attachClientDisconnectGuard } from '@/routes/chat/client-disconnect-guard';
import type { EndUserMemorySession } from '@/core/memory/end-user-memory';
import { getClientIp } from '@/utils/client-ip';
import { ApplicationError } from '@/utils/custom-errors';
import { degradedHttpStatus, DEGRADED_REASON_HEADER } from './degraded-response-status';
import { getPinnedModelId } from '@/services/explicit-model-guard';
import { debitTierRequest } from '@/services/pricing-tier-billing';
import { executeRouteWithRetry } from '@/utils/route-retry';
import {
  recordChatStreamStarted,
  recordChatStreamUsageMissing,
  streamingTimeToFirstByte,
} from '@/observability/ci-metrics';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { withIdempotency } from '@/middleware/idempotency-middleware';
import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';
import { applyStreamingCollectivePolicy } from '@/core/orchestration/latency/streaming-collective-policy';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { ChatExecutionEnvelope } from '@/services/chat-execution-envelope';
import { runSingleModelStream } from '@/core/orchestration/streaming/single-model-stream';
import { selectSingleStreamExecutionPath } from '@/core/orchestration/streaming/single-stream-rollout';
import { createFastifySseSink } from './fastify-sse-sink';

/**
 * Extract a bounded, TEXT-ONLY excerpt of the LAST user turn, for the
 * streaming media/file-artifact gate below. Two deliberate constraints, both
 * from confirmed defects in an earlier design (2026-07-16 adversarial
 * review):
 *  - LAST TURN ONLY, not the full joined history — inferCapabilities'
 *    underlying regex layer scans whatever text it's given, and the
 *    non-streaming heuristic-fallback path already joins ALL user turns
 *    (that's correct for ITS purpose, a one-shot classification of the whole
 *    conversation-so-far). Reusing that same join here would mean a single
 *    "generate a pdf" earlier in a long-running chat permanently redirects
 *    every later streaming turn — confirmed by execution to reproduce
 *    exactly that way.
 *  - TEXT PARTS ONLY, capped — a multipart message's non-text parts
 *    (image_url, primarily) can carry multi-megabyte base64 payloads;
 *    JSON.stringify-ing the whole content array and running the full regex
 *    battery over it measured ~2s of synchronous event-loop blocking per 2MB
 *    payload (paid on EVERY streaming request, hit or not) and could even
 *    spuriously match a media-generation token inside random base64 bytes.
 *    Skipping non-text parts entirely and capping the extracted text bounds
 *    the cost to a few microseconds regardless of attachment size.
 */
export const STREAMING_MEDIA_GATE_TEXT_CAP = 4000;

export function extractLastUserTurnTextForMediaGate(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
    return text.slice(0, STREAMING_MEDIA_GATE_TEXT_CAP);
  }
  return '';
}

/**
 * Full decision behind the streaming media-generation redirect gate below:
 * extract the last user turn's text (see extractLastUserTurnTextForMediaGate's
 * doc comment for why it's last-turn-only and text-only/capped), run it
 * through the SAME capability inference the non-streaming heuristic fallback
 * uses, then classify the result via detectMediaGenerationModality — the same
 * function orchestration-engine.ts uses to route a triage-produced stage to
 * executeMediaGenerationStage. Exported so the gate's redirect DECISION (not
 * just the text-extraction step) has direct unit-test coverage without
 * booting a full Fastify + Prisma + provider-registry stack.
 *
 * 2026-09-07 fix: this used to be inlined at the call site with the caller
 * checking `=== 'file'` only — image/video/audio requests fell through this
 * gate entirely (see the doc comment on the call site for the history of
 * that gap). Centralizing the decision here means the call site's condition
 * is now the only thing that needs to widen to cover all four modalities.
 */
export function detectStreamingMediaGateModality(
  chatRequest: Pick<ChatRequest, 'messages' | 'tools' | 'max_tokens'>
): ReturnType<typeof detectMediaGenerationModality> {
  const mediaGateText = extractLastUserTurnTextForMediaGate(chatRequest.messages);
  const mediaGateInference = inferCapabilities([{ role: 'user', content: mediaGateText }], {
    tools: chatRequest.tools,
    max_tokens: chatRequest.max_tokens,
  });
  return detectMediaGenerationModality(mediaGateInference.requiredCapabilities);
}

/**
 * Observability-only sibling of {@link detectStreamingMediaGateModality}
 * (2026-09-07): reports EVERY modality the same gate text/
 * inference detects, not just the first. Does NOT change the redirect
 * gate's CONDITION below — `detectStreamingMediaGateModality(...) !== null`
 * already redirects correctly for a composite (2+ modality) request exactly
 * as it does for a single one (both are non-null), since the redirect only
 * needs to know "does this need the non-streaming generation pipeline at
 * all", not which/how-many modalities. This exists purely so the log line
 * at the call site — and anyone debugging a composite request from logs —
 * can see the real composite modality set instead of only the first match,
 * matching `OrchestrationEngine.detectMediaGenerationModalities()`'s plural
 * detection the non-streaming composite pipeline actually acts on.
 */
export function detectStreamingMediaGateModalities(
  chatRequest: Pick<ChatRequest, 'messages' | 'tools' | 'max_tokens'>
): ReturnType<typeof detectMediaGenerationModalities> {
  const mediaGateText = extractLastUserTurnTextForMediaGate(chatRequest.messages);
  const mediaGateInference = inferCapabilities([{ role: 'user', content: mediaGateText }], {
    tools: chatRequest.tools,
    max_tokens: chatRequest.max_tokens,
  });
  return detectMediaGenerationModalities(mediaGateInference.requiredCapabilities);
}

export async function handleStreamingRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  chatRequest: ChatRequest,
  orchestrationEngine: OrchestrationEngine,
  organizationId: string,
  userId: string | undefined,
  requestLog: Logger,
  requestId: string,
  tierCtx: TierContext | null,
  billingOrganizationId: string | null = null,
  /**
   * The pre-execution wallet hold reserved by gateChatRequest in the POST
   * handler (ci#751). Undefined when the gate is off or the request carries
   * no tier cell (nothing was reserved). Every terminal state settles or
   * releases this exact reservation (settleChatStream) — without threading
   * it, the hold would sit reserved until holdTtlForRequest's TTL.
   */
  walletHoldId?: string,
  /** End-user memory for this request; committed only on a clean completion. */
  endUserMemory?: EndUserMemorySession
): Promise<void> {
  const requestLogger = getRequestLogger();
  const startTime = Date.now();
  // Explicit user pin, for branding (a pinned model keeps its real name in
  // the chunks it actually executes — see applyBranding's BrandingOptions).
  const brandingOptions: BrandingOptions = {
    explicitModel: getPinnedModelId(chatRequest) ?? undefined,
    // Authenticated principal only (never a body field or header).
    preserveInternalIdentity: isPlatformAdminRequest(request),
  };

  // Media-generation artifact coverage on streaming (2026-07-16/17
  // architecture audit, v2 after an earlier all-modality design was
  // rejected by adversarial review, and this v2 itself fixed 3 further
  // confirmed defects from a SECOND adversarial review — see the three
  // points below marked "v2 fix"; widened to all four modalities 2026-09-07,
  // see "2026-09-07 fix" below).
  //  - Covers all four modalities detectMediaGenerationModality recognizes:
  //    image/video/audio generation AND file generation (docx/csv/json/
  //    pdf/.../code_file_generation).
  //  - (2026-09-07 fix) Originally FILE modality only. The image/video/audio
  //    media regexes (IMAGE_GEN_KEYWORDS etc. in capability-inference.ts) do
  //    NOT need the tool-noun guard the file-format regexes needed (that
  //    guard exists because bare format nouns like "csv"/"pdf" collide with
  //    unrelated tool-building requests — "create a csv parser" — the
  //    image/video/audio keyword sets already require a generation-verb +
  //    media-noun pair with no such collision class). Confirmed by execution
  //    that a streaming request with clear image/video/audio generation
  //    intent (e.g. "generate an image of a red bicycle") fell all the way
  //    through to the ordinary single-model chat fast path
  //    (createStreamingPlan, requiredCapabilities: ['streaming'] only) and
  //    produced a short hallucinated non-answer instead of ever attempting
  //    real generation — the root cause of "Ball"/"B"-style garbage
  //    responses to media-generation requests via the default streaming
  //    chat UI. Fixed by widening the gate condition from `=== 'file'` to
  //    `!== null` (see detectStreamingMediaGateModality above) — every other
  //    mechanic on this path (forced stream:false, disableVideoEarlyPath,
  //    withIdempotency wiring, SSE re-framing below) is untouched and now
  //    shared by all four modalities.
  //  - (v2 fix) Narrowing the GATE to file-modality does NOT, by itself,
  //    prevent chat-request-processor's separate, more permissive
  //    detectVideoGenerationIntent from firing once stream:false is forced —
  //    confirmed by execution: "Render a clip of the intro, and also
  //    generate a downloadable pdf report" is classified file-only by THIS
  //    gate (its own VIDEO_GEN_KEYWORDS verb list doesn't include "render"),
  //    forces stream:false, and detectVideoGenerationIntent's independent,
  //    wider verb list DOES include "render" — triggering a real video
  //    generation call instead of the requested PDF. Fixed by passing
  //    `disableVideoEarlyPath: true` through to processChatRequest, which
  //    unconditionally skips that early path regardless of the stream flag —
  //    see its doc comment in chat-request-processor.ts.
  //  - Routed through the SAME billing-complete pipeline as the non-streaming
  //    handler (withIdempotency + processChatRequest + debitTierRequest) —
  //    the v1 attempt called processChatRequest directly and skipped
  //    debitTierRequest entirely, generating artifacts for free under tier
  //    billing.
  //  - (v2 fix) NOT passing `isStreaming: true` to withIdempotency: an
  //    earlier draft of this v2 did, which made a client-supplied
  //    Idempotency-Key give ZERO de-dup protection (that flag unconditionally
  //    bypasses the store) — newly consequential here because this is the
  //    first isStreaming:true caller with a real billing side effect
  //    (confirmed by execution: a same-key SSE retry re-ran processChatRequest
  //    + debitTierRequest in full, double-billing). This redirect's response
  //    is a single, complete ChatResponse (not genuine token-by-token
  //    streaming), so it's exactly as cacheable/replayable as the ordinary
  //    non-streaming handler's response — the `sendResponse` hook below
  //    already re-frames a REPLAYED response as SSE too, so full idempotency
  //    (lock + cache + replay) is correct here, not just safe.
  //  - (v2 fix) Wrapped in a real try/catch with setupSSEHeaders called once
  //    up front and sendSSEDone/reply.raw.end() unconditionally afterward,
  //    mirroring the COLLECTIVE_STRATEGIES branch below: the first draft did
  //    `return withIdempotency(...).then(() => undefined)` with no try/catch,
  //    and withIdempotency's own handler() invocation on the passthrough path
  //    has none either — confirmed by execution that a thrown error (e.g.
  //    executeRouteWithRetry exhausting retries) propagated as an unhandled
  //    rejection all the way to Fastify's default error handler, sending a
  //    plain `application/json` 500 instead of a well-formed SSE error event.
  //  - Last-turn-only, text-only, capped extraction — see
  //    extractLastUserTurnTextForMediaGate's doc comment.
  //  - Queueing (enqueueIfNeeded) is NOT replicated here: it's a load-shed
  //    decision that returns an async 202 with a poll-for-result contract
  //    that has no SSE equivalent. Deliberately out of scope — under load,
  //    a redirected request just runs inline like the queued===false path.
  const mediaGateModality = detectStreamingMediaGateModality(chatRequest);
  if (mediaGateModality !== null) {
    // Observability only (2026-09-07) — see
    // detectStreamingMediaGateModalities's doc comment. The redirect
    // condition above is unchanged (still `!== null` on the singular
    // detector); this just lets the log line show the full composite
    // modality set when there is one, instead of only the first match.
    const mediaGateModalities = detectStreamingMediaGateModalities(chatRequest);
    requestLog.info(
      {
        modality: mediaGateModality,
        modalities: Array.from(mediaGateModalities),
        composite: mediaGateModalities.size >= 2,
      },
      'Media-generation intent detected on streaming request — redirecting to non-streaming generation pipeline'
    );
    try {
      await withIdempotency({
        request,
        reply,
        organizationId,
        requestBody: chatRequest,
        handler: async () => {
          // Commit SSE headers and start the comment keepalive BEFORE the
          // generation runs (2026-09-30 incident follow-up): the whole
          // non-streaming pipeline (media generation + provider fallback
          // chains — 49.6s observed in production, minutes possible for
          // video) otherwise flows ZERO bytes, and line-oriented
          // intermediaries declare the connection dead (Cloudflare ~100s →
          // 524). `: keepalive` comments are ignored by every consumer in
          // this chain (chat's stream_chunks_handler and the browser parser
          // both skip non-`data:` lines). setupSSEHeaders is
          // headersSent-guarded, so withIdempotency's later sendResponse
          // call cannot ERR_HTTP_HEADERS_SENT; the structured 400/503 early
          // returns never reach this closure (headers still unsent for
          // them), preserving their existing behavior exactly.
          setupSSEHeaders(reply);
          // Each keepalive tick ALSO emits a semantic progress frame (same
          // AilinProgressMetadata shape strategies use) so downstream
          // clients can render a live "generating…" indicator during the
          // otherwise-silent generation phase. Unknown consumers drop the
          // frame harmlessly (empty delta content).
          const progressStartedAt = Date.now();
          const stopKeepalive = startSSEKeepalive(reply.raw, 15_000, () => {
            sendSSEChunk(
              reply,
              buildMediaProgressChunk(
                mediaGateModality,
                Math.round((Date.now() - progressStartedAt) / 1000),
                chatRequest.model ?? 'media-generator'
              )
            );
          });
          try {
            const { response } = await executeRouteWithRetry(
              () =>
                processChatRequest({
                  // 2026-10-02 prod incident (ailin.chat image prompt → empty
                  // assistant message): the chat frontend always attaches its
                  // own `tools` and an explicit `strategy` (observed:
                  // cost-cascade), and the pre-fix redirect forwarded both.
                  // The tools make orchestration demand function_calling, so
                  // EVERY image-capable cascade candidate is rejected ("No
                  // adapter found" → "No successful executions in cost
                  // cascade"), while the explicit strategy skips triage
                  // (autoStrategyRequested=false) so no media executionPlan
                  // is ever built. The request degraded to a TEXT completion
                  // whose client-owned tool_call the chat UI never executes —
                  // the user saw an empty message. A redirected request is by
                  // definition a GENERATION request: strip the client's tool
                  // list and strategy override so the mainline
                  // (triage → executionPlan → executeMediaGenerationStage →
                  // artifact URL delivery) owns routing.
                  chatRequest: {
                    ...chatRequest,
                    stream: false,
                    tools: undefined,
                    tool_choice: undefined,
                    strategy: undefined,
                  },
                  orchestrationEngine,
                  organizationId,
                  userId,
                  requestId,
                  log: requestLog,
                  billingOrganizationId: billingOrganizationId ?? undefined,
                  walletHoldId,
                  preserveInternalIdentity: isPlatformAdminRequest(request),
                  disableVideoEarlyPath: true,
                  identity: {
                    apiKeyId: (request as ExtendedFastifyRequest).apiKey?.id,
                    ipAddress: getClientIp(request),
                  },
                }),
              {
                operationName: 'POST /v1/chat/completions (streaming media-generation redirect)',
                requestId,
                log: requestLog,
                isIdempotent: true,
                maxAttempts: 3,
                baseDelayMs: 200,
                maxDelayMs: 1200,
              }
            );
            if (tierCtx) {
              await debitTierRequest(
                organizationId,
                tierCtx,
                response?.usage?.prompt_tokens ?? 0,
                response?.usage?.completion_tokens ?? 0,
                requestId
              );
            }
            // Same degraded-surface contract as the main non-streaming path
            // (issue #967 item 1): the media-generation redirect executes the
            // same orchestration pipeline, so its degraded placeholder must
            // also surface as 503 + x-degraded.
            const degradedSurface = degradedHttpStatus(response?.ailin_metadata);
            for (const [header, value] of Object.entries(degradedSurface.headers)) {
              reply.header(header, value);
            }
            if (degradedSurface.status !== 200) {
              requestLog.warn(
                {
                  requestId,
                  degraded_reason: degradedSurface.headers[DEGRADED_REASON_HEADER],
                },
                'Media-generation redirect delivered the degraded placeholder: 503 + x-degraded'
              );
            }
            return { httpStatus: degradedSurface.status, body: response };
          } finally {
            stopKeepalive();
          }
        },
        // 2026-07-17, second adversarial-review round: this closure must end
        // the raw stream itself (sendSSEDone + reply.raw.end()) BEFORE
        // returning — `FastifyReply` is a thenable (Fastify's own reply
        // lifecycle promise, resolved once `raw.writableEnded` is true), and
        // `withIdempotency` does `return sendResponse(...)` inside an async
        // function on every non-throwing branch (passthrough, isStreaming
        // bypass, replay, acquired-success, and every structured 400/401/
        // 409/503 early return). Returning `sseReply` there means JS's
        // async-function return semantics ADOPT that thenable instead of
        // resolving immediately — confirmed by execution (real Fastify +
        // fastify.inject, not the hand-rolled fake reply the unit tests use)
        // that `await withIdempotency(...)` hung forever for every one of
        // those branches, since this closure previously only did raw
        // WRITES (sendSSEChunk/sendSSEError), never raw.end() — the caller
        // called that afterward, a genuine circular wait. Node sets
        // `raw.writableEnded = true` SYNCHRONOUSLY when `.end()` returns, so
        // ending the stream here, before returning, resolves the thenable
        // right away instead of deadlocking.
        // setupSSEHeaders runs HERE, not before withIdempotency, and NOT in
        // the outer code — confirmed by execution (2026-07-17, third
        // adversarial-review round) that calling it up front made
        // `Idempotency-Replayed`/`Retry-After` silently vanish: those are
        // queued via `reply.header(...)` INSIDE withIdempotency (sendReplay,
        // the fail-closed 503 branch) before this closure ever runs, and
        // `setupSSEHeaders`'s `raw.writeHead()` now merges `reply.getHeaders()`
        // (see its doc comment) — but only if it hasn't already committed the
        // headers earlier. Calling it here, as the first thing in the ONE
        // closure that runs after every such reply.header() call, is what
        // lets that merge actually pick them up.
        sendResponse: (sseReply, httpStatus, body) => {
          setupSSEHeaders(sseReply);
          if (httpStatus >= 200 && httpStatus < 300) {
            sendSSEChunk(sseReply, body as ChatResponse);
          } else {
            const message =
              (body as { error?: { message?: string } } | undefined)?.error?.message ??
              'Media-generation request failed';
            // ApplicationError (not plain Error) so sendSSEError's trust
            // boundary (CI-CHAT-0021) passes OUR pipeline message through
            // instead of replacing it with the sanitized envelope.
            sendSSEError(sseReply, new ApplicationError(message, httpStatus));
          }
          sendSSEDone(sseReply);
          sseReply.raw.end();
          return sseReply;
        },
      });
    } catch (err) {
      // Reached either when the handler THROWS before withIdempotency ever
      // calls sendResponse (headers not sent yet — the common case), OR when
      // sendResponse itself started (already called setupSSEHeaders) and
      // THEN threw (e.g. a pathological body failing to serialize inside
      // sendSSEChunk). Guarding on `headersSent` matters for the second
      // case: calling setupSSEHeaders again would throw
      // ERR_HTTP_HEADERS_SENT, which — confirmed by execution, 4th
      // adversarial-review round — itself becomes an uncaught rejection
      // that hangs the client instead of delivering a clean SSE error.
      if (!reply.raw.headersSent) {
        setupSSEHeaders(reply);
      }
      const errorMsg = err instanceof Error ? err.message : String(err);
      requestLog.error(
        { error: errorMsg, modality: mediaGateModality },
        'Media-generation streaming redirect failed'
      );
      sendSSEError(reply, err instanceof Error ? err : new Error(errorMsg));
      sendSSEDone(reply);
      reply.raw.end();
    }
    return;
  }

  // Direct identity questions are policy-governed rather than generative.
  // This fast path normally calls an adapter directly, so short-circuit before
  // planning/model selection to preserve the same zero-cost guarantee as the
  // non-streaming and collective streaming engine paths.
  const lastUserTurn = extractLastUserTurnText(chatRequest.messages);
  if (isAilinIdentityQuestion(lastUserTurn)) {
    // Zero-cost fast path: no engine execution follows, so nothing downstream
    // will ever settle the pre-execution hold — release it now instead of
    // letting it stay reserved until TTL and eat the org's available balance
    // (P1-2 of the wallet review 2026-10-23; same discipline as the
    // client-abort release below). releaseChatHold is a no-op without a hold.
    await releaseChatHold({
      organizationId: billingOrganizationId ?? organizationId,
      request: chatRequest,
      requestId,
      holdId: walletHoldId,
    });
    setupSSEHeaders(reply);
    sendSSEChunk(reply, {
      id: `chatcmpl-${requestId}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'ailin-identity',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: buildAilinIdentityResponse(lastUserTurn) },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    } as ChatResponse);
    sendSSEDone(reply);
    reply.raw.end();
    return;
  }

  // Collective strategies (debate, consensus, quality-multipass) use hybrid streaming:
  // Phase 1: multi-model rounds yield SSE progress events
  // Phase 2: synthesis LLM call streams token-by-token
  //
  // FIX (2026-08-03): this used to be a hand-maintained Set that had drifted
  // out of sync with the 33 strategies orchestration-engine.ts actually
  // registers — 11 of them (hybrid, cost-cascade, adaptive, contextual,
  // hierarchical, massive-parallel, reinforcement, sensitivity-consensus,
  // sequential, tri-role-collective, competitive) were requestable via
  // `strategy` but NOT in this Set, so `strategy:"hybrid", stream:true`
  // silently fell through to the single-model fast path below instead of
  // the strategy the caller actually asked for — the client had no way to
  // tell it happened. Deriving from resolveExecutionStrategy() (the same
  // canonical registry backing the request-body schema validation, see
  // strategy-contract.ts) means any strategy actually registered on the
  // engine is routed correctly here by construction, with no second list to
  // keep in sync. executeStream() resolves ANY registered strategy, streaming
  // or not, so 'single' and unspecified/'auto' are the only cases left on the
  // fast path below. R2-18: STREAMING_COLLECTIVE_POLICY (off by default) may
  // turn `auto` into a family the evidence gate admitted for this task class.
  applyStreamingCollectivePolicy(chatRequest);
  const requestedStrategy = typeof chatRequest.strategy === 'string' ? chatRequest.strategy : '';
  const resolvedExecutionStrategy = resolveExecutionStrategy(requestedStrategy);
  const isCollectiveStrategyRequest =
    !!resolvedExecutionStrategy &&
    resolvedExecutionStrategy !== 'single' &&
    resolvedExecutionStrategy !== 'auto';
  if (isCollectiveStrategyRequest) {
    setupSSEHeaders(reply);
    let firstChunkAt = false;
    // Client-disconnect abort (ci#751, product decision 2026-10-04). The user
    // closing the tab mid-consensus used to leave the full ~150s fan-out
    // running, writing into a dead socket. Now: disconnect => abort the
    // orchestration through the engine's own cancellation channel
    // (executeStream's externalSignal feeds the same requestController as the
    // deadline) and settle the hold for what was generated (the envelope).
    const disconnectGuard = attachClientDisconnectGuard(request.raw, reply.raw);
    // Hold and debit, anonymous audit, output moderation, disconnect and
    // memory for this stream: the same envelope every chat path uses.
    const envelope = new ChatExecutionEnvelope({
      path: 'collective',
      request: chatRequest,
      organizationId,
      billingOrganizationId,
      userId,
      requestId,
      holdId: walletHoldId,
      memory: endUserMemory,
      log: requestLog,
      disconnect: disconnectGuard,
    });
    const collectiveStartedAt = Date.now();
    recordChatStreamStarted({ path: 'collective', strategy: resolvedExecutionStrategy });
    let anonErrorCode: string | undefined;
    // CI-CHAT-0003 (R3) — seq/run_id correlation + Redis replay buffer.
    // run_id is the orchestration requestId (unique per request, already
    // carried in logs/traces). Off = chunks relayed byte-identical, no
    // buffering, no annotation.
    const streamResumeEnabled = process.env.ENABLE_STREAM_RESUME === 'true';
    let streamSeq = 0;
    // CI-CHAT-0012 — record the producing organization once per streamed run
    // so the replay route can enforce tenant ACL. Fire-and-forget: a failed
    // write keeps the live stream intact and simply leaves the run
    // unreplayable (fail-closed on read).
    if (streamResumeEnabled) {
      // CI-CHAT-0012 fix: awaited (was fire-and-forget) so the owner
      // record is guaranteed to exist before the first event can land
      // in the buffer — otherwise a /events poll racing the stream's
      // own first chunk could observe a null owner and (pre-fix) trust
      // the raw buffer for it. The wait is bounded (OWNER_WRITE_TIMEOUT_MS)
      // so a Redis outage cannot stall the stream's first byte.
      await bufferStreamOwner(requestId, organizationId);
    }
    // Real usage for the wallet debit below. executeStream's FINAL chunk is
    // the strategy's finalResponse passed through ensureResponseUsage, so its
    // usage block carries the request's real per-direction token counts;
    // intermediate chunks yield zeroed/absent usage.
    let streamUsage: { prompt_tokens: number; completion_tokens: number } | undefined;
    // OTel coverage gap fix (2026-08-03): orchestrationEngine.executeStream()
    // itself is an async generator (too large/complex to safely wrap
    // internally in this pass — see orchestration-engine.ts:2737), so the
    // span is created here at the consumption site instead, around the
    // exact boundary chat-routes.ts already controls. This was previously
    // completely untraced: OTel only covered the non-streaming execute()
    // path (orchestration-engine.ts:715), never this one, despite it being
    // the collective-strategy SSE path used in production.
    const tracer = trace.getTracer('ci-orchestration');
    await tracer.startActiveSpan(
      'orchestration.executeStream',
      {
        attributes: {
          'request.id': requestId,
          'org.id': organizationId,
          'request.strategy': requestedStrategy,
        },
      },
      async (span) => {
        try {
          for await (const chunk of orchestrationEngine.executeStream(
            chatRequest,
            organizationId,
            userId,
            disconnectGuard.signal
          )) {
            if (disconnectGuard.fired) {
              // Client gone: stop relaying chunks into the dead socket. The
              // abort already propagated into the engine; the generator
              // unwinds from here.
              break;
            }
            if (!firstChunkAt) {
              firstChunkAt = true;
              streamingTimeToFirstByte.observe(
                { strategy: requestedStrategy, result: 'success' },
                Date.now() - startTime
              );
            }
            // Metered before branding/serialization touches the chunk.
            envelope.meter.observe(chunk);
            // R0-22: the anonymous tripwire and the tenant/floor output
            // moderation cover the collective stream too. A trip replaces the
            // in-flight chunk with the refusal and ends the stream after it is
            // sent; text delivered before the trip is the same accepted
            // limitation as on the single-model path.
            const verdict = await envelope.screenStreamDelta(
              chunk.choices?.[0]?.delta?.content,
              chunk.model
            );
            if (verdict) {
              chunk.choices = [
                { index: 0, delta: { content: verdict.refusal }, finish_reason: 'stop' },
              ];
            }
            if (streamResumeEnabled) {
              streamSeq += 1;
              const annotated = annotateStreamChunk(chunk, requestId, streamSeq);
              // Buffer the exact wire frame (post-branding) so replay is
              // byte-identical to what this connection delivered.
              void bufferStreamEvent(
                requestId,
                streamSeq,
                formatSSE(applyBranding(annotated, brandingOptions))
              );
              sendSSEChunk(reply, annotated, brandingOptions);
            } else {
              sendSSEChunk(reply, chunk, brandingOptions);
            }
            if (
              chunk.usage &&
              (chunk.usage.prompt_tokens > 0 || chunk.usage.completion_tokens > 0)
            ) {
              streamUsage = {
                prompt_tokens: chunk.usage.prompt_tokens,
                completion_tokens: chunk.usage.completion_tokens,
              };
            }
            envelope.noteServedModel(chunk.model);
            if (verdict) break;
          }
          span.setStatus({ code: SpanStatusCode.OK });
        } catch (err) {
          if (!firstChunkAt) {
            streamingTimeToFirstByte.observe(
              { strategy: requestedStrategy, result: 'error' },
              Date.now() - startTime
            );
          }
          const errorMsg = err instanceof Error ? err.message : String(err);
          anonErrorCode = err instanceof Error ? err.name : 'stream_error';
          span.recordException(err instanceof Error ? err : new Error(errorMsg));
          span.setStatus({ code: SpanStatusCode.ERROR, message: errorMsg });
          if (disconnectGuard.fired) {
            // The abort exception unwinding out of the engine IS the expected
            // disconnect path — not a stream failure. Never write an SSE error
            // frame into the dead socket.
            requestLog.info(
              { error: errorMsg },
              'Collective strategy stream aborted (client disconnect)'
            );
          } else {
            requestLog.error({ error: errorMsg }, 'Collective strategy stream failed');
            sendSSEError(reply, err instanceof Error ? err : new Error(errorMsg));
          }
        } finally {
          disconnectGuard.dispose();
          span.end();
        }
        // Anonymous audit row, success OR error — a failed anonymous run is
        // just as investigable as a good one.
        envelope.recordAnonymousAudit({
          responseText: envelope.anonymousResponseText || undefined,
          status: anonErrorCode ? 'error' : 'success',
          errorCode: anonErrorCode,
          metadata: { streaming: true, strategy: requestedStrategy },
        });
        // ci#751 abort path: the client disconnected mid-execution. The
        // orchestration is cancelled through the engine's signal; the fan-out
        // already consumed the prompt, so the reservation is settled for what
        // was generated (prompt + streamed output, capped at max_tokens)
        // instead of being released for free. Rollback:
        // CHAT_STREAM_ABORT_PARTIAL_DEBIT=false. Structured log feeds OPS-001.
        if (disconnectGuard.fired) {
          await envelope.settleClientAbort({
            streamedAny: firstChunkAt,
            strategy: requestedStrategy || 'collective',
            metricStrategy: resolvedExecutionStrategy,
            requestedStrategy,
            startedAt: collectiveStartedAt,
          });
          return;
        }
        // Completion (or engine failure): one settlement for every caller —
        // direct API key included — through trackChatUsage (wallet debit at
        // the request's cell, usage event, quota counter), with the debit
        // charged to billingOrganizationId when the per-user path set one and
        // to the authenticated organization otherwise. Missing provider usage
        // is estimated from the request and the streamed text, never zero.
        if (!streamUsage) {
          recordChatStreamUsageMissing({ path: 'collective', provider: null });
        }
        const collectiveFailed = anonErrorCode !== undefined;
        // A vetoed answer is never remembered (the envelope checks the veto).
        if (!collectiveFailed) {
          envelope.commitMemory();
        }
        if (collectiveFailed && envelope.meter.chunkCount === 0) {
          await envelope.releaseHold();
          return;
        }
        await envelope.settleStream('completed', firstChunkAt, requestedStrategy || 'collective');
        const collectiveUsage = envelope.meter.billableUsage(chatRequest);
        await requestLogger.logRequest({
          organizationId,
          userId,
          requestId,
          endpoint: '/v1/chat/completions',
          method: 'POST',
          apiKeyId: (request as ExtendedFastifyRequest).apiKey?.id,
          ipAddress: getClientIp(request),
          strategyName: requestedStrategy || 'collective',
          modelsUsed: envelope.meter.models,
          modelCount: envelope.meter.models.length,
          durationMs: Date.now() - collectiveStartedAt,
          inputTokens: collectiveUsage.promptTokens,
          outputTokens: collectiveUsage.completionTokens,
          totalTokens: collectiveUsage.promptTokens + collectiveUsage.completionTokens,
          costUsd: envelope.meter.costUsd ?? 0,
          status: collectiveFailed ? 'error' : 'success',
          metadata: { streaming: true, usageSource: collectiveUsage.source },
          request: { model: chatRequest.model, stream: true, strategy: requestedStrategy },
        });
      }
    );
    sendSSEDone(reply);
    // Close the HTTP response after [DONE]. The other streaming paths already
    // reply.raw.end() (see below); the collective path did not, so the socket
    // lingered open after the terminal [DONE] until the client/keep-alive
    // timeout — a connection leak under load (and why a naive client that does
    // not stop on [DONE] would block until its own timeout).
    reply.raw.end();
    return;
  }

  // Client-disconnect abort on the fast path (audit 2026-10-23). The
  // collective branch has had this since ci#751; the single-streaming path —
  // the MOST-USED billed surface — silently kept consuming the provider
  // stream and debiting the wallet after the client vanished mid-response.
  // Same detection semantics as the collective branch (attachClientDisconnect
  // Guard: ServerResponse premature-close + req 'aborted' belt-and-suspenders;
  // req 'close' deliberately NOT listened to — fires at message completion on
  // modern Node). Cancellation mechanism differs by construction: this path
  // calls provider adapters directly (no orchestration engine / request
  // controller), so the abort tears down the provider stream via the
  // iterator-return path (closeIterator) — the SAME mechanism the idle
  // timeout already uses to cancel a straggling provider call.
  const disconnectGuard = attachClientDisconnectGuard(request.raw, reply.raw);
  // Hold and debit, anonymous audit (the path anonymous chat requests take:
  // no strategy resolves to 'auto'/'single'), output moderation, disconnect
  // and memory for this stream — the envelope every chat path uses. Built
  // before the outer try so the terminal catch can still audit and settle.
  const envelope = new ChatExecutionEnvelope({
    path: 'single',
    request: chatRequest,
    organizationId,
    billingOrganizationId,
    userId,
    requestId,
    holdId: walletHoldId,
    memory: endUserMemory,
    log: requestLog,
    disconnect: disconnectGuard,
  });
  const singleModelSink = {
    requestId,
    requestLog,
    envelope,
    disconnectGuard,
    sink: createFastifySseSink(reply, brandingOptions),
    identity: {
      apiKeyId: (request as ExtendedFastifyRequest).apiKey?.id,
      ipAddress: getClientIp(request),
    },
    correlationId: getCorrelationId,
    requestedStrategy,
    resolvedExecutionStrategy,
    startTime,
  };
  // R1-03 rollout (CHAT_SINGLE_STREAM_EXECUTION, default `route`): the same
  // single-model stream, reached through the engine's executeStream or called
  // from here. Every frame goes to the sink either way.
  if (selectSingleStreamExecutionPath() === 'engine') {
    const engineStream = orchestrationEngine.executeStream(
      chatRequest,
      organizationId,
      userId,
      disconnectGuard.signal,
      { singleModelSink }
    );
    for await (const _unexpectedChunk of engineStream) {
      // The sink receives every frame; the generator yields nothing here.
    }
    return;
  }
  await runSingleModelStream({
    ...singleModelSink,
    planner: orchestrationEngine,
    chatRequest,
    organizationId,
    userId,
    executionPath: 'route',
  });
}
