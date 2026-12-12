// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Triage without the LLM when the local classifier is sure (R2-13).
 *
 *   LOCAL_TRIAGE_MODE
 *     off      (default) the triage LLM runs as before; nothing is consulted.
 *     shadow   the classifier and the decision cache are consulted and the
 *              triage LLM still runs; `ci_local_triage_total` counts, per
 *              outcome, whether the local label agreed with the LLM's. This
 *              is how the concordance is measured on real traffic before
 *              promotion.
 *     enforce  a label with margin >= LOCAL_TRIAGE_MIN_MARGIN, or a cached
 *              label for the same prompt, replaces the triage LLM call.
 *
 * Off by default: the concordance was measured only on a synthetic set
 * written by the author of the classifier (see the R2-13 test), which is not
 * evidence about production traffic.
 */

import { Counter, register } from 'prom-client';
import { readMode, readNumber } from '@/config/env-registry';
import type { ChatRequest, ExecutionStrategyName, ModelRole, OrchestrationContext, TaskType, TriageDecision, TriageExecutionPlan } from '@/types';
import { resolveExecutionStrategy } from '../strategy-contract';
import { classifyLocally, normalizeForTriage, type Complexity, type LocalTriageInput, type LocalTriageResult } from './local-triage-classifier';
import { TriageDecisionCache, type CachedTriageLabel } from './triage-decision-cache';

type LocalTriageMode = 'off' | 'shadow' | 'enforce';

function localTriageMode(env: NodeJS.ProcessEnv = process.env): LocalTriageMode {
  const value = readMode('LOCAL_TRIAGE_MODE', env);
  return value === 'shadow' || value === 'enforce' ? value : 'off';
}

function counter(): Counter<string> {
  const name = 'ci_local_triage_total';
  const existing = register.getSingleMetric(name);
  if (existing) return existing as Counter<string>;
  return new Counter({
    name,
    help: 'Local triage outcomes: local or cached label used, deferred to the LLM, and shadow agreement with the LLM',
    labelNames: ['mode', 'outcome'] as const,
    registers: [register],
  });
}

let cache: TriageDecisionCache | undefined;

function decisionCache(env: NodeJS.ProcessEnv): TriageDecisionCache {
  cache ??= new TriageDecisionCache({
    maxEntries: readNumber('LOCAL_TRIAGE_CACHE_MAX_ENTRIES', env) ?? 5000,
    ttlMs: (readNumber('LOCAL_TRIAGE_CACHE_TTL_SECONDS', env) ?? 600) * 1000,
  });
  return cache;
}

export function resetLocalTriageCache(): void {
  cache = undefined;
}

const MEDIA_CAPABILITY = /(_generation|text_to_speech)$/;

/** Every message's text joined (structured content as JSON), as the triage heuristics read it. */
export function aggregateTriageContent(request: ChatRequest): string {
  return request.messages
    .map((message) => {
      if (typeof message.content === 'string') return message.content;
      try {
        return JSON.stringify(message.content);
      } catch {
        return '';
      }
    })
    .join(' ');
}

function lastUserText(request: ChatRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i];
    if (message.role === 'user') return typeof message.content === 'string' ? message.content : '';
  }
  return '';
}

function localTriageInput(request: ChatRequest, context: Pick<OrchestrationContext, 'capabilityInference'>): LocalTriageInput {
  const messages = request.messages ?? [];
  return {
    lastUserText: lastUserText(request),
    totalChars: messages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0),
    hasStructuredContent: messages.some((m) => m.content !== undefined && m.content !== null && typeof m.content !== 'string'),
    hasTools: (Array.isArray(request.tools) && request.tools.length > 0) || (request.tool_choice !== undefined && request.tool_choice !== 'none'),
    mediaRequested: (context.capabilityInference?.requiredCapabilities ?? []).some((c) => MEDIA_CAPABILITY.test(String(c))),
  };
}

interface LocalTriagePrecheck {
  mode: LocalTriageMode;
  result?: LocalTriageResult;
  cacheKey?: string;
  /** False when the classifier abstained for the shape of the request (tools, media): its label is not reused. */
  cacheable?: boolean;
  /** The label that replaces the LLM (enforce only). */
  accepted?: CachedTriageLabel & { source: 'local' | 'cache'; margin: number };
}

/** Consult the classifier and the cache. Never throws; `off` costs nothing. */
export function precheckLocalTriage(
  request: ChatRequest,
  context: Pick<OrchestrationContext, 'capabilityInference' | 'organizationId'>,
  env: NodeJS.ProcessEnv = process.env
): LocalTriagePrecheck {
  const mode = localTriageMode(env);
  if (mode === 'off') return { mode };
  const input = localTriageInput(request, context);
  const result = classifyLocally(input);
  const cacheKey = TriageDecisionCache.key({
    organizationId: context.organizationId,
    strategy: typeof request.strategy === 'string' ? request.strategy : undefined,
    normalizedText: normalizeForTriage(input.lastUserText),
  });
  const minMargin = readNumber('LOCAL_TRIAGE_MIN_MARGIN', env) ?? 0.4;
  const sure = result.verdict === 'classified' && result.intent !== undefined && result.margin >= minMargin;
  const cacheable = result.verdict === 'classified' || result.reason === 'no lexical evidence';
  if (mode === 'shadow') return { mode, result, cacheKey, cacheable };
  if (sure) {
    counter().inc({ mode, outcome: 'local' });
    return { mode, result, cacheKey, cacheable, accepted: { intent: result.intent as TaskType, complexity: result.complexity, source: 'local', margin: result.margin } };
  }
  const cached = cacheable ? decisionCache(env).get(cacheKey) : undefined;
  if (cached) {
    counter().inc({ mode, outcome: 'cached' });
    return { mode, result, cacheKey, cacheable, accepted: { ...cached, source: 'cache', margin: result.margin } };
  }
  counter().inc({ mode, outcome: 'deferred' });
  return { mode, result, cacheKey, cacheable };
}

