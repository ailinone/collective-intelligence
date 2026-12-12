// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * chat-execution-envelope.ts — the cross-cutting cares of one chat execution,
 * shared by the three paths that run a chat completion:
 *
 *   - non-streaming      (processChatRequest -> engine.execute)
 *   - collective stream  (engine.executeStream relayed by the route)
 *   - single stream      (the single-model streaming loop)
 *
 * The cares are the ones that drifted when each path re-implemented them:
 *
 *   1. HOLD AND DEBIT   release the pre-execution hold when nothing ran, settle
 *                       it for what was delivered otherwise (chat-stream-
 *                       settlement / trackChatUsage).
 *   2. AUDIT            the anonymous audit row, with the full original text
 *                       even when the delivered text was replaced.
 *   3. MODERATION       the anonymous output tripwire and the windowed output
 *                       veto (ADR-029) on every streamed delta, in that order.
 *   4. DISCONNECT       one client-disconnect signal; an abort settles for what
 *                       was delivered and is reported once.
 *   5. MEMORY           the end user's turn is remembered only on a clean,
 *                       unvetoed completion.
 *
 * The envelope owns the state those cares need (usage meter, tripwire
 * accumulators, veto flag, served models). Transport stays with the caller:
 * what a refusal looks like on the wire, when [DONE] is written and how the
 * provider stream is closed are path decisions, the envelope only says what
 * must happen.
 */

import type { Logger } from 'pino';
import type { ChatRequest } from '@/types';
import type { EndUserMemorySession } from '@/core/memory/end-user-memory';
import { releaseChatHold } from '@/services/prepaid-wallet-gate';
import {
  StreamUsageMeter,
  isDiscardedAttemptBillingEnabled,
  settleChatStream,
  type StreamSettlement,
} from '@/services/chat-stream-settlement';
import { recordAnonymousChat, type AnonymousChatAuditInput } from '@/services/anonymous-chat-audit';
import {
  anonymousOutputViolation,
  ANONYMOUS_TRIPWIRE_OVERLAP_CHARS,
  ANONYMOUS_TRIPWIRE_REFUSAL,
} from '@/services/anonymous-output-tripwire';
import { StreamOutputModerator, STREAM_MODERATION_REFUSAL } from '@/services/stream-output-veto';
import { screenChatOutput } from '@/services/chat-output-moderation-gate';
import { recordChatStreamClientAbort } from '@/observability/ci-metrics';
import { trackChatUsage } from '@/services/billing-usage-tracker';

export type ChatExecutionPath = 'single' | 'collective' | 'non_streaming';

/** The client-disconnect signal a streaming path listens to. */
export interface ClientDisconnectSignal {
  readonly signal: AbortSignal;
  readonly fired: boolean;
  dispose(): void;
}

export interface ChatExecutionEnvelopeInit {
  path: ChatExecutionPath;
  request: ChatRequest;
  organizationId: string;
  /** The end user's organization when the per-user billing path set one. */
  billingOrganizationId?: string | null;
  userId?: string;
  requestId: string;
  /** The pre-execution wallet hold (undefined when nothing was reserved). */
  holdId?: string;
  memory?: EndUserMemorySession;
  log: Logger;
  /** Streaming paths only. */
  disconnect?: ClientDisconnectSignal;
}

/** Fields of the anonymous audit row that differ per outcome. */
export type AnonymousAuditOutcome = Pick<
  AnonymousChatAuditInput,
  'responseText' | 'inputTokens' | 'outputTokens' | 'status' | 'errorCode' | 'metadata'
> & {
  /** Defaults to the models observed on the stream. */
  modelsServed?: string[];
};

export interface StreamDeltaVerdict {
  /** The text that must replace the delta on the wire and end the stream. */
  refusal: string;
  reason: 'anonymous_tripwire' | 'output_veto';
}

export class ChatExecutionEnvelope {
  /** Everything the stream delivered, across failover attempts. */
  readonly meter = new StreamUsageMeter();

  private readonly moderator: StreamOutputModerator | undefined;
  private anonymousText = '';
  private trippedCategory: string | undefined;
  private readonly servedModels = new Set<string>();
  private vetoed = false;

  constructor(private readonly init: ChatExecutionEnvelopeInit) {
    if (init.path !== 'non_streaming') {
      this.moderator = new StreamOutputModerator({
        organizationId: init.organizationId,
        requestId: init.requestId,
        anonymous: !!init.request.ailin_anonymous_context,
      });
    }
  }

  get path(): ChatExecutionPath {
    return this.init.path;
  }

  get disconnected(): boolean {
    return this.init.disconnect?.fired === true;
  }

