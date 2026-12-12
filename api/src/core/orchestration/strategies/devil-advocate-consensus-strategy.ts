// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Devil's Advocate Consensus Strategy
 *
 * Operating principles:
 * - Anti-groupthink: forced dissent prevents premature consensus
 * - Anti-polarization: forced opposition prevents drift to extremes
 *
 * N-1 models propose, 1 model critiques, synthesizer incorporates valid criticisms.
 */

import {
  BaseStrategy,
  type StrategyMetadata,
  safeResponseContent,
  mergeArtifacts,
} from '../base-strategy';
import { renderPeerOutputs } from '../peer-output-blocks';
import { resolvePreferredExecutor, assembleExecutors } from './preferred-model-helper';
import { compareDeciders } from './decider-selection';
import { executeWithDeadline } from './deadline-signal';
import { PROMPTS } from '../prompts/sota-system-prompts';
import {
  executionToFamilySignal,
  familyRunTotals,
  persistFamilyRunIfEnabled,
} from './family-persist';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
  ModelExecution,
  Model,
} from '@/types';
import { logger } from '@/utils/logger';
import {
  buildFinalWriterMessages,
  collectiveTaskText,
  renderClientTask,
  taskContextTrace,
} from '../task-context';

const log = logger.child({ component: 'devil-advocate-consensus' });

const TIMEOUT_MS = Number(process.env.DEVIL_ADVOCATE_TIMEOUT_MS ?? 300_000);

/**
 * Typed failure for the devil's-advocate pipeline. The critique phase is the
 * strategy's raison d'être — a run that ships without dissent has silently
 * degenerated into plain consensus at 4x the cost — so critique failure is
 * FATAL after executeModelWithRetry's cross-provider fallbacks are exhausted,
 * never a silent skip. The engine's streaming-recovery / empty-result recovery
 * paths treat this like any other strategy throw.
 */
export class DevilAdvocateError extends Error {
  constructor(
    message: string,
    readonly code: 'critique-failed' | 'no-critique-adapter'
  ) {
    super(message);
    this.name = 'DevilAdvocateError';
  }
}

export class DevilAdvocateConsensusStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'devil-advocate-consensus',
      name: 'devil-advocate-consensus',
      displayName: "Devil's Advocate Consensus",
      description:
        'N-1 models propose, 1 critiques, synthesizer incorporates valid criticisms. Anti-groupthink by design.',
      minModels: 3,
      maxModels: 5,
      estimatedCostMultiplier: 4.0,
      estimatedQualityBoost: 0.3,
      estimatedDurationMultiplier: 3.0,
      suitableFor: [
        'analysis',
        'code-review',
        'debugging',
        'refactoring',
        'reasoning',
        'documentation',
      ],
    };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    const startTime = Date.now();
    return executeWithDeadline('Devil advocate', TIMEOUT_MS, context, (deadlineContext) =>
      this.executeCore(request, deadlineContext, startTime)
    );
  }

  private async executeCore(
    request: ChatRequest,
    context: OrchestrationContext,
    startTime: number
  ): Promise<OrchestrationResult> {
    const models = this.getEligibleModels(context);
    if (models.length < 3) throw new Error('Devil advocate requires at least 3 models');

    // Roles: best = synthesizer, 2nd best = devil's advocate, rest = proposers
    // Caminho-C Q2 cross-strategy honor: pin biases the synthesizer slot.
    // Devil's-advocate role intentionally stays as next-best peer to keep
    // the dissent role from being captured by the user's chosen model.
    const preference = resolvePreferredExecutor(models, context, []);
    if (preference.pinReason === 'pin-not-in-pool') {
      log.warn(
        {
          requestId: context.requestId,
          requestedModel: preference.requestedId,
          poolSize: models.length,
        },
        "Devil's-advocate consensus: requested model not in operational pool — falling back to quality-sorted synthesizer"
      );
    }
    const sorted = assembleExecutors(
      preference,
      Math.min(5, models.length),
      // SOTA wave 4.2 decider-first (flag-gated; legacy parity when OFF).
      // Synthesizer reads proposer outputs + the devil's critique.
      (a, b) => compareDeciders(a, b, { legacyDefaultQuality: 0.5, fanInOutputs: 4 })
    );
    const synthesizer = sorted[0];
    const devilsAdvocate = sorted[1];
    const proposers = sorted.slice(2);

    const executions: ModelExecution[] = [];

    log.info(
      {
        synthesizer: synthesizer.id,
        devil: devilsAdvocate.id,
        proposers: proposers.map((p) => p.id),
      },
      'Devil advocate: starting'
    );

    // Observer: phase start
    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: proposers.map((p) => p.name || p.id),
      summary: `Devil's advocate: ${proposers.length} proposers + 1 critic + 1 synthesizer.`,
    });

    // Phase 1: Proposers respond in parallel (blind) — via executeModel (bulkhead + retry + metrics)
    const reasoningEnabled = this.isReasoningEnabled(request);
    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;

    // F3-EXPAND: resolve slots + variant for proposer (same pattern as consensus)
    const promptSlots =
      process.env.ENABLE_PROMPT_SLOTS === 'true'
        ? (context.executionPlan ?? context.triage?.executionPlan)?.stages?.[0]?.promptSlots
        : undefined;
    const selectedVariant = this.selectPromptVariant('consensusVoter', context);
    const activeVariantId = selectedVariant?.id;

    const proposalPromises = proposers.map(async (model) => {
      if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
      const adapter = await this.getAdapterForModel(model, context);
      if (!adapter) throw new Error(`No adapter for ${model.id}`);
      const basePrompt = selectedVariant
        ? selectedVariant.content
        : PROMPTS.consensusVoter(promptSlots);
      const proposalReq: ChatRequest = {
        ...request,
        messages: [
          { role: 'system', content: this.withReasoningPrompt(basePrompt, request, model) },
          ...request.messages,
        ],
      };
      const exec = hasTools
        ? await this.executeModelWithTools(adapter, model, proposalReq, 'proposer')
        : reasoningEnabled
          ? await this.executeModelWithReasoning(adapter, model, proposalReq, 'proposer')
          : await this.executeModel(adapter, model, proposalReq, 'proposer');
      // F3-EXPAND + F4-INT: tag execution for feedback loop (promptKey required for bandit reward)
      if (activeVariantId) {
        exec.promptVariantId = activeVariantId;
        exec.promptKey = 'consensusVoter';
      }
      if (promptSlots) {
        const { hashSlotValues } = await import('../prompts/prompt-slots');
        exec.promptSlotHash = hashSlotValues(promptSlots);
      }
      return { model, content: safeResponseContent(exec.response), exec };
    });

    const proposalResults = await Promise.allSettled(proposalPromises);
    const proposals: Array<{ name: string; content: string }> = [];
    for (const r of proposalResults) {
      if (r.status === 'fulfilled') {
        executions.push(r.value.exec);
        const c = r.value.content.trim();
        if (c) proposals.push({ name: r.value.model.displayName || r.value.model.id, content: c });
      }
    }

    if (proposals.length === 0) return this.emptyResult(startTime, executions);

    const originalQ = collectiveTaskText(request);
    // `proposalsText` stays plain: the stream path's degraded fallback returns it
    // to the caller verbatim. Only the prompts get the <voter_output> framing.
    const proposalsText = proposals
      .map((p, i) => `### Proposal ${i + 1}:\n${p.content}`)
      .join('\n\n---\n\n');
    const proposalsPrompt = renderPeerOutputs(
      proposals.map((p) => ({ label: 'proposer', content: p.content })),
      () => proposalsText
    );

    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 1,
      totalRounds: 3,
      summary: `${proposals.length} proposals received. Devil's advocate critiquing.`,
    });

    // Phase 2: Devil's advocate critiques — retry + typed failure. An absent
    // adapter for the #2-quality model means routing is broken, and a failed
    // critique (after executeModelWithRetry's cross-provider fallbacks) fails
    // the run rather than degrading it into unpriced plain consensus.
    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    const devilAdapter = await this.getAdapterForModel(devilsAdvocate, context);
    if (!devilAdapter) {
      throw new DevilAdvocateError(
        `No adapter for devil's advocate model ${devilsAdvocate.id}`,
        'no-critique-adapter'
      );
    }
    const critiqueReq: ChatRequest = {
      ...request,
      messages: [
        { role: 'system', content: PROMPTS.devilsAdvocate },
        {
          role: 'user',
          content: `ORIGINAL QUESTION:\n${originalQ}\n\nPROPOSALS TO CRITIQUE:\n${proposalsPrompt}`,
        },
      ],
    };
    const critiqueExec = await this.executeModelWithRetry(
      devilAdapter,
      devilsAdvocate,
      critiqueReq,
      'critic',
      context
    );
    executions.push(critiqueExec);
    const critique = safeResponseContent(critiqueExec.response);
    if (!critiqueExec.success || !critique.trim()) {
      throw new DevilAdvocateError(
        `Devil's advocate critique failed (${critiqueExec.error ?? 'empty response'}) after retry/fallback`,
        'critique-failed'
      );
    }

    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 2,
      totalRounds: 3,
      summary: 'Critique complete. Synthesizer producing final answer.',
    });
    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      summary: 'Synthesizer merging proposals with critique.',
    });

    // Phase 3: Synthesizer — via executeWithLeader
    const synthAdapter = await this.getAdapterForModel(synthesizer, context);
    if (!synthAdapter) throw new Error(`No adapter for synthesizer ${synthesizer.id}`);
    const reasoningTraces = reasoningEnabled
      ? this.formatReasoningForSynthesizer(executions, { anonymize: true })
      : '';
    // The critic is another model too: its review reaches the synthesizer as
    // quoted data (no second notice, the proposals block already carries it).
    const criticReview = critique
      ? renderPeerOutputs([{ label: 'critic', content: critique }], () => critique, {
          notice: false,
        })
      : '(none)';
    const synthReq: ChatRequest = {
      ...request,
      // The synthesizer writes the answer the client receives: it gets the
      // client's system prompt, history and media (task-context.ts).
      messages: buildFinalWriterMessages(
        {
          request,
          roleSystemPrompt: PROMPTS.devilAdvocateSynthesis,
          instruction: `PROPOSALS:\n${proposalsPrompt}\n\nCRITIC'S REVIEW:\n${criticReview}${reasoningTraces}`,
        },
        () => [
          {
            role: 'user',
            content: `${PROMPTS.devilAdvocateSynthesis}\n\nORIGINAL QUESTION:\n${originalQ}\n\nPROPOSALS:\n${proposalsPrompt}\n\nCRITIC'S REVIEW:\n${criticReview}${reasoningTraces}`,
          },
        ]
      ).messages,
    };
    const synthExec = await this.executeModel(synthAdapter, synthesizer, synthReq, 'synthesizer');
    executions.push(synthExec);

    // CI-CHAT-0018 — durable audit trail (best-effort, fire-and-forget;
    // gated by the org's persistAuditTrail flag inside the helper).
    void persistFamilyRunIfEnabled(context, {
      strategy: 'devil-advocate-consensus',
      rounds: 3,
      stopReason: 'completed',
      totalLatencyMs: Date.now() - startTime,
      ...familyRunTotals(executions),
      signals: [
        ...executions
          .filter((e) => e.role === 'proposer')
          .map((e, i) =>
            executionToFamilySignal(e, {
              round: 1,
              role: 'proposer',
              decisionType: 'proposal',
              participantIndex: i,
            })
          ),
        executionToFamilySignal(critiqueExec, {
          round: 2,
          role: 'critic',
          decisionType: 'critique',
        }),
        executionToFamilySignal(synthExec, {
          round: 3,
          role: 'synthesizer',
          decisionType: 'synthesis',
        }),
      ],
    });

    return {
      finalResponse: synthExec.response,
      strategyUsed: 'devil-advocate-consensus',
      modelsUsed: executions,
      totalDuration: Date.now() - startTime,
      totalCost: executions.reduce((s, e) => s + (e.cost ?? 0), 0),
      // Media/document artifacts (PR3b): the synthesizer's own call rarely
      // invokes tools, but any proposer (or the critic) could have — a tool
      // call producing an artifact is independent of which model's TEXT the
      // synthesizer ultimately weaves into `finalResponse`. mergeArtifacts()
      // is called over the FULL `executions` list (every proposer + the
      // critic + the synthesizer), for the same reason `reasoning_traces`
      // below already aggregates across all of them. Top-level
      // `toolArtifacts` (matching tier 3a's consensus/competitive/
      // debate-strategy.ts convention) rather than the pre-existing
      // `OrchestrationResult.artifacts` — that field is `AilinArtifact[]`
      // from the unrelated multi-stage triage-plan pathway, a different
      // shape than `mergeArtifacts()`'s `ArtifactRef[]`. See the field's
      // doc comment in types/index.ts.
      toolArtifacts: mergeArtifacts(executions),
      metadata: {
        strategy: 'devil-advocate-consensus',
        task_context: taskContextTrace(renderClientTask(request.messages).report),
        proposers: proposers.length,
        proposals: proposals.length,
        devilsAdvocate: devilsAdvocate.id,
        synthesizer: synthesizer.id,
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

  /**
   * Streaming variant of executeCore(). Parity contract with the non-streaming
   * path: same role selection, same prompt slots/variant tagging, same critique
   * retry + typed-failure semantics. Tool-call artifacts produced by proposers
   * or the critic are surfaced on the wire as a completion-shaped metadata
   * chunk (no `type` discriminator — see the yield site below) emitted BEFORE
   * the first synthesis token.
   */
  async *executeStream(
    request: ChatRequest,
    context: OrchestrationContext
  ): AsyncGenerator<ChatResponse, void, unknown> {
    const startTime = Date.now();
    const models = this.getEligibleModels(context);
    if (models.length < 3) throw new Error('Devil advocate requires at least 3 models');
    const preference = resolvePreferredExecutor(models, context, []);
    const sorted = assembleExecutors(
      preference,
      Math.min(5, models.length),
      // SOTA wave 4.2 decider-first (flag-gated; legacy parity when OFF).
      // Synthesizer reads proposer outputs + the devil's critique.
      (a, b) => compareDeciders(a, b, { legacyDefaultQuality: 0.5, fanInOutputs: 4 })
    );
    const synthesizer = sorted[0];
    const devilsAdvocate = sorted[1];
    const proposers = sorted.slice(2);
    const reasoningEnabled = this.isReasoningEnabled(request);

    // F3-EXPAND parity: resolve slots + variant exactly like executeCore() —
    // streamed runs otherwise bypass the variant bandit's feedback loop.
    const promptSlots =
      process.env.ENABLE_PROMPT_SLOTS === 'true'
        ? (context.executionPlan ?? context.triage?.executionPlan)?.stages?.[0]?.promptSlots
        : undefined;
    const selectedVariant = this.selectPromptVariant('consensusVoter', context);
    const activeVariantId = selectedVariant?.id;

    // Phase 1: proposers
    this.emitObserverEvent(context, {
      type: 'phase_start',
      models: proposers.map((p) => p.name || p.id),
      summary: `Devil's advocate: ${proposers.length} proposers + 1 critic + 1 synthesizer.`,
    });
    yield this.progressChunk(`${proposers.length} proposers responding...`, 0, 3, {
      key: '{{count}} proposers responding...',
      params: { count: proposers.length },
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    const executions: ModelExecution[] = [];
    const proposals: Array<{ name: string; content: string }> = [];
    const proposalResults = await Promise.allSettled(
      proposers.map(async (model) => {
        if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
        const adapter = await this.getAdapterForModel(model, context);
        if (!adapter) throw new Error(`No adapter for ${model.id}`);
        const basePrompt = selectedVariant
          ? selectedVariant.content
          : PROMPTS.consensusVoter(promptSlots);
        const proposalReq: ChatRequest = {
          ...request,
          messages: [
            { role: 'system', content: this.withReasoningPrompt(basePrompt, request, model) },
            ...request.messages,
          ],
        };
        const exec = reasoningEnabled
          ? await this.executeModelWithReasoning(adapter, model, proposalReq, 'proposer')
          : await this.executeModel(adapter, model, proposalReq, 'proposer');
        if (activeVariantId) {
          exec.promptVariantId = activeVariantId;
          exec.promptKey = 'consensusVoter';
        }
        if (promptSlots) {
          const { hashSlotValues } = await import('../prompts/prompt-slots');
          exec.promptSlotHash = hashSlotValues(promptSlots);
        }
        return { model, content: safeResponseContent(exec.response), exec };
      })
    );
    for (const r of proposalResults) {
      if (r.status === 'fulfilled') {
        executions.push(r.value.exec);
        const c = r.value.content.trim();
        if (c) proposals.push({ name: r.value.model.displayName || r.value.model.id, content: c });
      }
    }
    if (proposals.length === 0) throw new Error('All proposers failed');

    // Phase 2: critique
    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 1,
      totalRounds: 3,
      summary: `${proposals.length} proposals received. Devil's advocate critiquing.`,
    });
    yield this.progressChunk(`Critique in progress...`, 1, 3, { key: 'Critique in progress...' });
    for (const c of await this.drainObserverChunks(context)) yield c;

    const originalQ = collectiveTaskText(request);
    // `proposalsText` stays plain: the stream path's degraded fallback returns it
    // to the caller verbatim. Only the prompts get the <voter_output> framing.
    const proposalsText = proposals
      .map((p, i) => `### Proposal ${i + 1}:\n${p.content}`)
      .join('\n\n---\n\n');
    const proposalsPrompt = renderPeerOutputs(
      proposals.map((p) => ({ label: 'proposer', content: p.content })),
      () => proposalsText
    );
    const critiqueReq: ChatRequest = {
      ...request,
      messages: [
        { role: 'system', content: PROMPTS.devilsAdvocate },
        {
          role: 'user',
          content: `ORIGINAL QUESTION:\n${originalQ}\n\nPROPOSALS TO CRITIQUE:\n${proposalsPrompt}`,
        },
      ],
    };
    // Critique is the strategy: same semantics as executeCore() — retry via
    // cross-provider fallbacks, then a typed failure. The old `catch {}` here
    // silently streamed a consensus answer without dissent.
    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    const devilAdapter = await this.getAdapterForModel(devilsAdvocate, context);
    if (!devilAdapter) {
      throw new DevilAdvocateError(
        `No adapter for devil's advocate model ${devilsAdvocate.id}`,
        'no-critique-adapter'
      );
    }
    const critiqueExec = await this.executeModelWithRetry(
      devilAdapter,
      devilsAdvocate,
      critiqueReq,
      'critic',
      context
    );
    executions.push(critiqueExec);
    const critique = safeResponseContent(critiqueExec.response);
    if (!critiqueExec.success || !critique.trim()) {
      throw new DevilAdvocateError(
        `Devil's advocate critique failed (${critiqueExec.error ?? 'empty response'}) after retry/fallback`,
        'critique-failed'
      );
    }

    // Phase 3: stream synthesis
    this.emitObserverEvent(context, {
      type: 'round_complete',
      round: 2,
      totalRounds: 3,
      summary: 'Critique complete. Synthesizer producing final answer.',
    });
    this.emitObserverEvent(context, {
      type: 'synthesis_start',
      summary: 'Synthesizer merging proposals with critique.',
    });
    yield this.progressChunk(`Synthesizing final answer...`, 2, 3, { key: 'Synthesizing final answer...' });
    for (const c of await this.drainObserverChunks(context)) yield c;

    // Stream-path artifact surfacing: a proposer or the critic may have made a
    // tool call that produced an artifact (e.g. generate_media). Emitted BEFORE
    // the first synthesis token, in the COMPLETION metadata shape (no `type`
    // discriminator): a `type`-carrying variant would be dropped as
    // metadata-only by responses-routes.ts and would skip branding redaction
    // (see withStreamRecoveryMetadata's doc comment in orchestration-engine.ts
    // for the consumer analysis). Empty delta.content — no answer text spliced.
    const streamArtifacts = mergeArtifacts(executions);
    if (streamArtifacts.length > 0) {
      yield {
        id: `da-artifacts-${Date.now()}`,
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

    const reasoningTraces = reasoningEnabled
      ? this.formatReasoningForSynthesizer(executions, { anonymize: true })
      : '';
    // The critic is another model too: its review reaches the synthesizer as
    // quoted data (no second notice, the proposals block already carries it).
    const criticReview = critique
      ? renderPeerOutputs([{ label: 'critic', content: critique }], () => critique, {
          notice: false,
        })
      : '(none)';
    const synthReq: ChatRequest = {
      ...request,
      // The synthesizer writes the answer the client receives: it gets the
      // client's system prompt, history and media (task-context.ts).
      messages: buildFinalWriterMessages(
        {
          request,
          roleSystemPrompt: PROMPTS.devilAdvocateSynthesis,
          instruction: `PROPOSALS:\n${proposalsPrompt}\n\nCRITIC'S REVIEW:\n${criticReview}${reasoningTraces}`,
        },
        () => [
          {
            role: 'user',
            content: `${PROMPTS.devilAdvocateSynthesis}\n\nORIGINAL QUESTION:\n${originalQ}\n\nPROPOSALS:\n${proposalsPrompt}\n\nCRITIC'S REVIEW:\n${criticReview}${reasoningTraces}`,
          },
        ]
      ).messages,
    };

    if (!this.getAdapterForModel) throw new Error('getAdapterForModel not injected');
    const synthAdapter = await this.getAdapterForModel(synthesizer, context);
    if (!synthAdapter) throw new Error(`No adapter for synthesizer`);

    // RESILIENT streaming: a bare for-await had NO deadline on the first token —
    // a stalled synthesizer hung the whole SSE stream indefinitely. Route through
    // the fallback-chain helper (first-chunk + idle deadlines, graceful degrade
    // to the raw proposals instead of a hard stream failure).
    yield* this.streamSynthesisWithFallback(
      synthReq,
      [{ adapter: synthAdapter, model: synthesizer }],
      () => proposalsText.slice(0, 4000)
    );

    this.emitObserverEvent(context, {
      type: 'synthesis_complete',
      summary: 'Devil advocate synthesis complete.',
    });
    for (const c of await this.drainObserverChunks(context)) yield c;

    // CI-CHAT-0018 — durable audit trail. Stream path: the synthesizer's
    // output was streamed (no ModelExecution record) — proposers + critic
    // signals persist.
    void persistFamilyRunIfEnabled(context, {
      strategy: 'devil-advocate-consensus',
      rounds: 3,
      stopReason: 'completed',
      totalLatencyMs: Date.now() - startTime,
      ...familyRunTotals(executions),
      metadata: { streamPath: true },
      signals: [
        ...executions
          .filter((e) => e.role === 'proposer')
          .map((e, i) =>
            executionToFamilySignal(e, {
              round: 1,
              role: 'proposer',
              decisionType: 'proposal',
              participantIndex: i,
            })
          ),
        executionToFamilySignal(critiqueExec, {
          round: 2,
          role: 'critic',
          decisionType: 'critique',
        }),
      ],
    });
  }

  private errorResponse(model: Model): ChatResponse {
    return {
      id: `error-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model.name,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '' },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
    };
  }

  private emptyResult(startTime: number, executions: ModelExecution[]): OrchestrationResult {
    return {
      finalResponse: this.errorResponse({ id: 'unknown', name: 'unknown' } as Model),
      strategyUsed: 'devil-advocate-consensus',
      modelsUsed: executions,
      totalDuration: Date.now() - startTime,
      totalCost: 0,
      // Even when every proposer's TEXT came back empty (the condition that
      // routes here), a proposer's execution could still carry a tool-call
      // artifact — mergeArtifacts() over `executions` picks that up rather
      // than silently dropping it alongside the discarded empty text.
      toolArtifacts: mergeArtifacts(executions),
      metadata: {
        strategy: 'devil-advocate-consensus',
        error: 'all-failed',
      },
    };
  }
}
