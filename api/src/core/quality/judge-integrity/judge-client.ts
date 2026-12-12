// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Judge transport of the objective-verifier calibration, with the spend controls.
 *
 * The client is injected: tests use simulated judges, the CLI wraps the native-baseline client
 * (vendor APIs, keys only from `BASELINE_<PROVIDER>_API_KEY`). Every call has a cost ceiling
 * (`maxCostPerCallUsd`): the worst case (prompt tokens, over-estimated at 3 characters per token,
 * plus the output cap, at the caller's prices) must fit, and the output cap shrinks to make it fit
 * or the call is refused. The run has a total ceiling (`maxSpendUsd`): a call whose worst case would
 * cross it is not made. A call whose vendor reported no usage is charged at its worst case.
 */

import type { BaselineProvider, NativeBaselineClient } from '@/core/experiment/native-baseline/native-baseline-client';
import { modelFamilies } from './judge-family';

export interface TokenPrice {
  /** USD per million input tokens. */
  inputPerMtok: number;
  /** USD per million output tokens. */
  outputPerMtok: number;
}

export interface JudgeModel {
  provider: BaselineProvider;
  model: string;
  price: TokenPrice;
}

export interface JudgeCall {
  judge: JudgeModel;
  system: string;
  user: string;
  maxOutputTokens: number;
}

export interface JudgeCallResult {
  ok: boolean;
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
  servedModel: string | null;
  error?: string;
}

export type JudgeClient = (call: JudgeCall) => Promise<JudgeCallResult>;

export const judgeLabel = (judge: Pick<JudgeModel, 'provider' | 'model'>): string => `${judge.provider}/${judge.model}`;

/** The judge's family; the native providers are all first-party, so it always resolves. */
export function judgeFamily(judge: Pick<JudgeModel, 'provider' | 'model'>): string {
  const families = [...modelFamilies({ id: judge.model, provider: judge.provider })];
  return families.length > 0 ? families.sort().join('+') : judge.provider;
}

/** Over-estimate of prompt tokens used for the ceilings (the estimate for the budget uses 4). */
const worstCaseTokens = (chars: number): number => Math.ceil(chars / 3);

const costUsd = (price: TokenPrice, inputTokens: number, outputTokens: number): number =>
  (inputTokens * price.inputPerMtok + outputTokens * price.outputPerMtok) / 1_000_000;

export interface SpendLimits {
  maxSpendUsd: number;
  maxCostPerCallUsd: number;
  /** Smallest output cap worth calling with; below it the call is refused. Default 64. */
  minOutputTokens?: number;
}

type Admission =
  | { admitted: true; maxOutputTokens: number; worstCaseUsd: number }
  | { admitted: false; reason: 'over_max_cost' | 'over_max_spend' };

export class SpendGuard {
  spentUsd = 0;
  stopped = false;

  constructor(private readonly limits: SpendLimits) {}

  admit(call: JudgeCall): Admission {
    const price = call.judge.price;
    const promptUsd = costUsd(price, worstCaseTokens(call.system.length + call.user.length), 0);
    const room = this.limits.maxCostPerCallUsd - promptUsd;
    const affordable = price.outputPerMtok > 0 ? Math.floor((room * 1_000_000) / price.outputPerMtok) : call.maxOutputTokens;
    const maxOutputTokens = Math.min(call.maxOutputTokens, affordable);
    if (room <= 0 || maxOutputTokens < (this.limits.minOutputTokens ?? 64)) return { admitted: false, reason: 'over_max_cost' };
    const worstCaseUsd = promptUsd + costUsd(price, 0, maxOutputTokens);
    if (this.spentUsd + worstCaseUsd > this.limits.maxSpendUsd) {
      this.stopped = true;
      return { admitted: false, reason: 'over_max_spend' };
    }
    return { admitted: true, maxOutputTokens, worstCaseUsd };
  }

  record(call: JudgeCall, result: JudgeCallResult, worstCaseUsd: number): number {
    const measured =
      result.inputTokens !== null && result.outputTokens !== null ? costUsd(call.judge.price, result.inputTokens, result.outputTokens) : worstCaseUsd;
    this.spentUsd += measured;
    return measured;
  }
}

/** Adapter over the native-baseline client: one attempt, temperature 0, the vendor's own API. */
export function createNativeJudgeClient(native: NativeBaselineClient): JudgeClient {
  return async (call) => {
    const result = await native.call({
      provider: call.judge.provider,
      model: call.judge.model,
      system: call.system,
      prompt: call.user,
      maxOutputTokens: call.maxOutputTokens,
      temperature: 0,
    });
    return {
      ok: result.ok,
      text: result.text,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      servedModel: result.servedModel,
      ...(result.failure ? { error: `${result.failure.kind}: ${result.failure.message}` } : {}),
    };
  };
}
