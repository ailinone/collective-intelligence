// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Collective strategies eligible for automatic streaming (R2-18).
 *
 * An `auto` streaming request always runs `single` today. This policy may
 * instead pick a streaming-capable family (the cost cascade, or consensus when
 * CONSENSUS_STREAM_MODE=early_exit) for the request's task class, only when
 * every condition holds:
 *
 *   1. the evidence gate (R2-11) has admitted the family for that class: the
 *      paired gain over single, measured and not synthetic, passes
 *      Benjamini-Hochberg at 5% FDR. With the gate off there is no proof, so
 *      the answer is single;
 *   2. its expected time to first token, as a multiple of single's (the
 *      cascade streams its first rung, consensus early-exit waits for the
 *      first verified voter), is within STREAMING_COLLECTIVE_MAX_TTFB_RATIO;
 *   3. the client declared `max_cost` (the ceiling is always the client's);
 *      the engine's round and COGS guards keep the run under it.
 *
 *   STREAMING_COLLECTIVE_POLICY
 *     off      (default) single, as before; nothing is consulted.
 *     shadow   the decision is computed and counted
 *              (`ci_streaming_collective_policy_total`), the request is not
 *              touched: the A/B arms and their traffic share come from here.
 *     enforce  an eligible family replaces `auto` on this request.
 *
 * Off by default, and the acceptance (an A/B with intervals showing quality at
 * least that of single and cost per request no higher in at least three task
 * classes) has not run: no evidence file with real pairs exists, so even in
 * enforce every request stays on single.
 */

import { Counter, register } from 'prom-client';
import { readMode, readNumber } from '@/config/env-registry';
import type { ChatRequest } from '@/types';
import { evaluateEvidenceGate } from '../strategy-evidence-gate';
import { governanceRow } from '../strategy-governance';
import { consensusStreamsEarly } from '../strategies/consensus/consensus-early-exit-stream';
import { classifyLocally } from './local-triage-classifier';

/** Expected first-token time as a multiple of single's (assumption, to be replaced by the A/B's TTFB). */
const TTFB_RATIO: Readonly<Record<string, number>> = { 'cost-cascade': 1.0, consensus: 1.5 };

interface StreamingPolicyDecision {
  mode: 'off' | 'shadow' | 'enforce';
  strategy: string;
  reason: string;
}

function counter(): Counter<string> {
  const name = 'ci_streaming_collective_policy_total';
  const existing = register.getSingleMetric(name);
  if (existing) return existing as Counter<string>;
  return new Counter({ name, help: 'Automatic streaming strategy decisions, by mode, strategy and reason', labelNames: ['mode', 'strategy', 'reason'] as const, registers: [register] });
}

function lastUserText(request: ChatRequest): string {
  const user = [...(request.messages ?? [])].reverse().find((m) => m.role === 'user');
  return typeof user?.content === 'string' ? user.content : '';
}

function eligible(family: string, taskClass: string, request: ChatRequest, env: NodeJS.ProcessEnv): string | undefined {
  if (family === 'consensus' && !consensusStreamsEarly(env)) return 'consensus does not stream';
  const evidence = evaluateEvidenceGate(family, taskClass, { env });
  if (!evidence.applies || evidence.estimate?.verdict !== 'collective') return 'no admitted evidence';
  if ((TTFB_RATIO[family] ?? Infinity) > (readNumber('STREAMING_COLLECTIVE_MAX_TTFB_RATIO', env) ?? 1.5)) return 'first-token budget';
  // The ceiling is the client's (owner decision): without a declared max_cost a
  // collective is never chosen for it; with one, the engine's round and COGS
  // guards hold the run under it.
  if (!(typeof request.max_cost === 'number' && request.max_cost > 0)) return 'cost budget';
  if (!governanceRow(family)?.collective) return 'not governed';
  return undefined;
}

/** The strategy for an automatic streaming request. Pure apart from the counter. */
export function decideStreamingStrategy(request: ChatRequest, env: NodeJS.ProcessEnv = process.env): StreamingPolicyDecision {
  const raw = readMode('STREAMING_COLLECTIVE_POLICY', env);
  const mode = raw === 'shadow' || raw === 'enforce' ? raw : 'off';
  if (mode === 'off') return { mode, strategy: 'single', reason: 'policy off' };
  if (request.strategy && request.strategy !== 'auto') return { mode, strategy: String(request.strategy), reason: 'explicit strategy' };
  const text = lastUserText(request);
  const local = classifyLocally({ lastUserText: text, totalChars: text.length, hasStructuredContent: false, hasTools: !!request.tools?.length, mediaRequested: false });
  const taskClass = local.verdict === 'classified' && local.intent ? local.intent : 'general';
  const refusals: string[] = [];
  for (const family of Object.keys(TTFB_RATIO)) {
    const refusal = eligible(family, taskClass, request, env);
    if (!refusal) {
      counter().inc({ mode, strategy: family, reason: 'eligible' });
      return { mode, strategy: family, reason: `evidence admitted ${family} for ${taskClass}` };
    }
    refusals.push(`${family}: ${refusal}`);
  }
  counter().inc({ mode, strategy: 'single', reason: refusals.every((r) => r.endsWith('no admitted evidence') || r.endsWith('does not stream')) ? 'no evidence' : 'budget' });
  return { mode, strategy: 'single', reason: refusals.join('; ') };
}

/** Applies the decision to the request in enforce mode; returns it either way. */
export function applyStreamingCollectivePolicy(request: ChatRequest, env: NodeJS.ProcessEnv = process.env): StreamingPolicyDecision {
  const decision = decideStreamingStrategy(request, env);
  if (decision.mode === 'enforce' && decision.strategy !== 'single' && (!request.strategy || request.strategy === 'auto')) {
    request.strategy = decision.strategy as ChatRequest['strategy'];
  }
  return decision;
}
