// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { randomUUID } from 'node:crypto';
import { getManagedContainerIds, startTestEnvironment, stopTestEnvironment } from './utils/test-environment';
import {
  TEST_CONTAINER_RUN_ID_ENV,
  TEST_CONTAINER_RUN_LABEL,
  boundedStep,
  describeReaperState,
  formatReaperDiagnostics,
  removeLabeledContainers,
} from './utils/test-container-lifecycle';

export default async function globalSetup() {
  // Set before anything starts a container and before any test worker is forked,
  // so containers started in a worker carry it too and the teardown can find them.
  process.env[TEST_CONTAINER_RUN_ID_ENV] = randomUUID();

  if (!process.env.AUTH_DEFAULT_MODE) {
    process.env.AUTH_DEFAULT_MODE = 'password';
  }

  if (!process.env.AUTH_ALLOW_PASSWORD_FALLBACK) {
    process.env.AUTH_ALLOW_PASSWORD_FALLBACK = 'true';
  }

  // This suite checks the shape of the public API in a deterministic local mode: no moderation provider,
  // no price catalog and no wallet. Three production defaults that fail closed for that reason are
  // therefore set explicitly here (each has its own unit tests):
  //  - the platform moderation floor classifies every inference request and answers 503
  //    `moderation_unavailable` when nothing can classify, which is the correct production behavior;
  //  - paid routes without a catalog price answer 400 `max_cost_required` unless the deployment names a
  //    default ceiling;
  //  - fine-tuning job creation answers 403 until a flat charge is configured.
  if (!process.env.MODERATION_PLATFORM_FLOOR) {
    process.env.MODERATION_PLATFORM_FLOOR = 'off';
  }
  if (!process.env.PAID_ROUTE_DEFAULT_MAX_COST_USD) {
    process.env.PAID_ROUTE_DEFAULT_MAX_COST_USD = '1';
  }
  if (!process.env.FINE_TUNING_JOB_FLAT_CHARGE_USD) {
    process.env.FINE_TUNING_JOB_FLAT_CHARGE_USD = '1';
  }
  //  - an explicit collective strategy is bound to a billing cell and the engine caps its budget at that
  //    cell's cost target; with no wallet and a catalog of test models the target sits below the estimate
  //    of a five-model strategy and the request is refused with 400 strategy_budget_exceeded.
  if (!process.env.COLLECTIVE_COGS_BUDGET_ENABLED) {
    process.env.COLLECTIVE_COGS_BUDGET_ENABLED = 'false';
  }

  // Docker Desktop on macOS can return bridge metadata that breaks
  // Testcontainers host-port resolution unless host override is explicit.
  if (!process.env.TESTCONTAINERS_HOST_OVERRIDE && process.platform === 'darwin') {
    process.env.TESTCONTAINERS_HOST_OVERRIDE = '127.0.0.1';
  }

  const hasLocalDatabase = Boolean(process.env.DATABASE_URL);

  if (!process.env.TEST_USE_LOCAL_SERVICES) {
    process.env.TEST_USE_LOCAL_SERVICES = hasLocalDatabase ? 'true' : 'false';
  } else if (process.env.TEST_USE_LOCAL_SERVICES === 'true' && !hasLocalDatabase) {
    process.env.TEST_USE_LOCAL_SERVICES = 'false';
  }

  if (process.env.TEST_FORCE_SKIP_MIGRATIONS !== 'true') {
    process.env.TEST_SKIP_DB_RESET = 'false';
    process.env.TEST_SKIP_MIGRATIONS = 'false';
  }

  const useRealKeys = process.env.TEST_USE_REAL_API_KEYS === 'true';
  const externalProviderKeyVars = [
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'ANTHROPIC_API_KEY',
    'GOOGLE_API_KEY',
    'MISTRAL_API_KEY',
    'DEEPSEEK_API_KEY',
    'XAI_API_KEY',
    'COHERE_API_KEY',
    'STRIPE_SECRET_KEY',
  ];

  const scrubExternalProviderKeys = () => {
    for (const key of externalProviderKeyVars) {
      process.env[key] = '';
    }
  };

  if (useRealKeys) {
    try {
      console.log('[global-setup] TEST_USE_REAL_API_KEYS=true, loading provider secrets from GCP');
      const { config } = await import('@/config');
      const { initializeSecretsManager } = await import('@/config/secrets-manager.js');
      await initializeSecretsManager(config.secrets);
      const { loadSecretsIntoEnv } = await import('@/config/load-secrets-into-env.js');
      await loadSecretsIntoEnv();
      process.env.TEST_SKIP_EXTERNAL_APIS = 'false';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error('Failed to load real provider credentials (TEST_USE_REAL_API_KEYS=true): ' + message);
    }
  } else {
    console.log(
      '[global-setup] TEST_USE_REAL_API_KEYS is not true; running deterministic local mode without external provider calls.'
    );
    process.env.TEST_SKIP_EXTERNAL_APIS = 'true';
    scrubExternalProviderKeys();
  }

  await startTestEnvironment();
  const { initializeDIContainer, resetDIContainer } = await import('@/di/container');
  initializeDIContainer();

  const { resetMetrics } = await import('@/utils/metrics');
  try {
    resetMetrics();
  } catch {
    // Ignore errors during reset (metrics may not be initialized yet)
  }

  return async () => {
    console.log('[global-teardown] Starting cleanup...');

    const teardownTimeout = 25_000;
    const teardownPromise = performTeardown(resetDIContainer, resetMetrics);

    let teardownTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((_, reject) => {
      teardownTimer = setTimeout(() => {
        console.warn('[global-teardown] Teardown timeout reached, forcing completion');
        reject(new Error('Teardown timeout'));
      }, teardownTimeout);
    });

    try {
      await Promise.race([teardownPromise, timeoutPromise]);
      console.log('[global-teardown] Cleanup completed successfully');
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.warn('[global-teardown] Cleanup completed with warnings:', errorMessage);
    } finally {
      // Left running, the timer fired after a clean teardown and logged a
      // timeout that never happened.
      if (teardownTimer) {
        clearTimeout(teardownTimer);
      }
    }

    clearAllPendingTimers();
  };
}

