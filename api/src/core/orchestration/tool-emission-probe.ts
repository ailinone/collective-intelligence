// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Lazy TOOL-EMISSION probe (2026-10-30, wire-v3 follow-up to ci#1005).
 *
 * WHY: the function-calling probe (see function-calling-probe.ts) proves SHAPE
 * ACCEPTANCE — the provider does not reject a tools-carrying request. It
 * structurally cannot prove EMISSION: the probe payload uses `max_tokens: 1`,
 * so no model could ever emit a tool call inside it. The R4.2 audit residual
 * (RE_AUDIT_R4_2_SCORECARD_2026-10-30 §7.1) is exactly the gap between the
 * two: run `8CQa3ZZKDp4LUPhNpqkea` carried `request.tools` + forced
 * `tool_choice` and completed 200 with a clean 0019 contract — but ZERO
 * `tool_call` frames, because the model accepted the shape and answered in
 * plain text. This probe measures the second capability: given tools AND an
 * instruction to use one, does the model actually emit `tool_calls`?
 *
 * DESIGN — same operator principles as the FC probe:
 *   - Probe payload: one plausible dummy tool + an explicit instruction to
 *     call it + `tool_choice: 'auto'` (the common denominator; 'required' is
 *     not universally supported) + enough max_tokens for a call to fit.
 *   - A successful response CONTAINING tool_calls → emits (true).
 *   - A successful response WITHOUT tool_calls → does-not-emit (false). The
 *     instruction is deterministic and the tool is the only sensible answer,
 *     so non-emission under this prompt is behavioral evidence, not noise.
 *   - Explicit tools-not-supported error → false (shared classifier with the
 *     FC probe so the pattern list cannot drift between the two probes).
 *   - Billing/auth/quota/timeout/network → 'provider-dead' (not an emission
 *     verdict; recorded to the operability hub, short negative cache only).
 *   - Anything else → null (inconclusive — caller keeps current behavior).
 *
 * MODE GATE (env `TOOL_EMISSION_PROBE_MODE`, default 'off'):
 *   - 'off'     — no probes are made anywhere (current production behavior).
 *   - 'shadow'  — probes run and are cached/metered/asserted, but the gate
 *                 never rejects a candidate; observe the metric outcomes
 *                 before flipping.
 *   - 'enforce' — a cached/proven `false` rejects the candidate at adapter
 *                 resolution so the strategy walks to its next model.
 * Shadow-first is the §14.3 rule for any new behavioral gate.
 *
 * CACHE: identical shape to the FC probe — Redis db 1 + memory map + in-flight
 * dedup + per-process budget guard. Separate key namespace and a SHORTER TTL
 * (default 3 days): tool support is a static provider feature, but emission
 * behavior can drift with provider-side model updates, so the negative verdict
 * re-validates sooner.
 */

import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { logger } from '@/utils/logger';
import { incrementCounter, observeHistogram, METRIC_NAMES } from '@/core/operability/metrics';
import { isProviderLivenessError } from './probe-liveness-classifier';
import { classifyProbeError } from './function-calling-probe';

const log = logger.child({ component: 'tool-emission-probe' });

/** Capability label for metrics + GAP-A13 assertions (distinct from the FC probe). */
const PROBED_CAPABILITY = 'tool_emission';

export type ToolEmissionVerdict = true | false | null | 'provider-dead';

export type ToolEmissionProbeMode = 'off' | 'shadow' | 'enforce';

/**
 * Read the mode fresh on every gate evaluation (not module-init): the flip
 * off→shadow→enforce is a live §24 operation and must not require a restart
 * to be observable, and must revert the moment the env is cleared.
 */