/** After the triage LLM answered: keep its label and, in shadow, count the agreement. */
export function observeLlmTriage(precheck: LocalTriagePrecheck, decision: TriageDecision, env: NodeJS.ProcessEnv = process.env): void {
  if (precheck.mode === 'off' || !precheck.cacheKey) return;
  if (precheck.cacheable && decision.source !== 'heuristic') {
    decisionCache(env).set(precheck.cacheKey, { intent: decision.intent as TaskType, complexity: decision.complexity ?? 'medium' });
  }
  if (precheck.mode !== 'shadow' || !precheck.result) return;
  const minMargin = readNumber('LOCAL_TRIAGE_MIN_MARGIN', env) ?? 0.4;
  const sure = precheck.result.verdict === 'classified' && precheck.result.margin >= minMargin;
  if (!sure) {
    counter().inc({ mode: 'shadow', outcome: 'would_defer' });
    return;
  }
  counter().inc({ mode: 'shadow', outcome: precheck.result.intent === decision.intent ? 'agree' : 'disagree' });
}

type LocalRouting = (
  intent: TaskType,
  complexity: Complexity,
  requested: ExecutionStrategyName | 'auto' | undefined,
  lowerContent: string
) => Pick<TriageDecision, 'recommendedStrategy' | 'priority' | 'requiresTools'>;

/**
 * Entry of the triage service: the decision that replaces the LLM, when there
 * is one, and `observe` to pass the LLM decision through (it feeds the cache
 * and the shadow agreement count, and returns the decision unchanged).
 */
export function localTriageDecision(
  request: ChatRequest,
  context: OrchestrationContext,
  routing: LocalRouting
): { decision?: TriageDecision; observe: (decision: TriageDecision) => TriageDecision } {
  const precheck = precheckLocalTriage(request, context);
  const observe = (decision: TriageDecision): TriageDecision => {
    observeLlmTriage(precheck, decision);
    return decision;
  };
  if (!precheck.accepted) return { observe };
  const requested =
    resolveExecutionStrategy(typeof request.strategy === 'string' ? request.strategy : undefined) ??
    (request.strategy as ExecutionStrategyName | 'auto' | undefined);
  const lower = aggregateTriageContent(request).toLowerCase();
  const { intent, complexity } = precheck.accepted;
  // The rule-based path leaves model preference to dynamic selection; so does this one.
  context.preferredModelIds = undefined;
  return { decision: buildLocalTriageDecision(request, precheck.accepted, routing(intent, complexity, requested, lower)), observe };
}

/**
 * The decision the triage returns for an accepted local label: the same shape
 * as the rule-based fallback for text (one `main` stage), with the source and
 * the margin said plainly.
 */
function buildLocalTriageDecision(
  request: ChatRequest,
  label: NonNullable<LocalTriagePrecheck['accepted']>,
  routing: Pick<TriageDecision, 'recommendedStrategy' | 'priority' | 'requiresTools'>
): TriageDecision {
  const { recommendedStrategy } = routing;
  const complexity: Complexity = label.complexity;
  const qualityTarget = complexity === 'high' ? 0.9 : complexity === 'medium' ? 0.85 : 0.8;
  const maxTokens = request.max_tokens ?? (complexity === 'high' ? 16384 : 4096);
  const strategy = recommendedStrategy ?? 'single';
  const executionPlan: TriageExecutionPlan = {
    maxTokens,
    qualityTarget,
    preferSpeed: complexity === 'low',
    requiredCapabilities: [],
    estimatedInputTokens: Math.ceil(localTriageInput(request, {}).totalChars / 4),
    strategy,
    modelCount: complexity === 'high' ? 3 : complexity === 'medium' ? 2 : 1,
    requiresContinuation: false,
    maxDeliberationRounds: complexity === 'high' ? 2 : complexity === 'medium' ? 1 : 0,
    stages: [
      {
        name: 'main',
        strategy,
        modelRoles: [{ role: 'primary' as ModelRole, count: 1, preferredCapabilities: [], qualityTarget }],
        requiredCapabilities: [],
        maxTokens,
      },
    ],
  };
  return {
    intent: label.intent,
    complexity,
    recommendedStrategy,
    priority: routing.priority,
    requiresTools: routing.requiresTools,
    confidence: label.margin,
    confidenceScore: {
      value: label.margin,
      kind: 'heuristic',
      calibrationStatus: 'uncalibrated',
      sourceHint: label.source === 'local' ? 'local-classifier' : 'triage-decision-cache',
    },
    reason: label.source === 'local' ? `Local classifier (margin ${label.margin.toFixed(2)})` : 'Cached triage label for the same prompt',
    source: 'heuristic',
    costUsd: 0,
    executionPlan,
  };
}
