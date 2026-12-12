// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Production boot guard for the federation shared-secret path.
 *
 * With `AUTH_FEDERATION_SYMMETRIC_DISABLED=true` the shared-secret path must be off, so a production
 * configuration that still enables `AUTH_FEDERATION_ALLOW_HS256_FALLBACK` is contradictory and must
 * fail the boot rather than be resolved silently in one direction.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectFederationSymmetricBootErrors } from '@/config/federation-boot-guard';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('collectFederationSymmetricBootErrors', () => {
  it('fails in production when the shutdown switch is on and the fallback is still enabled', () => {
    const errors = collectFederationSymmetricBootErrors({
      environment: 'production',
      symmetricDisabled: true,
      allowSharedSecretFallback: true,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/AUTH_FEDERATION_SYMMETRIC_DISABLED/);
    expect(errors[0]).toMatch(/AUTH_FEDERATION_ALLOW_HS256_FALLBACK/);
  });

  it.each([
    ['production', true, false],
    ['production', false, true],
    ['production', false, false],
    ['development', true, true],
    ['test', true, true],
  ])(
    'accepts environment=%s symmetricDisabled=%s fallback=%s',
    (environment, disabled, fallback) => {
      expect(
        collectFederationSymmetricBootErrors({
          environment,
          symmetricDisabled: disabled,
          allowSharedSecretFallback: fallback,
        })
      ).toEqual([]);
    }
  );
});

describe('validateConfig wiring', () => {
  async function validationMessage(env: Record<string, string>): Promise<string> {
    vi.resetModules();
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    const { validateConfig } = await import('@/config');
    try {
      validateConfig();
      return '';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  it('reports the conflict at boot in production', async () => {
    const message = await validationMessage({
      NODE_ENV: 'production',
      AUTH_FEDERATION_SYMMETRIC_DISABLED: 'true',
      AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'true',
    });
    expect(message).toMatch(/AUTH_FEDERATION_SYMMETRIC_DISABLED=true conflicts/);
  });

  it('does not report it once the fallback is off', async () => {
    const message = await validationMessage({
      NODE_ENV: 'production',
      AUTH_FEDERATION_SYMMETRIC_DISABLED: 'true',
      AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'false',
    });
    expect(message).not.toMatch(/AUTH_FEDERATION_SYMMETRIC_DISABLED/);
  });

  it('does not report it outside production', async () => {
    const message = await validationMessage({
      NODE_ENV: 'development',
      AUTH_FEDERATION_SYMMETRIC_DISABLED: 'true',
      AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'true',
    });
    expect(message).not.toMatch(/AUTH_FEDERATION_SYMMETRIC_DISABLED/);
  });
});