  get outputVetoed(): boolean {
    return this.vetoed;
  }

  get tripwireCategory(): string | undefined {
    return this.trippedCategory;
  }

  /** The original (pre-replacement) text an anonymous stream produced. */
  get anonymousResponseText(): string {
    return this.anonymousText;
  }

  get modelsServed(): string[] {
    return [...this.servedModels];
  }

  // ── 3. moderation ─────────────────────────────────────────────────────────

  /** Record a model that produced a chunk (anonymous audit). */
  noteServedModel(model: unknown): void {
    if (this.init.request.ailin_anonymous_context && typeof model === 'string' && model) {
      this.servedModels.add(model);
    }
  }

  /**
   * Screen one streamed delta before it goes on the wire: the anonymous
   * tripwire first (over an overlap window, so a word split across chunks is
   * still caught), then the windowed output veto. A verdict means the caller
   * replaces the delta with `refusal` and ends the stream. Text delivered
   * before the verdict has already reached the client.
   */
  async screenStreamDelta(delta: unknown, model?: unknown): Promise<StreamDeltaVerdict | null> {
    if (typeof delta !== 'string' || delta.length === 0) return null;
    if (this.init.request.ailin_anonymous_context && !this.trippedCategory) {
      this.anonymousText += delta;
      const violation = anonymousOutputViolation(
        this.anonymousText.slice(-ANONYMOUS_TRIPWIRE_OVERLAP_CHARS * 2)
      );
      if (violation) {
        this.trippedCategory = violation.category;
        this.init.log.warn(
          { category: violation.category, model },
          this.init.path === 'collective'
            ? 'anonymous-output tripwire: terminating violating collective stream'
            : 'anonymous-output tripwire: terminating violating anonymous stream'
        );
        return { refusal: ANONYMOUS_TRIPWIRE_REFUSAL, reason: 'anonymous_tripwire' };
      }
    }
    if (this.moderator) {
      const outcome = await this.moderator.push(delta);
      if (outcome.action === 'veto') {
        this.vetoed = true;
        return { refusal: STREAM_MODERATION_REFUSAL, reason: 'output_veto' };
      }
    }
    return null;
  }

  /**
   * Non-streaming answer, anonymous traffic only: the tripwire over the whole
   * text. A verdict means the caller delivers `refusal` instead; the original
   * text stays available for the audit row.
   */
  screenFinalAnonymousOutput(text: string, model?: unknown): StreamDeltaVerdict | null {
    if (!this.init.request.ailin_anonymous_context) return null;
    const violation = anonymousOutputViolation(text);
    if (!violation) return null;
    this.trippedCategory = violation.category;
    this.anonymousText = text;
    this.init.log.warn(
      { category: violation.category, model },
      'anonymous-output tripwire: replaced violating non-streaming response'
    );
    return { refusal: ANONYMOUS_TRIPWIRE_REFUSAL, reason: 'anonymous_tripwire' };
  }

  /**
   * Non-streaming answer: inline output moderation (V3-0005) before it is
   * returned. A result is the structured denial to send instead; a blocked
   * answer is never returned nor remembered.
   */
  async moderateFinalOutput(responseText: string): ReturnType<typeof screenChatOutput> {
    const denial = await screenChatOutput({
      organizationId: this.init.organizationId,
      billingOrganizationId: this.init.billingOrganizationId,
      requestId: this.init.requestId,
      anonymous: !!this.init.request.ailin_anonymous_context,
      responseText,
    });
    if (denial) this.vetoed = true;
    return denial;
  }

  /** Screen the final sub-window tail (detection and audit only). */
  finishModeration(): void {
    if (this.moderator) void this.moderator.finish();
  }

  // ── 2. audit ──────────────────────────────────────────────────────────────

  /** Persist the anonymous audit row (no-op for authenticated traffic). Fire-and-forget. */
  recordAnonymousAudit(outcome: AnonymousAuditOutcome): void {
    const ctx = this.init.request.ailin_anonymous_context;
    if (!ctx) return;
    const { modelsServed, ...rest } = outcome;
    recordAnonymousChat({
      requestId: this.init.requestId,
      apiKeyId: ctx.apiKeyId,
      visitorFingerprint: ctx.visitorFingerprint,
      visitorIp: ctx.visitorIp,
      userAgent: ctx.userAgent,
      acceptLanguage: ctx.acceptLanguage,
      modelRequested: this.init.request.model,
      modelsServed: modelsServed ?? this.modelsServed,
      messages: this.init.request.messages,
      ...rest,
    });
  }

  // ── 1. hold and debit ─────────────────────────────────────────────────────

