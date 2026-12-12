// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { BaseStrategy, mergeArtifacts, type StrategyMetadata } from '../base-strategy';
import { resolvePreferredExecutor } from './preferred-model-helper';
import { evaluateAdmission } from '../strategy-admission';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
  ModelExecution,
  Model,
  ArtifactRef,
} from '@/types';
import { autoLearningSystem } from '@/core/learning/auto-learning-system';
import {
  collectiveStrategyEnabledFromEnv,
  isGatedCollectiveFamily,
  type StrategyFamily,
} from '@/services/strategy-family';
import { adaptiveDegradationTotal } from '@/observability/ci-metrics';

/**
 * Adaptive Routing Strategy
 *
 * Routes to the best-performing strategy based on learned execution data.
 * When the learning system has sufficient data (sample_count >= 5) for the
 * current (task_type, complexity) pair, it uses the empirically best strategy.
 * Falls back to heuristic rules when no learned data is available.
 *
 * Best for: General tasks where historical execution data can guide selection
 */
export class AdaptiveStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'adaptive',
      name: 'adaptive',
      displayName: 'Adaptive Routing',
      description:
        'Routes to the empirically best strategy based on learned execution data. Falls back to heuristics when no data is available.',
      minModels: 2,
      maxModels: 5,
      estimatedCostMultiplier: 1.5,
      estimatedQualityBoost: 0.15,
      estimatedDurationMultiplier: 1.2,
      suitableFor: ['general', 'code-generation', 'analysis'],
    };
  }

  async execute(request: ChatRequest, context: OrchestrationContext): Promise<OrchestrationResult> {
    const startTime = Date.now();

    // Observer: start
    this.emitObserverEvent(context, {
      type: 'phase_start',
      summary: 'Adaptive: analyzing request to select best strategy.',
    });

    // 1. Analyze request characteristics
    const analysis = this.analyzeRequest(request);

    // 2. Try learning-driven recommendation first
    const recommendation = await autoLearningSystem.getStrategyRecommendation(
      analysis.type,
      analysis.complexity
    );

    let selectedStrategy: string;
    let selectionMethod: 'learning' | 'heuristic';

    if (recommendation && recommendation.confidence >= 0.3) {
      selectedStrategy = recommendation.strategy;
      selectionMethod = 'learning';

      // Dynamic quorum (Quorum Sensing): when confidence is moderate (0.3-0.6),
      // prefer multi-model strategies over single-model for robustness
      const QUORUM_ESCALATION_THRESHOLD = Number(process.env.ADAPTIVE_QUORUM_THRESHOLD ?? 0.6);
      if (
        recommendation.confidence < QUORUM_ESCALATION_THRESHOLD &&
        selectedStrategy === 'single'
      ) {
        // Low confidence on "single" = high uncertainty. Escalate to collective.
        selectedStrategy = analysis.complexity === 'complex' ? 'collaborative' : 'consensus';
        this.log.info(
          {
            originalStrategy: 'single',
            escalatedTo: selectedStrategy,
            confidence: recommendation.confidence,
            reason: 'Dynamic quorum: low confidence single → collective escalation',
          },
          'Adaptive: quorum escalation triggered'
        );
      }

      this.log.debug(
        {
          strategy: selectedStrategy,
          confidence: recommendation.confidence,
          expectedQuality: recommendation.expectedQuality,
          sampleSize: recommendation.sampleSize,
          taskType: analysis.type,
          complexity: analysis.complexity,
        },
        'Using learning-driven strategy recommendation'
      );
    } else {
      selectedStrategy = this.selectHeuristicStrategy(analysis, context);
      selectionMethod = 'heuristic';
    }

    // SAC-01/I4 (G4): adaptive is reachable from automatic traffic, so its
    // sub-strategy choice is itself an automatic path — validate it against
    // the auto policy table BEFORE delegating. Explicit-level strategies
    // (and gated ones failing the budget/heavy-signal pre-flight) fall back
    // to a proven auto strategy instead of being silently executed.
    //
    // Fase 0 (auto integrity): the same applies to the per-request FAMILY
    // gate. The old policy fallback picked `'debate'` — itself a gated
    // collective family — without consulting the gate, and the delegation
    // below ran the intended sibling unchecked. Both points now honor
    // `context.__gatedCollectiveFamiliesAllowed` (precomputed by
    // buildContext; env-only fail-safe when absent) and degrade VISIBLY to a
    // NON-gated fallback (`collaborative`, which the auto policy table keeps
    // auto-eligible) with metric + log + observer event.
    const familyBlocked = (name: string): boolean => {
      if (!isGatedCollectiveFamily(name)) return false;
      if (context.__gatedCollectiveFamiliesAllowed) {
        return !context.__gatedCollectiveFamiliesAllowed.has(name);
      }
      // Contexto sem precompute (fixtures/path aninhado): fail-safe env read.
      return !collectiveStrategyEnabledFromEnv(name as StrategyFamily);
    };

    let degraded: {
      intendedStrategy: string;
      reason: 'family_gate_blocked' | 'policy_blocked';
      fallback: string;
    } | undefined;

    const policyDecision = evaluateAdmission(selectedStrategy, {
      complexity: analysis.complexity,
      qualityTarget: context.qualityTarget,
      budgetUsd: context.budget ?? context.maxCost,
    });
    if (!policyDecision.allowed) {
      const fallback = analysis.complexity === 'simple' ? 'single' : 'collaborative';
      this.log.info(
        {
          blockedStrategy: selectedStrategy,
          level: policyDecision.level,
          reason: policyDecision.reason,
          fallback,
        },
        'Adaptive: auto policy blocked sub-strategy — falling back'
      );
      degraded = { intendedStrategy: selectedStrategy, reason: 'policy_blocked', fallback };
      selectedStrategy = fallback;
    } else if (familyBlocked(selectedStrategy)) {
      const fallback = analysis.complexity === 'simple' ? 'single' : 'collaborative';
      this.log.info(
        {
          blockedStrategy: selectedStrategy,
          reason: 'family_gate_blocked',
          fallback,
        },
        'Adaptive: family gate blocked sub-strategy — falling back'
      );
      degraded = { intendedStrategy: selectedStrategy, reason: 'family_gate_blocked', fallback };
      selectedStrategy = fallback;
    }
    if (degraded) {
      // Re-validate the degraded fallback itself: the original block may have
      // been policy/budget-driven, so the fallback ('collaborative') must pass
      // the SAME policy table once more — and the family gate — before it is
      // allowed to execute. A fallback that fails either degrades to 'single'
      // (never gated, always auto) in one pass.
      const fallbackPolicy = evaluateAdmission(selectedStrategy, {
        complexity: analysis.complexity,
        qualityTarget: context.qualityTarget,
        budgetUsd: context.budget ?? context.maxCost,
      });
      if (!fallbackPolicy.allowed || familyBlocked(selectedStrategy)) {
        this.log.info(
          {
            blockedFallback: selectedStrategy,
            policyReason: fallbackPolicy.reason,
            finalFallback: 'single',
          },
          'Adaptive: degraded fallback also blocked — degrading to single'
        );
        selectedStrategy = 'single';
      }
      adaptiveDegradationTotal.inc({
        intended_strategy: degraded.intendedStrategy,
        reason: degraded.reason,
      });
      this.emitObserverEvent(context, {
        type: 'phase_start',
        summary: `Adaptive: ${degraded.intendedStrategy} unavailable — using ${selectedStrategy}.`,
      });
    }

    // 3. Execute with selected strategy
    const execution = await this.executeWithStrategy(request, context, selectedStrategy);

    const duration = Date.now() - startTime;

    return {
      strategyUsed: this.getMetadata().name,
      modelsUsed: execution.modelsUsed,
      finalResponse: execution.response,
      totalCost: execution.cost,
      totalDuration: duration,
      qualityScore: execution.qualityScore,
      toolArtifacts: execution.toolArtifacts,
      metadata: {
        requestAnalysis: analysis,
        selectedSubStrategy: selectedStrategy,
        selectionMethod,
        ...(degraded
          ? {
              degraded: true,
              degradationReason: degraded.reason,
              intendedSubStrategy: degraded.intendedStrategy,
            }
          : {}),
        learningConfidence: recommendation?.confidence ?? 0,
        learningExpectedQuality: recommendation?.expectedQuality ?? null,
        learningSampleSize: recommendation?.sampleSize ?? 0,
        adaptiveReason:
          selectionMethod === 'learning'
            ? `Learning-driven: ${selectedStrategy} (${recommendation!.sampleSize} samples, confidence ${(recommendation!.confidence * 100).toFixed(0)}%)`
            : `Heuristic: ${selectedStrategy} based on ${analysis.complexity} complexity and ${analysis.type} type`,
        ...(execution.modelsUsed.some((e) => e.reasoning)
          ? {
              reasoning_traces: execution.modelsUsed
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

  /**
   * Analyze request characteristics
   */
  private analyzeRequest(request: ChatRequest): {
    complexity: 'simple' | 'moderate' | 'complex';
    type: string;
    size: number;
  } {
    const content = this.getLastUserMessage(request);
    const words = content.split(/\s+/).length;

    let complexity: 'simple' | 'moderate' | 'complex' = 'simple';
    if (words > 100 || /architecture|system|design|refactor/i.test(content)) {
      complexity = 'complex';
    } else if (words > 30 || /analyze|review|improve/i.test(content)) {
      complexity = 'moderate';
    }

    let type = 'general';
    if (/code|function|class|implement/i.test(content)) type = 'code-generation';
    if (/review|analyze|check/i.test(content)) type = 'analysis';
    if (/bug|error|fix|debug/i.test(content)) type = 'debugging';

    return { complexity, type, size: words };
  }

  /**
   * Heuristic fallback when no learned data is available
   */
  private selectHeuristicStrategy(
    analysis: { complexity: string; type: string; size: number },
    context: OrchestrationContext
  ): string {
    // Heuristic cold-start routing (no learned data yet): multi-model
    // deliberation for complex tasks, single model for simple. Once the
    // bandit/learning layer warms up with current-traffic data it overrides
    // this ladder entirely.

    if (context.budget && context.budget < 0.005) return 'cost-cascade';

    // P0 strategies: route based on quality target and modality
    const qualityTarget = context.qualityTarget ?? 0;
    if (qualityTarget >= 0.9 && analysis.complexity !== 'simple') return 'critique-repair';
    if (analysis.type === 'factual-qa' && analysis.complexity === 'complex')
      return 'research-synthesize';

    if (analysis.complexity === 'complex') {
      // Complex tasks benefit most from multi-model deliberation
      if (analysis.type === 'reasoning' || analysis.type === 'factual-qa') return 'blind-debate';
      return 'debate';
    }

    if (analysis.complexity === 'moderate') {
      if (analysis.type === 'creative') return 'diversity-ensemble';
      if (analysis.type === 'documentation') return 'stigmergic-refinement';
      if (context.budget && context.budget < 0.01) return 'cost-cascade';
      return 'debate';
    }

    // Simple tasks: single model is sufficient and faster
    return 'single';
  }

  /**
   * Delegate execution to the real sub-strategy.
   * Falls back to a direct single-model call only when the sibling strategy is unavailable.
   */
  private async executeWithStrategy(
    request: ChatRequest,
    context: OrchestrationContext,
    strategyName: string
  ): Promise<{
    response: ChatResponse;
    cost: number;
    // CFM2-F06 (Fase 0): the delegate's score is propagated VERBATIM —
    // undefined when nobody measured quality. The old `?? 0.8` fabricated an
    // optimistic score that extractInsight() then recorded as measured,
    // poisoning strategy_weights.avg_quality downstream.
    qualityScore: number | undefined;
    modelsUsed: ModelExecution[];
    toolArtifacts: ArtifactRef[];
  }> {
    // Try to resolve the actual strategy and delegate.
    // context is threaded explicitly so the gate check inside getSiblingStrategy
    // uses THIS request's OrchestrationContext, not a stale closure from a
    // concurrent injectProviderRegistry call on the shared singleton.
    const sibling = this.getSiblingStrategy?.(strategyName, context);
    if (sibling) {
      this.log.debug({ delegateTo: strategyName }, 'Adaptive delegating to real sub-strategy');
      const result = await sibling.execute(request, context);
      return {
        response: result.finalResponse,
        cost: result.totalCost,
        qualityScore: result.qualityScore,
        modelsUsed: result.modelsUsed,
        // Recomputed from the delegate's own ModelExecutions (not a
        // passthrough of result.toolArtifacts) so this is correct
        // regardless of whether the delegate strategy has been wired to
        // set toolArtifacts itself yet — executeModelWithTools() already
        // populates ModelExecution.artifacts independent of that wiring.
        toolArtifacts: mergeArtifacts(result.modelsUsed),
      };
    }

    // Fallback: sibling not found (should not happen in production).
    // Pin biases the single-model decision here. Helper resolves the
    // pin if eligible; otherwise we fall back to highest-quality.
    this.log.warn(
      { strategyName },
      'Sibling strategy not found — falling back to direct model call'
    );
    adaptiveDegradationTotal.inc({ intended_strategy: strategyName, reason: 'sibling_not_found' });
    const eligible = this.getEligibleModels(context);
    const preference = resolvePreferredExecutor(eligible, context, []);
    if (preference.pinReason === 'pin-not-in-pool') {
      this.log.warn(
        {
          attempted: context.preferredModelIds?.[0],
          reason: preference.pinReason,
        },
        'Preferred model not eligible for adaptive fallback — using highest-quality.'
      );
    }
    const model = preference.pinnedExecutor ?? this.selectBestModel(eligible);
    if (!this.getAdapterForModel) {
      throw new Error('getAdapterForModel not injected by orchestration engine');
    }
    const adapter = await this.getAdapterForModel(model, context);
    if (!adapter) {
      throw new Error(`No adapter found for model: ${model.id}`);
    }

    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    const reasoningEnabled = this.isReasoningEnabled(request);
    const execution = hasTools
      ? await this.executeModelWithTools(adapter, model, request, 'primary')
      : reasoningEnabled
        ? await this.executeModelWithReasoning(adapter, model, request, 'primary')
        : await this.executeModel(adapter, model, request, 'primary');

    return {
      response: execution.response,
      cost: execution.cost,
      // CFM2-F06 (Fase 0): a raw model call has no quality measurement —
      // leave it undefined instead of the old fabricated `0.8`. The engine's
      // quality pipeline is the single place that measures quality.
      qualityScore: undefined,
      modelsUsed: [execution],
      toolArtifacts: mergeArtifacts([execution]),
    };
  }

  private selectBestModel(models: Model[]): Model {
    return [...models].sort((a, b) => {
      const aQuality = a.performance?.quality || 0.8;
      const bQuality = b.performance?.quality || 0.8;
      return bQuality - aQuality;
    })[0];
  }

  private getLastUserMessage(request: ChatRequest): string {
    const userMessages = request.messages.filter((m) => m.role === 'user');
    const lastMessage = userMessages[userMessages.length - 1];
    const content = lastMessage?.content || '';
    return typeof content === 'string' ? content : JSON.stringify(content);
  }
}
