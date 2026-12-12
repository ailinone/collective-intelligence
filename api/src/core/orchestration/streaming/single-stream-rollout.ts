// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Rollout of the single-model stream into the engine (R1-03).
 *
 * The chat route used to run the single-model stream itself; the engine now
 * runs it inside `executeStream` when handed a sink. Both reach the same
 * `runSingleModelStream`, so the only difference is the engine's entry
 * (strategy gate backstop, strategy check). The switch is per request:
 *
 *   CHAT_SINGLE_STREAM_EXECUTION
 *     `route`  (default) the route calls the single-model stream directly.
 *     `shadow` a share of requests (CHAT_SINGLE_STREAM_ENGINE_SHARE, default
 *              0.05) goes through the engine, the rest through the route.
 *              Both record `ci_chat_single_stream_*` by `execution_path`, so
 *              TTFB and the outcome / output-size distributions of the two
 *              entries can be compared on live traffic before promotion.
 *              Nothing runs twice: a duplicate provider call per request would
 *              double the spend.
 *     `engine` every single-model stream goes through `executeStream`.
 *
 * An unknown value is the default (`route`).
 */

export type SingleStreamExecutionMode = 'route' | 'shadow' | 'engine';
export type SingleStreamExecutionPath = 'route' | 'engine';

const DEFAULT_ENGINE_SHARE = 0.05;

export function resolveSingleStreamExecutionMode(
  env: NodeJS.ProcessEnv = process.env
): SingleStreamExecutionMode {
  const raw = env.CHAT_SINGLE_STREAM_EXECUTION?.trim().toLowerCase();
  return raw === 'shadow' || raw === 'engine' ? raw : 'route';
}

/** Share of `shadow` traffic served through the engine, clamped to [0, 1]. */
export function resolveSingleStreamEngineShare(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAT_SINGLE_STREAM_ENGINE_SHARE;
  if (raw === undefined || raw.trim() === '') return DEFAULT_ENGINE_SHARE;
  const share = Number(raw);
  if (!Number.isFinite(share)) return DEFAULT_ENGINE_SHARE;
  return Math.min(1, Math.max(0, share));
}

/** Which entry serves this request. `random` is injectable for tests. */
export function selectSingleStreamExecutionPath(
  env: NodeJS.ProcessEnv = process.env,
  random: () => number = Math.random
): SingleStreamExecutionPath {
  const mode = resolveSingleStreamExecutionMode(env);
  if (mode === 'engine') return 'engine';
  if (mode === 'route') return 'route';
  return random() < resolveSingleStreamEngineShare(env) ? 'engine' : 'route';
}
