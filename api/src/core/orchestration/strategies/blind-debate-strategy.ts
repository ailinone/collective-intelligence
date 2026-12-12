// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Blind Debate Strategy
 *
 * Operating principles:
 * - Independence preservation: each model responds without seeing peers'
 *   answers (anti-cascade — prevents herding behavior)
 * - Parallel adjudication: independent votes converge to truth
 *
 * All models respond in PARALLEL (blind), then adjudicator synthesizes.
 */

import { BaseStrategy, mergeArtifacts, type StrategyMetadata } from '../base-strategy';
import { renderPeerOutputs } from '../peer-output-blocks';
import { PROMPTS } from '../prompts/sota-system-prompts';
import { resolvePreferredExecutor, withPreferredFirst } from './preferred-model-helper';
import {
  resolveDiversityAxisWeightsFromRequest,
  selectDiverseExecutors,
  type DiversityAxisWeights,
} from '@/core/selection/diversity-scorer';
import { sortDeciders } from './decider-selection';
import {
  executionToFamilySignal,
  familyRunTotals,
  persistFamilyRunIfEnabled,
} from './family-persist';
import { executeWithDeadline } from './deadline-signal';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
  ModelExecution,
  Model,
} from '@/types';
import { logger } from '@/utils/logger';
import { buildFinalWriterMessages, collectiveTaskText, taskContextTrace } from '../task-context';

const log = logger.child({ component: 'blind-debate-strategy' });

const TIMEOUT_MS = Number(process.env.BLIND_DEBATE_TIMEOUT_MS ?? 300_000);

/**
 * Typed failure for the blind-debate pipeline. A run with ZERO independent
 * responses cannot adjudicate anything — the previous fake empty 200 (metadata
 * `error: 'all-failed'`) billed the collective multiplier for an empty answer.
 * The engine's empty-result / streaming-recovery paths treat this like any
 * other strategy throw and recover cross-provider.
 */
export class BlindDebateError extends Error {
  constructor(
    message: string,
    readonly code: 'all-respondents-failed'
  ) {
    super(message);
    this.name = 'BlindDebateError';
  }
}

export class BlindDebateStrategy extends BaseStrategy {
  // Blind protocol: the adjudicator must not learn respondent identities.
  // The base formatter labels traces with e.modelName, which would leak the
  // exact identity the two blind response blocks above hide.
  protected override formatReasoningForSynthesizer(executions: ModelExecution[]): string {
    const traces = executions.filter((e) => e.reasoning);
    if (traces.length === 0) return '';

    const formatted = traces
      .map((e, i) => `### Respondent ${i + 1} (${e.role}) — Reasoning:\n${e.reasoning}`)
      .join('\n\n');

    return (
      '\n\n## Participant Reasoning Traces\n' +
      'The following shows how each participant reasoned before answering. ' +
      'Use this to identify the STRONGEST logical chains, detect flawed reasoning, ' +
      'and synthesize a response that combines the best reasoning from all participants.\n\n' +
      formatted
    );
  }

  getMetadata(): StrategyMetadata {
    return {
      id: 'blind-debate',
      name: 'blind-debate',
      displayName: 'Blind Debate (Independent Parallel)',
      description:
        'Multiple models respond independently in parallel, then adjudicator synthesizes. Independence-preservation principle (anti-cascade).',
      minModels: 3,
      maxModels: 7,
      estimatedCostMultiplier: 4.0,
      estimatedQualityBoost: 0.3,
      estimatedDurationMultiplier: 2.5,
      suitableFor: [
        'analysis',
        'reasoning',
        'code-review',
        'debugging',
        'documentation',
        'refactoring',
      ],
    };
  }