async function performTeardown(
  resetDIContainer: () => void,
  resetMetrics: () => void
): Promise<void> {
  // First, and bounded on its own: this teardown has a hard budget, and a slow
  // disconnect or container stop further down must not leave the containers the
  // test workers started behind. A worker keeps its environment for the rest of
  // its files and never stops it, so this is the only place that removes it.
  await sweepWorkerContainers();

  try {
    resetDIContainer();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.warn('[global-teardown] Error resetting DI container:', errorMessage);
  }

  try {
    resetMetrics();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.warn('[global-teardown] Error resetting metrics:', errorMessage);
  }

  try {
    const { clearTestServerInstance, clearAuthOnlyServerInstance } = await import('./utils/test-server');
    clearTestServerInstance();
    clearAuthOnlyServerInstance();
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.warn('[global-teardown] Error clearing test server instances:', errorMessage);
  }

  try {
    process.env.TEST_PERSIST_TEST_ENV = 'false';
    await stopTestEnvironment();

    try {
      const { disconnectDatabase } = await import('@/database/client');
      await disconnectDatabase();
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.warn('[global-teardown] Error disconnecting database:', errorMessage);
    }

    try {
      const { disconnectRedis } = await import('@/cache/redis-client');
      await disconnectRedis();
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.warn('[global-teardown] Error disconnecting Redis:', errorMessage);
    }

    await new Promise(resolve => setTimeout(resolve, 500));
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.warn('[global-teardown] Error during cleanup:', errorMessage);
  }
}

/**
 * Remove the containers that carry this run's label except the ones this process
 * started itself (those are stopped by stopTestEnvironment, which also lets
 * their clients disconnect first). Whatever else carries the label was started by
 * a test worker. Never throws and is bounded, so a missing docker CLI or a slow
 * daemon cannot hold up the rest of the teardown.
 */
async function sweepWorkerContainers(): Promise<void> {
  const testRunId = process.env[TEST_CONTAINER_RUN_ID_ENV];
  if (!testRunId) {
    return;
  }

  // Before the removal, while the evidence still exists: is the Testcontainers
  // reaper on, is a Ryuk container running, and do the worker containers carry
  // the session label it reaps by. Read-only and bounded on its own.
  await boundedStep(
    'Testcontainers reaper diagnostics',
    async () => {
      const state = await describeReaperState(
        `${TEST_CONTAINER_RUN_LABEL}=${testRunId}`,
        process.env,
        undefined,
        getManagedContainerIds()
      );
      console.log(`[global-teardown] ${formatReaperDiagnostics(state)}`);
    },
    5_000
  );

  await boundedStep(
    'Sweep of containers started by test workers',
    async () => {
      const removed = await removeLabeledContainers(
        `${TEST_CONTAINER_RUN_LABEL}=${testRunId}`,
        undefined,
        getManagedContainerIds()
      );
      if (removed.length > 0) {
        console.warn(
          `[global-teardown] Removed ${removed.length} test container(s) started by test workers: ${removed.join(' ')}`
        );
      }
    },
    10_000
  );
}

function clearAllPendingTimers(): void {
  if (typeof global.gc === 'function') {
    try {
      global.gc();
    } catch {
      // Ignore GC errors
    }
  }

  setImmediate(() => {
    const forceExitTimer = setTimeout(() => {
      console.log('[global-teardown] Process exit (cleanup complete; open handles closed)');
      const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
      process.exit(exitCode);
    }, 3000);

    forceExitTimer.unref();
  });
}
