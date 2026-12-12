// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SecretsManager.initialize() records a coarse, credential-free outcome that
 * GET /health/live serves to the post-deploy gate (secrets-bootstrap-status.ts).
 * "ok" must mean the PRIMARY provider initialized and, when the provider can
 * tell, authenticated: the same fact the gate used to grep out of the logs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The concrete providers pull in cloud SDKs; the manager only needs the
// interface here, and the audit service pulls in Prisma.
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

import { SecretsManager } from '@/config/secrets-manager';
import type { SecretsProvider } from '@/config/providers/secrets-provider';
import {
  getSecretsBootstrapStatus,
  resetSecretsBootstrapStatusForTests,
} from '@/config/secrets-bootstrap-status';
import type { SecretsConfig } from '@/types';

const managerConfig = { cacheTTL: 60, encryptCache: false } as unknown as SecretsConfig;

interface FakeProviderOptions {
  type: SecretsProvider['type'];
  priority: number;
  initialize?: () => Promise<void>;
  authenticated?: boolean;
}

function fakeProvider(options: FakeProviderOptions): SecretsProvider {
  const provider: SecretsProvider = {
    id: `${options.type}-p${options.priority}`,
    type: options.type,
    priority: options.priority,
    failOpen: options.type === 'env',
    initialize: options.initialize ?? (async () => undefined),
    getSecret: vi.fn(),
    getSecrets: vi.fn(),
    setSecret: vi.fn(),
    deleteSecret: vi.fn(),
    listSecrets: vi.fn(),
    healthCheck: vi.fn(),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
  if (options.authenticated !== undefined) {
    Object.defineProperty(provider, 'authenticated', { get: () => options.authenticated });
  }
  return provider;
}

const reject = (message: string) => async () => {
  throw new Error(message);
};

describe('SecretsManager.initialize() and the bootstrap status', () => {
  beforeEach(() => {
    resetSecretsBootstrapStatusForTests();
  });

  afterEach(() => {
    resetSecretsBootstrapStatusForTests();
  });

  it('stays pending until initialize() runs', () => {
    new SecretsManager(managerConfig, [fakeProvider({ type: 'gcp', priority: 1 })]);

    expect(getSecretsBootstrapStatus().state).toBe('pending');
  });

  it('reports ok for the primary type when it initialized and authenticated', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'gcp', priority: 1, authenticated: true }),
      fakeProvider({ type: 'env', priority: 2 }),
    ]);

    await manager.initialize();

    const status = getSecretsBootstrapStatus();
    expect(status.state).toBe('ok');
    expect(status.provider).toBe('gcp');
    expect(typeof status.at).toBe('string');
  });

  it('reports ok for a provider that has no notion of authentication', async () => {
    const manager = new SecretsManager(managerConfig, [fakeProvider({ type: 'env', priority: 1 })]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'ok', provider: 'env' });
  });

  it('reports failed when the primary rejected and a fallback keeps the process alive', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({
        type: 'gcp',
        priority: 1,
        initialize: reject('invalid_grant for projects/p'),
      }),
      fakeProvider({ type: 'env', priority: 2 }),
    ]);

    await manager.initialize();

    const status = getSecretsBootstrapStatus();
    expect(status.state).toBe('failed');
    expect(status.provider).toBe('gcp');
    // The process did start, on the fallback provider.
    expect(manager.getProviders().map((p) => p.type)).toEqual(['env']);
    // Nothing from the failure reaches the status.
    expect(JSON.stringify(status)).not.toMatch(/invalid_grant|projects\/p/);
  });

  it('reports failed when the primary resolved without authenticating (best-effort GCP path)', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'gcp', priority: 1, authenticated: false }),
      fakeProvider({ type: 'env', priority: 2 }),
    ]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'failed', provider: 'gcp' });
  });

  it('is not fooled by a healthy fallback when the primary is the one that failed', async () => {
    // The fallback authenticates fine; only the primary counts.
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'gcp', priority: 1, initialize: reject('boom') }),
      fakeProvider({ type: 'aws', priority: 2, authenticated: true }),
    ]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'failed', provider: 'gcp' });
  });

  it('uses the priority order, not the array order, to find the primary', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'env', priority: 2 }),
      fakeProvider({ type: 'gcp', priority: 1, authenticated: true }),
    ]);

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'ok', provider: 'gcp' });
  });

  it('reports failed and still throws when every provider failed', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'gcp', priority: 1, initialize: reject('no adc') }),
    ]);

    await expect(manager.initialize()).rejects.toThrow('All secrets providers failed');

    expect(getSecretsBootstrapStatus()).toMatchObject({ state: 'failed', provider: 'gcp' });
  });

  it('a second initialize() does not change the recorded outcome', async () => {
    const manager = new SecretsManager(managerConfig, [
      fakeProvider({ type: 'gcp', priority: 1, authenticated: true }),
    ]);
    await manager.initialize();
    const first = getSecretsBootstrapStatus();

    await manager.initialize();

    expect(getSecretsBootstrapStatus()).toBe(first);
  });
});
