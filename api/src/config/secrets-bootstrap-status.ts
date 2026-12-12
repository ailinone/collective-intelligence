// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-process record of how the secrets bootstrap went, readable over HTTP.
 *
 * Why this exists: the post-deploy health gate (flexible-cicd.yml) used to
 * confirm the bootstrap by searching `the API service logs` for the line
 * "GCP Secret Manager provider initialized and authenticated". The Swarm
 * manager cannot read the logs of tasks that run on the other node ("incomplete
 * log stream"), so the gate could not prove the bootstrap and degraded to a
 * warning. The process itself always knows the outcome, so it now reports it
 * on `GET /health/live` (routes/health/health-probes.ts) and the gate asks
 * every running replica over the overlay network.
 *
 * What it records: ONE coarse outcome of `SecretsManager.initialize()`
 * (config/secrets-manager.ts), for the configured primary provider:
 *
 *   pending  initialization has not finished in this process (initial state)
 *   ok       the primary provider initialized and authenticated
 *   failed   it did not: the process is running degraded (on a fallback
 *            provider, or on a primary whose initialize() resolved without
 *            authenticating), or the manager threw because every provider
 *            failed
 *
 * `failed` is final for the life of the process: the outcome is recorded once,
 * when `initialize()` settles, and nothing flips it back. With
 * SECRETS_GCP_FAIL_FAST=false a transient Secret Manager error at boot leaves
 * the process serving (it retries secret reads on access) yet reporting
 * `failed` until it is restarted. That is deliberate: the gate asks every
 * replica and does not retry `failed` (scripts/ci/secrets-bootstrap-gate.sh).
 *
 * What it must never hold (the route can be reached by anything that reaches
 * the pod, and the payload is kept safe even if an edge rule exposes it):
 * secret names or values, the cloud project id, the provider id, credential
 * sources, and error messages. Only the state, the provider TYPE (a closed
 * vocabulary such as "gcp" or "env") and the time of the transition are kept;
 * `provider` is validated against a strict pattern so a caller mistake cannot
 * smuggle anything else through.
 *
 * Pure module (no imports) so the health route and its tests can read it
 * without loading the secrets providers, Prisma or the config.
 */

export type SecretsBootstrapState = 'pending' | 'ok' | 'failed';

export interface SecretsBootstrapStatus {
  readonly state: SecretsBootstrapState;
  /** Provider type of the configured primary ("gcp", "env", ...); null while unknown. */
  readonly provider: string | null;
  /** ISO-8601 time of the transition to `ok` or `failed`; null while pending. */
  readonly at: string | null;
}

const PROVIDER_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

const PENDING: SecretsBootstrapStatus = Object.freeze({
  state: 'pending',
  provider: null,
  at: null,
});

let current: SecretsBootstrapStatus = PENDING;

function coarseProvider(provider: string | null | undefined): string | null {
  if (typeof provider !== 'string') {
    return null;
  }
  const normalized = provider.trim().toLowerCase();
  return PROVIDER_TYPE_PATTERN.test(normalized) ? normalized : 'unknown';
}

/**
 * Records the outcome of the secrets bootstrap of this process. `provider` is
 * the TYPE of the configured primary provider, never its id. The last call
 * wins (the manager initializes once per process).
 */
export function recordSecretsBootstrapOutcome(
  outcome: { ok: boolean; provider: string | null | undefined },
  now: Date = new Date()
): void {
  current = Object.freeze({
    state: outcome.ok ? 'ok' : 'failed',
    provider: coarseProvider(outcome.provider),
    at: now.toISOString(),
  });
}

/** Snapshot for the health route: three fixed keys, safe to serialize as-is. */
export function getSecretsBootstrapStatus(): SecretsBootstrapStatus {
  return current;
}

/** Test helper: back to the initial `pending` state. */
export function resetSecretsBootstrapStatusForTests(): void {
  current = PENDING;
}
