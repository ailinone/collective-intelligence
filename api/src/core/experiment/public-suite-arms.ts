// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Arms, tasks and graders of the public-suite harness (R1-20).
 *
 * Adapters only: the transports are injected (`BaselineHttpClient`), so every arm runs against
 * a simulated client in tests. Nothing here reads a key or opens a connection by itself.
 */

import type { ExperimentTask } from './experiment-types';
import {
  loadGsm8kTasks,
  loadHumanEvalPlusTasks,
  loadLiveBenchReasoningTasks,
} from './experiment-dataset-loader';
import {
  createFetchHttpClient,
  type BaselineHttpClient,
  type BaselineProvider,
  type BaselineReasoningEffort,
  type NativeBaselineClient,
} from './native-baseline/native-baseline-client';
import type { ArmId, ArmOutcome, ArmPrice, Grader, HarnessArm, SuiteId, SuiteTask } from './public-suite-harness';
import { oracleKeysIn } from './arm-oracle-guard';

// ─── Tasks and grader ───────────────────────────────────────────────────────

export interface LoadedSuite {
  tasks: SuiteTask[];
  raw: Map<string, ExperimentTask>;
}

const LOADERS: Record<SuiteId, (opts: { limit?: number }) => ExperimentTask[]> = {
  gsm8k: loadGsm8kTasks,
  'humaneval-plus': loadHumanEvalPlusTasks,
  'livebench-reasoning': loadLiveBenchReasoningTasks,
};

/** The vendored suite, in file order; `limit` takes a deterministic prefix. */
export function loadSuite(suite: SuiteId, limit?: number): LoadedSuite {
  const loaded = LOADERS[suite](typeof limit === 'number' ? { limit } : {});
  const raw = new Map<string, ExperimentTask>();
  const tasks = loaded.map((task) => {
    const id = String(task.index);
    raw.set(id, task);
    return { id, prompt: task.prompt };
  });
  return { tasks, raw };
}

/** Mean prompt tokens of a loaded suite, at 4 characters per token (an estimate, labelled as one). */
export function meanPromptTokens(suite: LoadedSuite): number {
  if (suite.tasks.length === 0) return 0;
  const chars = suite.tasks.reduce((acc, t) => acc + t.prompt.length, 0);
  return chars / suite.tasks.length / 4;
}

/**
 * The runner's objective graders: answer check (GSM8K), sandboxed code (HumanEval+), ground-truth
 * scorer (LiveBench). Loaded on demand because the runner pulls in the database client.
 */
export async function createRunnerGrader(raw: ReadonlyMap<string, ExperimentTask>): Promise<Grader> {
  const { scoreSuiteResponse } = await import('./experiment-runner');
  return async (task, text) => {
    const source = raw.get(task.id);
    if (!source) throw new Error(`no source task for ${task.id}`);
    return scoreSuiteResponse(text, source);
  };
}

// ─── Native baseline arm ────────────────────────────────────────────────────

export interface NativeArmOptions {
  /** Defaults to 'native-single'; the R2-16/R2-17 harnesses run several native arms. */
  id?: ArmId;
  client: NativeBaselineClient;
  provider: BaselineProvider;
  model: string;
  reasoningEffort?: BaselineReasoningEffort;
  maxOutputTokens?: number;
  /** USD per million tokens, from the caller. Without it the arm's cost is not measurable. */
  price?: ArmPrice;
  system?: string;
}