  /** Give the hold back: nothing was produced. No-op without a hold. */
  async releaseHold(): Promise<void> {
    await releaseChatHold({
      organizationId: this.init.billingOrganizationId ?? this.init.organizationId,
      request: this.init.request,
      requestId: this.init.requestId,
      holdId: this.init.holdId,
    });
  }

  /** Settle a finished stream through settleChatStream (tracked or released). */
  async settleStream(
    outcome: 'completed' | 'aborted',
    streamedAny: boolean,
    strategy: string
  ): Promise<StreamSettlement> {
    if (this.init.path === 'non_streaming') {
      throw new Error('settleStream is for streaming paths');
    }
    return settleChatStream({
      path: this.init.path,
      outcome,
      streamedAny,
      meter: this.meter,
      organizationId: this.init.organizationId,
      billingOrganizationId: this.init.billingOrganizationId,
      userId: this.init.userId,
      requestId: this.init.requestId,
      request: this.init.request,
      holdId: this.init.holdId,
      strategy,
    });
  }

  /**
   * A single-model stream completed on one candidate: debit the hold through
   * trackChatUsage (wallet debit at the request's cell, usage event, quota).
   */
  async settleSingleStreamCompletion(params: {
    totalTokens: number;
    costUsd: number;
    tokenUsage?: { promptTokens: number; completionTokens: number };
    model: { modelId: string; modelName: string; tokens: number };
  }): Promise<void> {
    await trackChatUsage({
      organizationId: this.init.organizationId,
      userId: this.init.userId,
      requestId: this.init.requestId,
      request: this.init.request,
      billingOrganizationId: this.init.billingOrganizationId ?? undefined,
      cacheHit: false,
      strategyOverride: 'single-streaming',
      totalTokensOverride: params.totalTokens,
      totalCostOverride: params.costUsd,
      tokenUsageOverride: params.tokenUsage,
      holdId: this.init.holdId,
      modelsOverride: [params.model],
    });
  }

  /**
   * Every candidate of a single-model stream failed. Nothing reached the
   * client: release the hold. Text did (the last candidate died mid-stream):
   * settle what was delivered, unless CHAT_STREAM_BILL_DISCARDED_ATTEMPTS=false.
   */
  async settleFailedSingleStream(streamedAny: boolean): Promise<StreamSettlement> {
    if (!streamedAny || !isDiscardedAttemptBillingEnabled()) {
      await this.releaseHold();
      return 'released';
    }
    return this.settleStream('completed', true, 'single-streaming:failed');
  }

  // ── 4. disconnect ─────────────────────────────────────────────────────────

  /**
   * The client went away: count it, settle for what was delivered (or release
   * when nothing was) and write the structured abort event.
   */
  async settleClientAbort(params: {
    streamedAny: boolean;
    /** Strategy recorded on the settlement (`<strategy>:aborted`). */
    strategy: string;
    /** Strategy label of the abort counter. */
    metricStrategy: string | null | undefined;
    /** Strategy the client requested, for the structured event. */
    requestedStrategy?: string;
    startedAt: number;
  }): Promise<StreamSettlement> {
    const path = this.init.path === 'collective' ? 'collective' : 'single';
    const phase = params.streamedAny ? 'mid_stream' : 'before_first_chunk';
    recordChatStreamClientAbort({ path, strategy: params.metricStrategy, phase });
    const settlement = await this.settleStream('aborted', params.streamedAny, params.strategy);
    const base = {
      organizationId: this.init.organizationId,
      userId: this.init.userId,
      billingOrganizationId: this.init.billingOrganizationId ?? null,
    };
    if (path === 'collective') {
      this.init.log.warn(
        {
          event: 'collective_stream_client_abort',
          ...base,
          strategy: params.requestedStrategy,
          phase,
          durationMs: Date.now() - params.startedAt,
          settlement,
          holdId: this.init.holdId ?? null,
        },
        'Collective stream aborted: client disconnected before completion — orchestration cancelled, usage settled'
      );
    } else {
      this.init.log.warn(
        {
          event: 'single_stream_client_abort',
          ...base,
          phase,
          durationMs: Date.now() - params.startedAt,
          settlement,
          holdId: this.init.holdId ?? null,
        },
        'Single streaming path aborted: client disconnected before completion — provider stream closed, usage settled'
      );
    }
    return settlement;
  }

  disposeDisconnect(): void {
    this.init.disconnect?.dispose();
  }

  // ── 5. memory ─────────────────────────────────────────────────────────────

  /** Remember the end user's turn, unless the output veto cut the answer. */
  commitMemory(): void {
    if (this.vetoed) return;
    this.init.memory?.commit();
  }
}
