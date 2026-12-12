// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Federation token policy: which federated tokens may authenticate the API, and the telemetry that
 * tracks how much traffic still relies on the shared-secret (HS256) verification path.
 *
 * The HS256 path validates a token with a secret that every verifier also holds, so a verifier (or
 * anything that can read the secret) can mint tokens as well. Until the issuer signs with an
 * asymmetric key, tokens accepted through that path may only identify a principal that already
 * exists in the database. They never provision users or organizations and never carry roles.
 */

import { Counter, register } from 'prom-client';

/**
 * `token_type` values (issued by the `id` provider) that identify a token usable as an API access
 * credential: its own OIDC access tokens (`access`) and the cross-service exchange token minted for
 * this API (`cross_service`). Everything else (`id`, `refresh`, `service`, `exchanged`, unknown) is
 * a different kind of token and must not authenticate a user request.
 */
const ACCEPTED_FEDERATED_TOKEN_TYPES: ReadonlySet<string> = new Set(['access', 'cross_service']);

/** Keycloak-style `typ` claim values that mark a token as something other than an access token. */
const ID_TOKEN_TYP_VALUES: ReadonlySet<string> = new Set(['id']);
const REFRESH_TOKEN_TYP_VALUES: ReadonlySet<string> = new Set(['refresh', 'offline']);

export type FederatedTokenKindRejection = 'id_token' | 'refresh_token' | 'non_access_token';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Returns why a verified federated token is not an access token, or null when nothing in its claims
 * says so. An ID token issued to the developer portal (`token_type: "id"`, or any token carrying the
 * OIDC-only `nonce` / `at_hash` claims) identifies who logged in to the portal; it is not an
 * authorization to call this API.
 */
export function classifyNonAccessFederatedToken(
  claims: unknown
): FederatedTokenKindRejection | null {
  if (!isRecord(claims)) {
    return null;
  }

  const tokenType = claims.token_type;
  if (tokenType !== undefined) {
    const normalized = typeof tokenType === 'string' ? tokenType.trim().toLowerCase() : '';
    if (normalized === 'id') {
      return 'id_token';
    }
    if (normalized === 'refresh') {
      return 'refresh_token';
    }
    if (!ACCEPTED_FEDERATED_TOKEN_TYPES.has(normalized)) {
      return 'non_access_token';
    }
  }

  if (typeof claims.typ === 'string') {
    const typ = claims.typ.trim().toLowerCase();
    if (ID_TOKEN_TYP_VALUES.has(typ)) {
      return 'id_token';
    }
    if (REFRESH_TOKEN_TYP_VALUES.has(typ)) {
      return 'refresh_token';
    }
  }

  if (claims.nonce !== undefined || claims.at_hash !== undefined) {
    return 'id_token';
  }

  return null;
}

/**
 * Payload `typ` values that positively mark an access token: RFC 9068 (`at+jwt`) and the
 * Keycloak-style `Bearer`.
 */
const ACCESS_TOKEN_TYP_VALUES: ReadonlySet<string> = new Set([
  'at+jwt',
  'application/at+jwt',
  'bearer',
]);

/**
 * True only when the token states, in its own claims (or in the RFC 9068 `typ` header), that it is
 * an access token. Nothing is presumed: a token that carries no type at all is not an access token
 * for this API. `classifyNonAccessFederatedToken` runs first and refuses tokens that declare a
 * different kind; this closes the remaining gap of tokens that declare none.
 */
export function isExplicitFederatedAccessToken(claims: unknown, headerTyp?: unknown): boolean {
  if (typeof headerTyp === 'string' && ACCESS_TOKEN_TYP_VALUES.has(headerTyp.trim().toLowerCase())) {
    return true;
  }
  if (!isRecord(claims)) {
    return false;
  }
  if (typeof claims.token_type === 'string') {
    if (ACCEPTED_FEDERATED_TOKEN_TYPES.has(claims.token_type.trim().toLowerCase())) {
      return true;
    }
  }
  if (claims.token_use === 'access') {
    return true;
  }
  return (
    typeof claims.typ === 'string' && ACCESS_TOKEN_TYP_VALUES.has(claims.typ.trim().toLowerCase())
  );
}

