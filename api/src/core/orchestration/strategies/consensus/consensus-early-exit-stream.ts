// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Streaming consensus: the best verified voter, with early exit (R2-14).
 *
 *   CONSENSUS_STREAM_MODE
 *     off         (default) consensus does not stream: the engine runs
 *                 execute() and sends the whole answer at the end.
 *     early_exit  the voters run in parallel, each cancellable; the first one
 *                 an objective verifier (the request's answer check) passes,
 *                 or a strict majority of identical short answers, ends the
 *                 fan-out, the rest are aborted, and that answer is streamed.
 *                 Without either signal the full pipeline runs (evaluator,
 *                 outliers, synthesis: the same execute()) and its answer is
 *                 sent as one chunk, so an unverified answer never skips the
 *                 evaluation.
 *
 * Off by default: no measurement says the early answer is as good as the
 * synthesized one outside the verified case, and the time to first token is
 * still the time of the first verified voter's full answer (voters do not
 * stream), not the voter's own first token.
 */

import { readMode } from '@/config/env-registry';
import type { ChatRequest, ChatResponse, Model, OrchestrationResult } from '@/types';
import { runVotersWithEarlyExit, splitForStream, type EarlyExitResult, type VoterOutcome } from './early-exit-fanout';

export function consensusStreamsEarly(env: NodeJS.ProcessEnv = process.env): boolean {
  return readMode('CONSENSUS_STREAM_MODE', env) === 'early_exit';
}

interface EarlyExitStreamDeps {
  selectVoters: () => Promise<Model[]>;
  runVoter: (model: Model, signal: AbortSignal) => Promise<VoterOutcome>;
  verify?: (content: string) => boolean;
  fullExecute: () => Promise<OrchestrationResult>;
  signal?: AbortSignal;
  /** Receives the fan-out result (observability and tests). */
  onFanout?: (fanout: EarlyExitResult) => void;
}

function chunk(id: string, model: string, content: string | undefined, final?: { usage: ChatResponse['usage']; metadata: Record<string, unknown> }): ChatResponse {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: content === undefined ? {} : { content }, finish_reason: final ? 'stop' : null }],
    ...(final ? { usage: final.usage, ailin_metadata: final.metadata } : {}),
  } as ChatResponse;
}

function totalUsage(fanout: EarlyExitResult): NonNullable<ChatResponse['usage']> {
  let prompt = 0;
  let completion = 0;
  for (const { outcome } of fanout.completed) {
    prompt += outcome.usage?.prompt_tokens ?? 0;
    completion += outcome.usage?.completion_tokens ?? 0;
  }
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

export async function* streamConsensusWithEarlyExit(deps: EarlyExitStreamDeps): AsyncGenerator<ChatResponse, void, unknown> {
  const models = await deps.selectVoters();
  const fanout =
    models.length >= 3
      ? await runVotersWithEarlyExit({
          voters: models.map((model) => ({ id: model.id, run: (signal) => deps.runVoter(model, signal) })),
          verify: deps.verify,
          parentSignal: deps.signal,
        })
      : undefined;
  if (fanout) deps.onFanout?.(fanout);
  if (!fanout?.winner) {
    const result = await deps.fullExecute();
    yield result.finalResponse;
    return;
  }
  const { winner } = fanout;
  const id = `consensus-${winner.id}-${Date.now()}`;
  for (const part of splitForStream(winner.outcome.content)) yield chunk(id, winner.outcome.model, part);
  yield chunk(id, winner.outcome.model, undefined, {
    usage: totalUsage(fanout),
    metadata: {
      type: 'consensus_early_exit',
      reason: winner.reason,
      voters: models.length,
      completed: fanout.completed.length,
      aborted: fanout.aborted.length,
      in_flight_after_exit: fanout.inFlightAfterExit,
      cost_usd: fanout.completed.reduce((sum, c) => sum + c.outcome.costUsd, 0),
    },
  });
}

/** Voter request: the consensus voter system prompt in front of the client's messages. */
export function earlyExitVoterRequest(request: ChatRequest, systemPrompt: string): ChatRequest {
  return { ...request, stream: false, messages: [{ role: 'system', content: systemPrompt }, ...request.messages] };
}