  /**
   * Shared panel selection for execute()/executeStream() — provider-diverse
   * respondent pool with the pin (if any) biasing the ADJUDICATOR slot only.
   * Respondents intentionally stay as next-best peers: the independence-
   * preservation principle requires the jury to form opinions without
   * external bias.
   */
  private async selectPanel(
    models: Model[],
    context: OrchestrationContext,
    request: ChatRequest
  ): Promise<{ adjudicator: Model; respondents: Model[] }> {
    const selected = await this.selectDiverseModels(models, Math.min(5, models.length), request);
    const preference = resolvePreferredExecutor(models, context, []);
    if (preference.pinReason === 'pin-not-in-pool') {
      log.warn(
        {
          attempted: context.preferredModelIds?.[0],
          reason: preference.pinReason,
        },
        'Preferred model not eligible — falling back to quality-sorted adjudicator.'
      );
    }
    const fallbackSelected = preference.pinnedExecutor
      ? selected.filter((m) => m.id !== preference.pinnedExecutor!.id)
      : selected;
    // SOTA wave 4.2 decider-first for the adjudicator slot (flag-gated;
    // legacy parity when OFF). The respondent pool ordering below stays
    // cheap-diverse on purpose — voters are not the lever.
    const sortedFallback = sortDeciders(fallbackSelected, (m) => m, {
      legacyDefaultQuality: 0.5,
      fanInOutputs: Math.max(0, selected.length - 1),
    });
    const sorted = withPreferredFirst(preference, sortedFallback);
    return { adjudicator: sorted[0], respondents: sorted.slice(1) };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    const startTime = Date.now();
    return executeWithDeadline('Blind debate', TIMEOUT_MS, context, (deadlineContext) =>
      this.executeCore(request, deadlineContext, startTime)
    );
  }

