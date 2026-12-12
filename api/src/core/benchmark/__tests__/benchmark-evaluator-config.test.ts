// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadBenchmarkConfig } from '../benchmark-evaluator';

describe('loadBenchmarkConfig bearer token precedence', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    delete process.env.EVAL_BEARER_TOKEN;
    delete process.env.BOOTSTRAP_BEARER_TOKEN;
  });

  afterEach(() => {
    process.env.EVAL_BEARER_TOKEN = ORIGINAL_ENV.EVAL_BEARER_TOKEN;
    process.env.BOOTSTRAP_BEARER_TOKEN = ORIGINAL_ENV.BOOTSTRAP_BEARER_TOKEN;
  });

  it('prefers EVAL_BEARER_TOKEN when both are set', () => {
    process.env.EVAL_BEARER_TOKEN = 'eval-token';
    process.env.BOOTSTRAP_BEARER_TOKEN = 'bootstrap-token';

    expect(loadBenchmarkConfig().bearerToken).toBe('eval-token');
  });

  it('falls back to BOOTSTRAP_BEARER_TOKEN when EVAL is absent', () => {
    process.env.BOOTSTRAP_BEARER_TOKEN = 'bootstrap-token';

    expect(loadBenchmarkConfig().bearerToken).toBe('bootstrap-token');
  });

  it('returns empty string when neither is set', () => {
    expect(loadBenchmarkConfig().bearerToken).toBe('');
  });
});