export function getToolEmissionProbeMode(): ToolEmissionProbeMode {
  const raw = (process.env.TOOL_EMISSION_PROBE_MODE ?? 'off').toLowerCase();
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

const TTL_SECONDS = Number(process.env.TOOL_EMISSION_PROBE_TTL_SECONDS ?? 3 * 24 * 60 * 60);
const PROBE_TIMEOUT_MS = Number(process.env.TOOL_EMISSION_PROBE_TIMEOUT_MS ?? 15_000);
/** Emission needs tokens — one completion, bounded, but enough for a small call. */
const PROBE_MAX_TOKENS = Number(process.env.TOOL_EMISSION_PROBE_MAX_TOKENS ?? 128);
/** Max probes per process lifetime — a runaway must not mint provider calls. */
const MAX_PROBES_PER_PROCESS = Number(process.env.TOOL_EMISSION_PROBE_MAX_PROBES ?? 500);
/** Short memory-only negative cache for null / 'provider-dead' (same rationale as the FC probe). */
const NEGATIVE_TTL_MS = Number(process.env.TOOL_EMISSION_PROBE_NEGATIVE_TTL_MS ?? 10 * 60 * 1000);

const memoryCache = new Map<string, ToolEmissionVerdict>();
const negativeExpiry = new Map<string, number>();
const inFlight = new Map<string, Promise<ToolEmissionVerdict>>();
let probesStarted = 0;
let probeHits = 0;
let probeMisses = 0;

const keyFor = (provider: string, modelId: string): string =>
  `tool-emission-probe:${provider.toLowerCase()}:${modelId.toLowerCase()}`;

/**
 * The probe tool must be PLAUSIBLE: some models decline to emit calls for
 * empty-parameter placeholder tools. A single obvious parameter plus a
 * question that can only be answered through it makes non-emission a
 * behavioral verdict rather than a prompt artifact.
 */
const PROBE_TOOL = {
  type: 'function' as const,
  function: {
    name: 'ailin_emission_probe',
    description:
      'Current weather lookup. Any weather question MUST be answered by calling this tool.',
    parameters: {
      type: 'object' as const,
      properties: {
        location: { type: 'string', description: 'City name, e.g. "Lisbon"' },
      },
      required: ['location'] as string[],
    },
  },
};

const PROBE_MESSAGES = [
  {
    role: 'user' as const,
    content: 'What is the current weather in Lisbon? You must answer by calling the provided tool.',
  },
];

function probeOutcome(verdict: ToolEmissionVerdict): string {
  if (verdict === true) return 'emits';
  if (verdict === false) return 'no-emission';
  if (verdict === 'provider-dead') return 'provider-dead';
  return 'inconclusive';
}

async function readRedis(key: string): Promise<ToolEmissionVerdict | undefined> {
  try {
    const { getGlobalRedisClient } = await import('@/cache/redis-client');
    const raw = await getGlobalRedisClient().get(key);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return undefined;
  } catch {
    return undefined; // Redis down — probe is best-effort
  }
}

async function writeRedis(key: string, verdict: boolean): Promise<void> {
  try {
    const { getGlobalRedisClient } = await import('@/cache/redis-client');
    await getGlobalRedisClient().set(key, verdict ? '1' : '0', 'EX', TTL_SECONDS);
  } catch {
    /* best-effort */
  }
}

/** GAP-A13 — definitive verdicts go to the same append-only assertion log. */
async function persistVerdict(
  provider: string,
  modelId: string,
  supported: boolean
): Promise<void> {
  try {
    const { recordProbeAssertion } = await import('@/capability/assertions/probe-emitter');
    await recordProbeAssertion({
      providerId: provider,
      modelId,
      capability: PROBED_CAPABILITY,
      supported,
    });
  } catch {
    /* best-effort — recordProbeAssertion already logs and never throws */
  }
}

async function recordRouteOutcome(
  provider: string,
  modelId: string,
  success: boolean,
  errorMessage?: string
): Promise<void> {
  try {
    const { getProviderOperabilityHub } = await import('@/core/provider-operability-hub');
    getProviderOperabilityHub().recordRouteExecution(
      provider,
      modelId,
      success,
      success ? 200 : undefined,
      errorMessage
    );
  } catch {
    /* hub unavailable — best-effort */
  }
}

function emittedToolCalls(response: unknown): boolean {
  const choices = (response as { choices?: Array<{ message?: { tool_calls?: unknown[] } }> })
    ?.choices;
  const toolCalls = choices?.[0]?.message?.tool_calls;
  return Array.isArray(toolCalls) && toolCalls.length > 0;
}

async function runProbe(
  adapter: ProviderAdapter,
  provider: string,
  modelId: string
): Promise<ToolEmissionVerdict> {
  probesStarted++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await adapter.chatCompletion(
      {
        model: modelId,
        messages: PROBE_MESSAGES,
        tools: [PROBE_TOOL],
        tool_choice: 'auto',
        max_tokens: PROBE_MAX_TOKENS,
        stream: false,
      },
      { signal: controller.signal }
    );
    await recordRouteOutcome(provider, modelId, true);
    // THE discriminator the FC probe cannot produce: the request succeeded,
    // so shape acceptance is already proven — the only question left is
    // whether the model emitted.
    return emittedToolCalls(response);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const text = message.toLowerCase();
    if (isProviderLivenessError(text)) {
      await recordRouteOutcome(provider, modelId, false, message);
      return 'provider-dead';
    }
    // Explicit tools-not-supported → same conclusion as the FC probe would
    // draw (shared classifier, one pattern list).
    const classified = classifyProbeError(message);
    if (classified === false) {
      await recordRouteOutcome(provider, modelId, true);
      return false;
    }
    return classified; // null — ambiguous
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Get the (cached) tool-EMISSION verdict for a model. Never throws; `null`
 * means inconclusive (caller keeps the current behavior — never empty the
 * chain over a failed probe).
 */
export async function getToolEmissionVerdict(
  adapter: ProviderAdapter,
  provider: string,
  modelId: string
): Promise<ToolEmissionVerdict> {
  const key = keyFor(provider, modelId);

  const mem = memoryCache.get(key);
  if (mem === true || mem === false) {
    probeHits++;
    return mem;
  }
  if (mem !== undefined) {
    const expiresAt = negativeExpiry.get(key) ?? 0;
    if (Date.now() < expiresAt) {
      probeHits++;
      return mem;
    }
    memoryCache.delete(key);
    negativeExpiry.delete(key);
  }

  const remote = await readRedis(key);
  if (remote !== undefined) {
    probeHits++;
    memoryCache.set(key, remote);
    return remote;
  }

  if (probesStarted >= MAX_PROBES_PER_PROCESS) {
    log.warn({ probesStarted }, 'tool-emission probe budget exhausted — returning inconclusive');
    incrementCounter(METRIC_NAMES.CAPABILITY_PROBE_TOTAL, {
      capability: PROBED_CAPABILITY,
      providerId: provider,
      outcome: 'budget-exhausted',
    });
    return null;
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  probeMisses++;
  const probeStartedAt = Date.now();
  const p = runProbe(adapter, provider, modelId)
    .then((verdict): ToolEmissionVerdict => {
      if (verdict === true || verdict === false) {
        memoryCache.set(key, verdict);
        void writeRedis(key, verdict);
        void persistVerdict(provider, modelId, verdict);
      } else {
        memoryCache.set(key, verdict);
        negativeExpiry.set(key, Date.now() + NEGATIVE_TTL_MS);
      }
      log.info(
        { provider, modelId, verdict, probesStarted, hits: probeHits, misses: probeMisses },
        'tool-emission probe completed'
      );
      return verdict;
    })
    .catch((): ToolEmissionVerdict => null)
    .then((verdict): ToolEmissionVerdict => {
      const outcome = probeOutcome(verdict);
      incrementCounter(METRIC_NAMES.CAPABILITY_PROBE_TOTAL, {
        capability: PROBED_CAPABILITY,
        providerId: provider,
        outcome,
      });
      observeHistogram(METRIC_NAMES.CAPABILITY_PROBE_LATENCY_MS, Date.now() - probeStartedAt, {
        capability: PROBED_CAPABILITY,
        outcome,
      });
      return verdict;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, p);
  return p;
}

/** Test helper — reset caches and counters. */
export function resetToolEmissionProbeForTesting(): void {
  memoryCache.clear();
  negativeExpiry.clear();
  inFlight.clear();
  probesStarted = 0;
  probeHits = 0;
  probeMisses = 0;
}