  private async executeCore(
    request: ChatRequest,
    context: OrchestrationContext,
    startTime: number
  ): Promise<OrchestrationResult> {
    const models = this.getEligibleModels(context);
    if (models.length < 3) throw new Error('Blind debate requires at least 3 models');

    const { adjudicator, respondents } = await this.selectPanel(models, context, request);

    log.info(
      {
        adjudicator: adjudicator.id,
        respondents: respondents.map((m) => m.id),
      },
      'Blind debate: starting parallel responses'
    );

    const executions: ModelExecution[] = [];

    // Observer: phase start
    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: respondents.map((m) => m.name || m.id),
      summary: `Blind debate: ${respondents.length} respondents answering independently in parallel.`,
    });

    // Phase 1: ALL respondents answer in PARALLEL (blind)
    // F3-EXPAND: resolve slots + variant for blind respondent (same pattern as consensus)
    const promptSlots =
      process.env.ENABLE_PROMPT_SLOTS === 'true'
        ? (context.executionPlan ?? context.triage?.executionPlan)?.stages?.[0]?.promptSlots
        : undefined;
    const selectedVariant = this.selectPromptVariant('blindRespondent', context);
    const activeVariantId = selectedVariant?.id;

    const basePrompt = selectedVariant
      ? selectedVariant.content
      : PROMPTS.blindRespondent(promptSlots);
    const blindSystemPrompt = this.withReasoningPrompt(basePrompt, request);
    const blindRequest: ChatRequest = {
      ...request,
      messages: [{ role: 'system', content: blindSystemPrompt }, ...request.messages],
    };
    const reasoningEnabled = this.isReasoningEnabled(request);

    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    const responsePromises = respondents.map(async (model, i) => {
      if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
      const adapter = await this.getAdapterForModel(model, context);
      if (!adapter) throw new Error(`No adapter for ${model.id}`);
      const branch = { index: i, total: respondents.length, round: 0, context };
      const exec = hasTools
        ? await this.executeModelWithTools(
            adapter,
            model,
            blindRequest,
            'respondent',
            undefined,
            undefined,
            undefined,
            { branch }
          )
        : reasoningEnabled
          ? await this.executeModelWithReasoning(
              adapter,
              model,
              blindRequest,
              'respondent',
              context.signal,
              branch
            )
          : await this.executeModel(adapter, model, blindRequest, 'respondent', context.signal, branch);
      // F3-EXPAND + F4-INT: tag execution for feedback loop (promptKey required for bandit reward)
      if (activeVariantId) {
        exec.promptVariantId = activeVariantId;
        exec.promptKey = 'blindRespondent';
      }
      if (promptSlots) {
        const { hashSlotValues } = await import('../prompts/prompt-slots');
        exec.promptSlotHash = hashSlotValues(promptSlots);
      }
      const rawContent = exec.response?.choices?.[0]?.message?.content;
      return { model, content: typeof rawContent === 'string' ? rawContent : '', exec };
    });

    const results = await Promise.allSettled(responsePromises);
    const successfulResponses: Array<{ modelName: string; content: string }> = [];

    for (const result of results) {
      if (result.status === 'fulfilled') {
        executions.push(result.value.exec);
        const content = typeof result.value.content === 'string' ? result.value.content.trim() : '';
        if (content) {
          successfulResponses.push({
            modelName: result.value.model.displayName || result.value.model.id,
            content,
          });
        }
      }
    }

    if (successfulResponses.length === 0) {
      // Zero independent responses = nothing to adjudicate. The previous fake
      // empty 200 billed the collective multiplier for an empty answer.
      throw new BlindDebateError(
        `All ${respondents.length} blind-debate respondents failed (0 usable responses)`,
        'all-respondents-failed'
      );
    }

    // Observer: responses collected
    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 1,
      totalRounds: 1,
      summary: `${successfulResponses.length} independent responses collected. Adjudicator synthesizing.`,
    });
    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      modelName: adjudicator.name || adjudicator.id,
      summary: 'Adjudicator evaluating and synthesizing independent responses.',
    });

    // Phase 2: Adjudicator synthesizes
    const originalQ = collectiveTaskText(request);
    // Blind adjudication: the label stays anonymous so no model identity reaches
    // the adjudicator through the block's `model` attribute either.
    const responsesText = renderPeerOutputs(
      successfulResponses.map((r) => ({ label: 'respondent', content: r.content })),
      () =>
        successfulResponses
          .map((r, i) => `### Response ${i + 1}:\n${r.content}`)
          .join('\n\n---\n\n')
    );

    // Include reasoning traces if enabled — adjudicator sees HOW each respondent reasoned
    const reasoningTraces = reasoningEnabled ? this.formatReasoningForSynthesizer(executions) : '';

    // The adjudicator writes the answer the client receives: it gets the
    // client's system prompt, history and media (task-context.ts).
    const writer = buildFinalWriterMessages(
      {
        request,
        roleSystemPrompt: PROMPTS.blindAdjudicator(successfulResponses.length),
        instruction: `INDEPENDENT RESPONSES:\n${responsesText}${reasoningTraces}`,
      },
      () => [
        {
          role: 'user',
          content: `${PROMPTS.blindAdjudicator(successfulResponses.length)}\n\nORIGINAL QUESTION:\n${originalQ}\n\nINDEPENDENT RESPONSES:\n${responsesText}${reasoningTraces}`,
        },
      ]
    );
    const synthesisRequest: ChatRequest = { ...request, messages: writer.messages };

    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    const adjAdapter = await this.getAdapterForModel(adjudicator, context);
    if (!adjAdapter) throw new Error(`No adapter for adjudicator ${adjudicator.id}`);
    const adjExec = await this.executeModel(
      adjAdapter,
      adjudicator,
      synthesisRequest,
      'adjudicator'
    );
    executions.push(adjExec);

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      // Advisory vocabulary (evidence-vocabulary): the adjudicator's own
      // synthesis is a single-model judgment, not a verified answer — no
      // strong-positive wording ("definitive") at the advisory layer.
      summary: 'Adjudicator synthesis complete.',
    });

    // CI-CHAT-0018 — durable audit trail (best-effort, fire-and-forget;
    // gated by the org's persistAuditTrail flag inside the helper).
    void persistFamilyRunIfEnabled(context, {
      strategy: 'blind-debate',
      rounds: 1,
      stopReason: 'completed',
      totalLatencyMs: Date.now() - startTime,
      ...familyRunTotals(executions),
      signals: [
        ...executions
          .filter((e) => e.role === 'respondent')
          .map((e, i) =>
            executionToFamilySignal(e, {
              round: 1,
              role: 'respondent',
              decisionType: 'opening',
              participantIndex: i,
            })
          ),
        executionToFamilySignal(adjExec, {
          round: 1,
          role: 'adjudicator',
          decisionType: 'synthesis',
        }),
      ],
    });

    return {
      finalResponse: adjExec.response,
      strategyUsed: 'blind-debate',
      modelsUsed: executions,
      totalDuration: Date.now() - startTime,
      totalCost: executions.reduce((s, e) => s + (e.cost ?? 0), 0),
      toolArtifacts: mergeArtifacts(executions),
      metadata: {
        task_context: taskContextTrace(writer.report),
        strategy: 'blind-debate',
        respondents: respondents.length,
        successfulResponses: successfulResponses.length,
        adjudicator: adjudicator.id,
        independencePreserved: true,
        ...(reasoningEnabled
          ? {
              reasoning_traces: executions
                .filter((e) => e.reasoning)
                .map((e) => ({
                  model_id: e.modelId,
                  model_name: e.modelName,
                  role: e.role,
                  reasoning: e.reasoning,
                  reasoning_tokens: e.reasoningTokens,
                })),
            }
          : {}),
      },
    };
  }

  supportsStreaming(): boolean {
    return true;
  }

  async *executeStream(
    request: ChatRequest,
    context: OrchestrationContext
  ): AsyncGenerator<ChatResponse, void, unknown> {
    const startTime = Date.now();
    const models = this.getEligibleModels(context);
    if (models.length < 3) throw new Error('Blind debate requires at least 3 models');
    const { adjudicator, respondents } = await this.selectPanel(models, context, request);

    // Phase 1: blind responses (parallel)
    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: respondents.map((m) => m.name || m.id),
      summary: `Blind debate: ${respondents.length} respondents answering independently.`,
    });
    yield this.progressChunk(`${respondents.length} models responding independently...`, 0, 2, {
      key: '{{count}} models responding independently...',
      params: { count: respondents.length },
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    // F3-EXPAND parity: resolve slots + variant exactly like executeCore() —
    // streamed runs otherwise bypass the variant bandit's feedback loop.
    const promptSlots =
      process.env.ENABLE_PROMPT_SLOTS === 'true'
        ? (context.executionPlan ?? context.triage?.executionPlan)?.stages?.[0]?.promptSlots
        : undefined;
    const selectedVariant = this.selectPromptVariant('blindRespondent', context);
    const activeVariantId = selectedVariant?.id;
    const basePrompt = selectedVariant
      ? selectedVariant.content
      : PROMPTS.blindRespondent(promptSlots);
    // Note: model param omitted here because blindSystemPrompt is shared across all respondents.
    // Native thinking is detected per-model in executeModelWithReasoning() instead.
    const blindSystemPrompt = this.withReasoningPrompt(basePrompt, request);
    const blindRequest: ChatRequest = {
      ...request,
      messages: [{ role: 'system', content: blindSystemPrompt }, ...request.messages],
    };
    const reasoningEnabled = this.isReasoningEnabled(request);
    const executions: ModelExecution[] = [];
    const successfulResponses: Array<{ modelName: string; content: string }> = [];

    const results = await Promise.allSettled(
      respondents.map(async (model, i) => {
        if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
        const adapter = await this.getAdapterForModel(model, context);
        if (!adapter) throw new Error(`No adapter for ${model.id}`);
        const branch = { index: i, total: respondents.length, round: 0, context };
        const exec = reasoningEnabled
          ? await this.executeModelWithReasoning(
              adapter,
              model,
              blindRequest,
              'respondent',
              context.signal,
              branch
            )
          : await this.executeModel(adapter, model, blindRequest, 'respondent', context.signal, branch);
        if (activeVariantId) {
          exec.promptVariantId = activeVariantId;
          exec.promptKey = 'blindRespondent';
        }
        if (promptSlots) {
          const { hashSlotValues } = await import('../prompts/prompt-slots');
          exec.promptSlotHash = hashSlotValues(promptSlots);
        }
        const rawContent = exec.response?.choices?.[0]?.message?.content;
        return { model, content: typeof rawContent === 'string' ? rawContent : '', exec };
      })
    );

    for (const r of results) {
      if (r.status === 'fulfilled') {
        executions.push(r.value.exec);
        const content = typeof r.value.content === 'string' ? r.value.content.trim() : '';
        if (content)
          successfulResponses.push({
            modelName: r.value.model.displayName || r.value.model.id,
            content,
          });
      }
    }

    if (successfulResponses.length === 0) {
      throw new BlindDebateError(
        `All ${respondents.length} blind-debate respondents failed (0 usable responses)`,
        'all-respondents-failed'
      );
    }

    // Observer + progress: responses collected
    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 1,
      totalRounds: 1,
      summary: `${successfulResponses.length} independent responses received.`,
    });
    yield this.progressChunk(
      `${successfulResponses.length} responses collected, adjudicator synthesizing...`,
      1,
      2,
      {
        key: '{{count}} responses collected, adjudicator synthesizing...',
        params: { count: successfulResponses.length },
      }
    );
    for (const c of await this.drainObserverChunks(context)) yield c;

    // Phase 2: stream adjudicator synthesis
    const originalQ = collectiveTaskText(request);
    // Blind adjudication: the label stays anonymous so no model identity reaches
    // the adjudicator through the block's `model` attribute either.
    const responsesText = renderPeerOutputs(
      successfulResponses.map((r) => ({ label: 'respondent', content: r.content })),
      () =>
        successfulResponses
          .map((r, i) => `### Response ${i + 1}:\n${r.content}`)
          .join('\n\n---\n\n')
    );
    const reasoningTraces = reasoningEnabled ? this.formatReasoningForSynthesizer(executions) : '';

    // The adjudicator writes the answer the client receives: it gets the
    // client's system prompt, history and media (task-context.ts).
    const writer = buildFinalWriterMessages(
      {
        request,
        roleSystemPrompt: PROMPTS.blindAdjudicator(successfulResponses.length),
        instruction: `INDEPENDENT RESPONSES:\n${responsesText}${reasoningTraces}`,
      },
      () => [
        {
          role: 'user',
          content: `${PROMPTS.blindAdjudicator(successfulResponses.length)}\n\nORIGINAL QUESTION:\n${originalQ}\n\nINDEPENDENT RESPONSES:\n${responsesText}${reasoningTraces}`,
        },
      ]
    );
    const synthesisRequest: ChatRequest = { ...request, messages: writer.messages };

    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      modelName: adjudicator.name || adjudicator.id,
      summary: 'Adjudicator synthesizing.',
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    const adjAdapter = await this.getAdapterForModel(adjudicator, context);
    if (!adjAdapter) throw new Error(`No adapter for adjudicator`);

    // Stream-path artifact surfacing (same contract as devil-advocate):
    // completion-shaped metadata chunk (no `type` discriminator) emitted
    // BEFORE the first synthesis token — see the devil-advocate yield site
    // for the consumer analysis (responses-routes / branding).
    const streamArtifacts = mergeArtifacts(executions);
    if (streamArtifacts.length > 0) {
      yield {
        id: `bd-artifacts-${Date.now()}`,
        object: 'chat.completion.chunk' as const,
        created: Math.floor(Date.now() / 1000),
        model: this.getMetadata().name,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant' as const, content: '' },
            finish_reason: null,
            logprobs: null,
          },
        ],
        ailin_metadata: { tool_artifacts: streamArtifacts },
      } as ChatResponse;
    }

    // Resilient synthesis: if the adjudicator's provider fails before producing
    // output, degrade to the strongest independent response instead of killing
    // the whole collective stream.
    yield* this.streamSynthesisWithFallback(
      synthesisRequest,
      [{ adapter: adjAdapter, model: adjudicator }],
      () =>
        successfulResponses.reduce(
          (best, r) => (r.content.length > best.length ? r.content : best),
          successfulResponses[0].content
        )
    );

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary: 'Adjudicator synthesis complete.',
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    // CI-CHAT-0018 — durable audit trail. Stream path: the adjudicator's
    // output was streamed token-by-token (no ModelExecution record), so
    // only the respondent signals are persisted.
    void persistFamilyRunIfEnabled(context, {
      strategy: 'blind-debate',
      rounds: 1,
      stopReason: 'completed',
      totalLatencyMs: Date.now() - startTime,
      ...familyRunTotals(executions),
      metadata: { streamPath: true },
      signals: executions
        .filter((e) => e.role === 'respondent')
        .map((e, i) =>
          executionToFamilySignal(e, {
            round: 1,
            role: 'respondent',
            decisionType: 'opening',
            participantIndex: i,
          })
        ),
    });
  }

  /**
   * Shared multi-axis diversity selection (selection/diversity-scorer).
   * Contract preserved: up to `count` models, quality as the intra-axis
   * tiebreak (previously per-provider queue sort).
   */
  private async selectDiverseModels(
    models: Model[],
    count: number,
    request?: ChatRequest
  ): Promise<Model[]> {
    const axes: DiversityAxisWeights | undefined = request
      ? resolveDiversityAxisWeightsFromRequest(request)
      : undefined;
    return [...selectDiverseExecutors(models, { count, axes }).selected];
  }
}
