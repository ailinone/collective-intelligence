// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The REAL GcpSecretsProvider decides whether the secrets bootstrap is
 * reported as ok or failed on GET /health/live: `authenticated` must turn true
 * exactly when the Secret Manager call of initialize() succeeded, and stay
 * false on every path where initialize() resolved (or threw) without it.
 *
 * The manager tests in secrets-manager-bootstrap-status.test.ts use fake
 * providers with an injected getter, so they cannot notice if the getter is
 * renamed, dropped or moved. SecretsManager treats an absent getter as "no
 * notion of authentication" (fail-open), which is exactly the best-effort GCP
 * case the flag exists for. The last block therefore wires the real provider
 * into the real manager and checks the status the gate would read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  listSecrets: vi.fn(),
  close: vi.fn(),
}));

vi.mock('@google-cloud/secret-manager', () => ({
  SecretManagerServiceClient: class {
    listSecrets = sdk.listSecrets;
    close = sdk.close;
  },
}));
vi.mock('@/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// The manager only needs the interface of the other providers here, and the
// audit service pulls in Prisma. The real GCP provider is imported from its own
// module below, so this mock does not replace it.
vi.mock('@/config/providers/index', () => ({
  EnvSecretsProvider: class {},
  VaultSecretsProvider: class {},
  AwsSecretsProvider: class {},
  AzureSecretsProvider: class {},
  GcpSecretsProvider: class {},
}));
vi.mock('@/services/secret-audit-service', () => ({
  recordSecretAudit: vi.fn().mockResolvedValue(undefined),
}));

import { GcpSecretsProvider } from '@/config/providers/gcp-provider';
import type { SecretsProvider } from '@/config/providers/secrets-provider';
import { SecretsManager } from '@/config/secrets-manager';
import {
  getSecretsBootstrapStatus,
  resetSecretsBootstrapStatusForTests,
} from '@/config/secrets-bootstrap-status';
import type { SecretsConfig } from '@/types';

const managerConfig = { cacheTTL: 60, encryptCache: false } as unknown as SecretsConfig;

function newProvider(priority = 1): GcpSecretsProvider {
  return new GcpSecretsProvider({
    id: `gcp-p${priority}`,
    type: 'gcp',
    priority,
    failOpen: false,
    // Inline credentials skip the pure-ADC preflight (google-auth-library);
    // the content is a placeholder, the SDK client is mocked.
    options: { projectId: 'unit-test-project', credentialsJson: '{"type":"service_account"}' },
  });
}

function fallbackProvider(priority = 2): SecretsProvider {
  return {
    id: `env-p${priority}`,
    type: 'env',
    priority,
    failOpen: true,
    initialize: async () => undefined,
    getSecret: vi.fn(),
    getSecrets: vi.fn(),
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
    listSecrets: vi.fn(),
    healthCheck: vi.fn(),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

const transientError = () => new Error('14 UNAVAILABLE: connection dropped');

describe('GcpSecretsProvider.authenticated', () => {
  beforeEach(() => {
    sdk.listSecrets.mockReset();
    resetSecretsBootstrapStatusForTests();
    vi.stubEnv('SECRETS_PROVIDER_PRIMARY', '');
    vi.stubEnv('SECRETS_GCP_FAIL_FAST', 'false');
    // Leave NO_PROXY alone: the bypass is not what these tests are about.
    vi.stubEnv('SECRETS_GCP_BYPASS_PROXY', 'false');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSecretsBootstrapStatusForTests();
  });

  it('is false before initialize() runs', () => {
    expect(newProvider().authenticated).toBe(false);
  });

  it('turns true once the Secret Manager call of initialize() succeeded', async () => {
    sdk.listSecrets.mockResolvedValue([[]]);
    const provider = newProvider();

    await provider.initialize();

    expect(provider.authenticated).toBe(true);
    expect(sdk.listSecrets).toHaveBeenCalledTimes(1);
  });

  it('stays false when a transient error is tolerated (initialize() resolves, fail-fast off)', async () => {
    sdk.listSecrets.mockRejectedValue(transientError());
    const provider = newProvider();

    await expect(provider.initialize()).resolves.toBeUndefined();

    expect(provider.authenticated).toBe(false);
  });

  it('stays false when a transient error is tolerated even with fail-fast on', async () => {
    vi.stubEnv('SECRETS_GCP_FAIL_FAST', 'true');
    sdk.listSecrets.mockRejectedValue(transientError());
    const provider = newProvider();

    await expect(provider.initialize()).resolves.toBeUndefined();

    expect(provider.authenticated).toBe(false);
  });

  it('stays false when a non-transient error is tolerated with fail-fast off', async () => {
    sdk.listSecrets.mockRejectedValue(new Error('5 NOT_FOUND: project does not exist'));
    const provider = newProvider();

    await expect(provider.initialize()).resolves.toBeUndefined();

    expect(provider.authenticated).toBe(false);
  });

  it('stays false when a non-transient error aborts initialize() with fail-fast on', async () => {
    vi.stubEnv('SECRETS_GCP_FAIL_FAST', 'true');
    sdk.listSecrets.mockRejectedValue(new Error('5 NOT_FOUND: project does not exist'));
    const provider = newProvider();

    await expect(provider.initialize()).rejects.toThrow('health check failed');

    expect(provider.authenticated).toBe(false);
  });

  it('stays false when authentication itself fails (initialize() rejects)', async () => {
    sdk.listSecrets.mockRejectedValue(new Error('invalid_grant: token expired'));
    const provider = newProvider();

    await expect(provider.initialize()).rejects.toThrow('authentication failed');

    expect(provider.authenticated).toBe(false);
  });
});

describe('bootstrap status with the real GCP provider as the primary', () => {
  beforeEach(() => {
    sdk.listSecrets.mockReset();
    resetSecretsBootstrapStatusForTests();
    vi.stubEnv('SECRETS_PROVIDER_PRIMARY', '');
    vi.stubEnv('SECRETS_GCP_FAIL_FAST', 'false');
    vi.stubEnv('SECRETS_GCP_BYPASS_PROXY', 'false');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSecretsBootstrapStatusForTests();
  });

  it('reports ok when the primary authenticated', async () => {
    sdk.listSecrets.mockResolvedValue([[]]);
    const manager = new SecretsManager(managerConfig, [newProvider(1), fallbackProvider(2)]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'ok', provider: 'gcp' });
  });

  it('reports failed when the primary resolved on the tolerated transient path', async () => {
    // The case the flag exists for: initialize() resolves, the process keeps
    // serving, but the Secret Manager call never succeeded. If the manager lost
    // sight of the getter this would silently read ok.
    sdk.listSecrets.mockRejectedValue(transientError());
    const manager = new SecretsManager(managerConfig, [newProvider(1), fallbackProvider(2)]);

    await manager.initialize();

    const status = getSecretsBootstrapStatus();
    expect(status).toMatchObject({ state: 'failed', provider: 'gcp' });
    expect(JSON.stringify(status)).not.toMatch(/UNAVAILABLE|unit-test-project/);
  });

  it('reports failed when the primary rejected and only the fallback is left', async () => {
    sdk.listSecrets.mockRejectedValue(new Error('invalid_grant: token expired'));
    const manager = new SecretsManager(managerConfig, [newProvider(1), fallbackProvider(2)]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'failed', provider: 'gcp' });
    expect(manager.getProviders().map((p) => p.type)).toEqual(['env']);
  });
});