export function createNativeArm(options: NativeArmOptions): HarnessArm {
  return {
    id: options.id ?? 'native-single',
    label: `${options.model} (native ${options.provider} API)`,
    async run(task): Promise<ArmOutcome> {
      const result = await options.client.call({
        provider: options.provider,
        model: options.model,
        prompt: task.prompt,
        ...(options.system ? { system: options.system } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
      });
      const confirmed = result.identity === 'exact' || result.identity === 'snapshot';
      const costUsd =
        options.price && result.usage.inputTokens !== null && result.usage.outputTokens !== null
          ? (result.usage.inputTokens * options.price.inputPerMtok +
              result.usage.outputTokens * options.price.outputPerMtok) /
            1_000_000
          : null;
      const infraFailure = result.failure !== null && result.failure.kind !== 'identity_mismatch';
      return {
        text: result.text,
        ok: result.ok,
        failureKind: result.failure ? (result.failure.kind === 'identity_mismatch' ? 'identity' : 'infra') : null,
        ...(result.failure ? { error: result.failure.message } : {}),
        servedModel: result.servedModel,
        // An infrastructure failure says nothing about identity. An answer whose vendor reported
        // no model, or another one, has not confirmed the model asked for.
        identityConfirmed: infraFailure ? null : confirmed,
        costUsd,
        latencyMs: result.latencyMs,
        totalTokens: result.usage.totalTokens,
        rawBodySha256: result.rawBodySha256,
      };
    },
  };
}

// ─── Gateway arms ───────────────────────────────────────────────────────────

export interface GatewayArmOptions {
  id: ArmId;
  label: string;
  http: BaselineHttpClient;
  /** `https://host` of the gateway. `http` is accepted only for loopback. */
  baseUrl: string;
  apiKey: string;
  /** Request fields that define the arm, e.g. `{ model: 'auto', strategy: 'single' }`. */
  body: Record<string, unknown>;
  /** The client's own cost ceiling (`max_cost`) sent with every request. */
  maxCostUsd: number;
  timeoutMs?: number;
  now?: () => number;
}

export function assertGatewayUrl(baseUrl: string): URL {
  const url = new URL(baseUrl);
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('the gateway URL must be https (http is accepted for loopback only)');
  }
  if (url.username || url.password) throw new Error('the gateway URL must not carry credentials');
  return url;
}

export function createGatewayArm(options: GatewayArmOptions): HarnessArm {
  const url = assertGatewayUrl(options.baseUrl);
  // R1-13: an evaluated arm never carries the grader's specification.
  const oracle = oracleKeysIn(options.body);
  if (oracle.length > 0) {
    throw new Error(`the arm ${options.id} would send the grader's specification (${oracle.join(', ')})`);
  }
  const endpoint = `${url.origin}/v1/chat/completions`;
  const now = options.now ?? Date.now;
  return {
    id: options.id,
    label: options.label,
    async run(task): Promise<ArmOutcome> {
      const started = now();
      const failed = (error: string, extra: Partial<ArmOutcome> = {}): ArmOutcome => ({
        text: '',
        ok: false,
        failureKind: 'infra',
        error,
        servedModel: null,
        identityConfirmed: null,
        costUsd: null,
        latencyMs: now() - started,
        totalTokens: null,
        ...extra,
      });
      let response;
      try {
        response = await options.http.post({
          url: endpoint,
          headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            ...options.body,
            messages: [{ role: 'user', content: task.prompt }],
            stream: false,
            no_cache: true,
            max_cost: options.maxCostUsd,
          }),
          timeoutMs: options.timeoutMs ?? 300_000,
        });
      } catch (error) {
        return failed(error instanceof Error ? error.message.replace(options.apiKey, '[redacted]') : String(error));
      }
      if (response.status < 200 || response.status >= 300) {
        return failed(`HTTP ${response.status}: ${response.bodyText.replace(options.apiKey, '[redacted]').slice(0, 300)}`);
      }
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(response.bodyText) as Record<string, unknown>;
      } catch {
        return failed('the gateway response is not JSON');
      }
      const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
      const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
      const text = typeof message.content === 'string' ? message.content : '';
      const usage = (json.usage ?? {}) as Record<string, unknown>;
      const totalTokens = typeof usage.total_tokens === 'number' ? usage.total_tokens : null;
      const meta = (json.ailin_metadata ?? {}) as Record<string, unknown>;
      if (text.startsWith('[DEGRADED]')) return failed('the gateway returned the degraded placeholder');
      if (!text.trim()) return failed('the gateway response carried no text');
      if (!totalTokens) return failed('the gateway reported zero tokens, so no provider produced this answer');
      return {
        text,
        ok: true,
        failureKind: null,
        servedModel: typeof meta.resolved_model === 'string' ? meta.resolved_model : null,
        identityConfirmed: null,
        costUsd: typeof meta.cost_usd === 'number' && meta.cost_usd > 0 ? meta.cost_usd : null,
        latencyMs: now() - started,
        totalTokens,
      };
    },
  };
}

export { createFetchHttpClient };
