// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Boot guard for the federation shared-secret (HS256) verification path.
 *
 * `AUTH_FEDERATION_SYMMETRIC_DISABLED=true` declares that the shared-secret path must be off. The
 * verifier then ignores the shared secret, and in production a configuration that still enables the
 * fallback (`AUTH_FEDERATION_ALLOW_HS256_FALLBACK=true`) is contradictory, so it fails the boot
 * instead of being resolved silently in one direction.
 */

export interface FederationSymmetricBootInput {
  environment: string;
  symmetricDisabled: boolean;
  allowSharedSecretFallback: boolean;
}

export function collectFederationSymmetricBootErrors(
  input: FederationSymmetricBootInput
): string[] {
  if (input.environment !== 'production') {
    return [];
  }
  if (input.symmetricDisabled && input.allowSharedSecretFallback) {
    return [
      'AUTH_FEDERATION_SYMMETRIC_DISABLED=true conflicts with AUTH_FEDERATION_ALLOW_HS256_FALLBACK=true: ' +
        'set AUTH_FEDERATION_ALLOW_HS256_FALLBACK=false (federated tokens must be verified through JWKS only)',
    ];
  }
  return [];
}
