// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * chat-stream-settlement.ts — one settlement path for the streaming chat
 * branches (collective SSE and the single-model fast path) when the stream
 * completes or the client disconnects.
 *
 * Before: the collective branch debited only when the per-user path had set a
 * billing organization (direct API-key callers were never debited, and no
 * usage/quota/analytics was recorded), and both branches RELEASED the hold on
 * client disconnect, so reading most of the answer and closing the socket
 * avoided the charge.
 *
 * Now every terminal state goes through `trackChatUsage` (the single debit +
 * usage + quota chokepoint, idempotent per hold/request id):
 *  - completed: provider-reported usage when present, otherwise a local
 *    estimate (prompt chars/4 + streamed chars/4), never a silent zero;
 *  - aborted: the reservation is settled for what was generated — prompt +
 *    streamed output. The collective fan-out has already consumed the prompt
 *    even before its first chunk, so a collective abort always settles; a
 *    single-model abort before the first chunk produced nothing and only
 *    releases the hold. Aborted output is capped at the request's declared
 *    `max_tokens` (the same bound the hold was sized with).
 *
 * Rollback for the abort half: CHAT_STREAM_ABORT_PARTIAL_DEBIT=false restores
 * the release-only behaviour (default: partial debit on).
 */

import { estimatePromptTokens } from '@/services/pricing-tier-billing';
import { releaseChatHold } from '@/services/prepaid-wallet-gate';
import { trackChatUsage } from '@/services/billing-usage-tracker';
import type { ChatRequest, ChatResponse } from '@/types';

export function isStreamAbortPartialDebitEnabled(): boolean {
  return process.env.CHAT_STREAM_ABORT_PARTIAL_DEBIT !== 'false';
}

/**
 * Whether a completed single-model stream estimates the usage directions its
 * provider did not report (default on). `false` restores billing the provider
 * split only, which settles a stream without usage at $0.
 */
export function isSingleStreamUsageEstimateEnabled(): boolean {
  return process.env.CHAT_SINGLE_STREAM_USAGE_ESTIMATE !== 'false';
}

/**
 * Whether a single-model stream bills what reached the client from candidates
 * it then discarded: a candidate that streamed and died mid-answer before the
 * failover, and the delivered part when every candidate failed (default on).
 * `false` restores billing the serving candidate only and releasing the hold
 * when every candidate failed.
 */
export function isDiscardedAttemptBillingEnabled(): boolean {
  return process.env.CHAT_STREAM_BILL_DISCARDED_ATTEMPTS !== 'false';
}

const CHARS_PER_TOKEN = 4;
/** Same default the wallet gate sizes the hold with when `max_tokens` is absent. */
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/** Accumulates what a stream actually delivered, across failover attempts. */
export class StreamUsageMeter {
  private streamedChars = 0;
  private providerPromptTokens = 0;
  private providerCompletionTokens = 0;
  private reportedCostUsd: number | undefined;
  private readonly modelIds = new Set<string>();
  private chunks = 0;

  observe(chunk: ChatResponse): void {
    this.chunks += 1;
    for (const choice of chunk.choices ?? []) {
      const delta = (choice as { delta?: { content?: unknown; tool_calls?: unknown } }).delta;
      if (typeof delta?.content === 'string') this.streamedChars += delta.content.length;
      if (Array.isArray(delta?.tool_calls)) {
        this.streamedChars += JSON.stringify(delta.tool_calls).length;
      }
    }
    const usage = chunk.usage;
    if (usage) {
      if (typeof usage.prompt_tokens === 'number' && usage.prompt_tokens > 0) {
        this.providerPromptTokens = usage.prompt_tokens;
      }
      if (typeof usage.completion_tokens === 'number' && usage.completion_tokens > 0) {
        this.providerCompletionTokens = usage.completion_tokens;
      }
    }
    const cost = (chunk.ailin_metadata as { cost_usd?: unknown } | undefined)?.cost_usd;
    if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
      this.reportedCostUsd = cost;
    }
    if (typeof chunk.model === 'string' && chunk.model) this.modelIds.add(chunk.model);
  }

  get chunkCount(): number {
    return this.chunks;
  }

  /** Characters of content and tool calls delivered so far. */
  get deliveredChars(): number {
    return this.streamedChars;
  }

  get costUsd(): number | undefined {
    return this.reportedCostUsd;
  }

  get models(): string[] {
    return [...this.modelIds];
  }

  hasProviderUsage(): boolean {
    return this.providerPromptTokens > 0 || this.providerCompletionTokens > 0;
  }

  /**
   * Tokens to bill. Provider usage wins per direction; a missing direction is
   * estimated locally (prompt from the request, completion from streamed text).
   */
  billableUsage(request: ChatRequest): {
    promptTokens: number;
    completionTokens: number;
    source: 'provider' | 'estimated' | 'mixed';
  } {
    const promptTokens =
      this.providerPromptTokens > 0
        ? this.providerPromptTokens
        : estimatePromptTokens(request.messages);
    const streamedEstimate = Math.ceil(this.streamedChars / CHARS_PER_TOKEN);
    const completionTokens =
      this.providerCompletionTokens > 0 ? this.providerCompletionTokens : streamedEstimate;
    const providerDirections =
      (this.providerPromptTokens > 0 ? 1 : 0) + (this.providerCompletionTokens > 0 ? 1 : 0);
    const source = providerDirections === 2 ? 'provider' : providerDirections === 0 ? 'estimated' : 'mixed';
    return { promptTokens, completionTokens, source };
  }
}

export interface SettleChatStreamArgs {
  path: 'collective' | 'single';
  outcome: 'completed' | 'aborted';
  /** Whether any chunk reached the client before the outcome. */
  streamedAny: boolean;
  meter: StreamUsageMeter;
  organizationId: string;
  billingOrganizationId?: string | null;
  userId?: string;
  requestId: string;
  request: ChatRequest;
  holdId?: string;
  strategy: string;
}

export type StreamSettlement = 'tracked' | 'released';

/**
 * Settles a streaming chat request. Never throws (trackChatUsage and
 * releaseChatHold are both non-throwing by contract).
 */
export async function settleChatStream(args: SettleChatStreamArgs): Promise<StreamSettlement> {
  if (args.outcome === 'aborted') {
    const nothingConsumed = args.path === 'single' && !args.streamedAny;
    if (!isStreamAbortPartialDebitEnabled() || nothingConsumed) {
      await releaseChatHold({
        organizationId: args.billingOrganizationId ?? args.organizationId,
        request: args.request,
        requestId: args.requestId,
        holdId: args.holdId,
      });
      return 'released';
    }
  }

  const usage = args.meter.billableUsage(args.request);
  const completionTokens =
    args.outcome === 'aborted'
      ? Math.min(usage.completionTokens, args.request.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS)
      : usage.completionTokens;
  await trackChatUsage({
    organizationId: args.organizationId,
    userId: args.userId,
    requestId: args.requestId,
    request: args.request,
    billingOrganizationId: args.billingOrganizationId ?? undefined,
    cacheHit: false,
    strategyOverride: args.outcome === 'aborted' ? `${args.strategy}:aborted` : args.strategy,
    totalCostOverride: args.meter.costUsd ?? 0,
    tokenUsageOverride: { promptTokens: usage.promptTokens, completionTokens },
    holdId: args.holdId,
    modelsOverride: args.meter.models.map((modelId) => ({ modelId, modelName: modelId })),
  });
  return 'tracked';
}