/**
 * Roles a federated token may contribute: only the ones the identity provider assigned for THIS
 * API's client (`resource_access[<clientId>].roles`). Top-level `roles`, `realm_access` and other
 * clients' entries describe permissions in other applications and never become roles here.
 */
export function extractClientScopedFederatedRoles(claims: unknown, clientId: string): string[] {
  if (!isRecord(claims) || !isRecord(claims.resource_access)) {
    return [];
  }
  const entry = claims.resource_access[clientId];
  if (!isRecord(entry) || !Array.isArray(entry.roles)) {
    return [];
  }
  return entry.roles
    .map((role) => (typeof role === 'string' ? role.trim() : ''))
    .filter((role) => role.length > 0);
}

/** True when the token's `aud` claim (string or array) contains `expected`. */
export function federatedAudienceIncludes(aud: unknown, expected: string): boolean {
  if (typeof aud === 'string') {
    return aud === expected;
  }
  return Array.isArray(aud) && aud.some((entry) => entry === expected);
}

/**
 * Collapses a token's audience onto the configured audiences so the metric label stays bounded even
 * when the token was minted by someone holding the secret and names an arbitrary audience.
 */
function bucketFederatedAudience(aud: unknown, knownAudiences: readonly string[]): string {
  const claimed = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  for (const entry of claimed) {
    if (typeof entry === 'string' && knownAudiences.includes(entry)) {
      return entry;
    }
  }
  return claimed.length > 0 ? 'other' : 'none';
}

/** Closed set of outcomes for `ci_federation_symmetric_token_total{outcome}`. */
export type SymmetricFederationOutcome =
  | 'accepted'
  | 'accepted_legacy_provisioning'
  | 'rejected_token_kind'
  | 'rejected_audience'
  | 'rejected_claims'
  | 'rejected_unknown_user'
  | 'rejected_inactive'
  | 'rejected_identity_mismatch';

function getOrCreateCounter(name: string, help: string, labelNames: string[]): Counter<string> {
  const existing = register.getSingleMetric(name);
  if (existing) {
    return existing as Counter<string>;
  }
  return new Counter({ name, help, labelNames, registers: [register] });
}

/**
 * Tokens whose signature verified through the shared-secret path, by outcome and audience. A zero
 * rate for `accepted` and `accepted_legacy_provisioning` over a full token lifetime (the issuer
 * emits 30-day refresh tokens) is the signal that the path can be switched off.
 */
export const symmetricFederationTokenTotal = getOrCreateCounter(
  'ci_federation_symmetric_token_total',
  'Federated tokens validated with the shared HS256 secret, by outcome and audience',
  ['outcome', 'audience']
);

/** Closed set of outcomes for `ci_federation_jwks_token_total{outcome}`. */
export type AsymmetricFederationOutcome =
  | 'accepted'
  | 'rejected_token_kind'
  | 'rejected_untyped'
  | 'rejected_claims';

/**
 * Tokens whose signature verified through the issuer's JWKS, by outcome and audience. The
 * `audience="ailin-dev-portal"` series is the traffic that still depends on the portal audience
 * being accepted (the portal forwards its users' access tokens to public routes because those
 * routes have no internal service-token equivalent yet).
 */
export const asymmetricFederationTokenTotal = getOrCreateCounter(
  'ci_federation_jwks_token_total',
  'Federated tokens validated through the issuer JWKS, by outcome and audience',
  ['outcome', 'audience']
);

export function recordAsymmetricFederationToken(
  outcome: AsymmetricFederationOutcome,
  aud: unknown,
  knownAudiences: readonly string[]
): void {
  try {
    asymmetricFederationTokenTotal
      .labels(outcome, bucketFederatedAudience(aud, knownAudiences))
      .inc();
  } catch {
    // Swallowed on purpose: a metrics fault must not change the authentication result.
  }
}

/** Telemetry must never turn into an authentication failure, so this never throws. */
export function recordSymmetricFederationToken(
  outcome: SymmetricFederationOutcome,
  aud: unknown,
  knownAudiences: readonly string[]
): void {
  try {
    symmetricFederationTokenTotal
      .labels(outcome, bucketFederatedAudience(aud, knownAudiences))
      .inc();
  } catch {
    // Swallowed on purpose: a metrics fault must not change the authentication result.
  }
}
