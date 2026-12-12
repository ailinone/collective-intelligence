// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Voter fan-out with early exit and cancellation (R2-14).
 *
 * Every voter runs with its own AbortController, linked to the caller's
 * signal. The fan-out stops at the first voter an objective verifier passes,
 * or as soon as a strict majority of ALL voters (not of those that answered:
 * two equal answers out of five are not a consensus, CI1 F7) gave the same
 * short answer. The voters still running are aborted and awaited for a short
 * grace, and the result says how many were still in flight after it, so "0
 * calls in flight after early exit" is a measured number, not a hope.
 *
 * Without a verifier hit or a majority the fan-out runs to the end and
 * returns no winner; the caller then goes through the full consensus
 * pipeline (evaluator, outliers, synthesis) instead.
 *
 * Pure orchestration: the voters, the verifier and the clock are injected.
 */

export interface VoterOutcome {
  content: string;
  model: string;
  costUsd: number;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export interface Voter {
  id: string;
  run: (signal: AbortSignal) => Promise<VoterOutcome>;
}

interface EarlyExitInput {
  voters: readonly Voter[];
  /** Objective check of one voter's answer (answer check, JSON schema...). */
  verify?: (content: string) => boolean;
  parentSignal?: AbortSignal;
  /** How long aborted voters get to settle before they count as in flight. */
  graceMs?: number;
}

export interface EarlyExitResult {
  winner?: { id: string; outcome: VoterOutcome; reason: 'verified' | 'majority' };
  completed: Array<{ id: string; outcome: VoterOutcome }>;
  failed: string[];
  aborted: string[];
  inFlightAfterExit: number;
}

/** Answers this long or shorter are compared for a majority; longer texts never agree verbatim. */
const MAX_MAJORITY_CHARS = 200;

export function normalizeVote(content: string): string | undefined {
  const text = content.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!]+$/, '');
  return text.length > 0 && text.length <= MAX_MAJORITY_CHARS ? text : undefined;
}

interface Running {
  voter: Voter;
  controller: AbortController;
  settled: boolean;
  promise: Promise<void>;
}

export async function runVotersWithEarlyExit(input: EarlyExitInput): Promise<EarlyExitResult> {
  const majority = Math.floor(input.voters.length / 2) + 1;
  const result: EarlyExitResult = { completed: [], failed: [], aborted: [], inFlightAfterExit: 0 };
  const votes = new Map<string, string[]>();
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => (resolveExit = resolve));

  const decide = (id: string, outcome: VoterOutcome): void => {
    if (result.winner) return;
    if (input.verify?.(outcome.content)) {
      result.winner = { id, outcome, reason: 'verified' };
      return resolveExit();
    }
    const key = normalizeVote(outcome.content);
    if (key === undefined) return;
    const group = [...(votes.get(key) ?? []), id];
    votes.set(key, group);
    if (group.length >= majority) {
      const first = result.completed.find((c) => c.id === group[0]);
      if (first) result.winner = { id: first.id, outcome: first.outcome, reason: 'majority' };
      resolveExit();
    }
  };

  const running: Running[] = input.voters.map((voter) => {
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(input.parentSignal?.reason);
    input.parentSignal?.addEventListener('abort', onParentAbort, { once: true });
    const entry: Running = { voter, controller, settled: false, promise: Promise.resolve() };
    entry.promise = voter
      .run(controller.signal)
      .then(
        (outcome) => {
          if (controller.signal.aborted) return;
          result.completed.push({ id: voter.id, outcome });
          decide(voter.id, outcome);
        },
        () => {
          if (!controller.signal.aborted) result.failed.push(voter.id);
        }
      )
      .finally(() => {
        entry.settled = true;
        input.parentSignal?.removeEventListener('abort', onParentAbort);
      });
    return entry;
  });

  await Promise.race([exited, Promise.allSettled(running.map((r) => r.promise))]);
  const stillRunning = running.filter((r) => !r.settled);
  for (const r of stillRunning) {
    r.controller.abort(new Error('consensus early exit'));
    result.aborted.push(r.voter.id);
  }
  if (stillRunning.length > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, input.graceMs ?? 2000)));
    await Promise.race([Promise.allSettled(stillRunning.map((r) => r.promise)), grace]);
    if (timer) clearTimeout(timer);
  }
  result.inFlightAfterExit = running.filter((r) => !r.settled).length;
  return result;
}

/** The winner's text as stream chunks of `size` characters (a word boundary when one is near). */
export function splitForStream(content: string, size = 64): string[] {
  const parts: string[] = [];
  let rest = content;
  while (rest.length > size) {
    const space = rest.lastIndexOf(' ', size);
    const cut = space > size / 2 ? space + 1 : size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) parts.push(rest);
  return parts;
}
