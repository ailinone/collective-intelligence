// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Vitest configuration for the suites under `tests/` that were collected by no pipeline step (R1-22).
 *
 * `vitest.ci.config.ts` excludes `tests/**`, the integration and evals configurations take only their own
 * subtrees, and nothing else named the rest: 109 files that existed, were maintained, and ran nowhere. 44 of
 * them pass today; 38 are listed here, one by one, so a new file is never collected by accident. The 7
 * provider-adapter suites that pass only by skipping every test (they need real API keys) are not: wiring
 * them would count a skipped suite as coverage. The other 65 fail (stale imports of modules that moved or
 * were deleted, expectations the code has outgrown). The 72 files left out stay on the orphan baseline
 * (src/__tests__/test-quality/orphan-tests.baseline.json) until each is repaired and added here, or deleted. The orphan guard (test-wiring.test.ts) fails on a file that is in neither place.
 *
 * Hermetic like the unit configuration: no global setup, no database, no network.
 */

import { defineConfig } from 'vitest/config';
import path from 'path';

import { loadTestEnvDefaults } from './tests/test-env';
loadTestEnvDefaults();

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 10_000,
    sequence: { concurrent: false },
    passWithNoTests: false,
    include: [
      'tests/api/middleware/queue-manager.test.ts',
      'tests/config/secrets-manager.test.ts',
      'tests/core/orchestration/unified-process.test.ts',
      'tests/middleware/context-headers.test.ts',
      'tests/middleware/tenant-isolation-middleware.test.ts',
      'tests/providers/provider-registry-info-cache.test.ts',
      'tests/routes/cache-routes.test.ts',
      'tests/routes/embeddings-routes.test.ts',
      'tests/routes/enterprise-usage-analytics-routes.test.ts',
      'tests/routes/metrics-route.test.ts',
      'tests/routes/queue-routes.test.ts',
      'tests/routes/status-routes.test.ts',
      'tests/routes/tools-routes.test.ts',
      'tests/services/tool-execution-service.test.ts',
      'tests/services/tool-execution-unit.test.ts',
      'tests/unit/api/versioning/version-manager.test.ts',
      'tests/unit/config/config-resilience.test.ts',
      'tests/unit/config/secrets-manager.test.ts',
      'tests/unit/config/security-headers.test.ts',
      'tests/unit/core/cache/semantic-cache.test.ts',
      'tests/unit/core/orchestration/capability-inference-file-generation.test.ts',
      'tests/unit/core/orchestration/capability-inference-media-generation.test.ts',
      'tests/unit/core/orchestration/capability-invoker-generate-file.test.ts',
      'tests/unit/core/orchestration/triage-service.test.ts',
      'tests/unit/core/resilience/bulkhead-pattern.test.ts',
      'tests/unit/core/resilience/retry-policy.test.ts',
      'tests/unit/domain/entities/api-key.entity.test.ts',
      'tests/unit/domain/entities/organization.entity.test.ts',
      'tests/unit/domain/entities/user.entity.test.ts',
      'tests/unit/domain/value-objects/api-key-value.test.ts',
      'tests/unit/domain/value-objects/email.test.ts',
      'tests/unit/domain/value-objects/organization-tier.test.ts',
      'tests/unit/domain/value-objects/user-id.test.ts',
      'tests/unit/routes/chat/streaming-first-chunk-timeout.test.ts',
      'tests/unit/services/api-key-rotation.test.ts',
      'tests/unit/services/file-generation-service.test.ts',
      'tests/unit/utils/sanitizers.test.ts',
      'tests/utils/disposable-database.test.ts',
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@/config': path.resolve(__dirname, './src/config'),
      '@/core': path.resolve(__dirname, './src/core'),
      '@/providers': path.resolve(__dirname, './src/providers'),
      '@/database': path.resolve(__dirname, './src/database'),
      '@/types': path.resolve(__dirname, './src/types'),
      '@/utils': path.resolve(__dirname, './src/utils'),
    },
  },
});
