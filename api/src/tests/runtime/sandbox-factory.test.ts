// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxBackend, SandboxTestResult } from '../../runtime/code-sandbox';
import { SandboxBackendUnavailableError } from '../../runtime/code-sandbox';
import { isLocalSandboxAdmitted, isProductionRuntime } from '../../runtime/code-sandbox';
import {
  MultiBackendSandbox,
  __resetSandboxFactoryWarningsForTests,
  resolveSandboxBackends,
  warnIfLocalFallbackFlagIgnored,
} from '../../runtime/sandbox-factory';

const mocks = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  localCtor: vi.fn(),
  localRun: vi.fn(),
  e2bRun: vi.fn(),
  daytonaRun: vi.fn(),
}));

vi.mock('@/utils/logger', () => {
  const log = {
    warn: mocks.warn,
    info: vi.fn(),
    error: mocks.error,
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: () => log,
  };
  return { logger: log, createLogger: () => log };
});

// The backends are replaced by spies: the point of these tests is WHICH
// backend the factory builds and calls, never what a real interpreter does.
vi.mock('../../runtime/local-process-sandbox', () => ({
  LocalProcessSandbox: class {
    constructor() {
      mocks.localCtor();
    }
    testFunction(...args: unknown[]) {
      return mocks.localRun(...args);
    }
  },
}));
vi.mock('../../runtime/e2b-sandbox', () => ({
  E2BSandbox: class {
    testFunction(...args: unknown[]) {
      return mocks.e2bRun(...args);
    }
  },
}));
vi.mock('../../runtime/daytona-sandbox', () => ({
  DaytonaSandbox: class {
    testFunction(...args: unknown[]) {
      return mocks.daytonaRun(...args);
    }
  },
}));

const NO_KEYS: NodeJS.ProcessEnv = { NODE_ENV: 'test' };
const PROD_NO_KEYS: NodeJS.ProcessEnv = { NODE_ENV: 'production' };
const PROD_LOCAL_FLAG: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
};
const PROD_E2B: NodeJS.ProcessEnv = { NODE_ENV: 'production', E2B_API_KEY: 'k-e2b' };
const PROD_DAYTONA: NodeJS.ProcessEnv = { NODE_ENV: 'production', DAYTONA_API_KEY: 'k-day' };
const PROD_ALL_WITH_FLAG: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  E2B_API_KEY: 'k-e2b',
  DAYTONA_API_KEY: 'k-day',
  ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
};

const FULL_ORDER: SandboxBackend[] = ['e2b', 'daytona', 'local'];

const PASSED: SandboxTestResult = {
  passed: true,
  details: {
    language: 'python',
    functionName: 'f',
    passedCases: 1,
    totalCases: 1,
    failures: [],
  },
};

function run(sandbox: MultiBackendSandbox): Promise<SandboxTestResult> {
  return sandbox.testFunction('python', 'def f(x):\n    return x\n', 'f', [
    { args: [1], expected: 1 },
  ]);
}

const MANAGED_ENV = [
  'NODE_ENV',
  'E2B_API_KEY',
  'DAYTONA_API_KEY',
  'ALLOW_LOCAL_SANDBOX_FALLBACK',
  'OPENSANDBOX_ENABLED',
  'OPENSANDBOX_SERVER_URL',
  'OPENSANDBOX_IMAGE',
  'SANDBOX_BACKENDS_ORDER',
] as const;

let savedEnv: Record<string, string | undefined> = {};

function setProcessEnv(values: Partial<Record<(typeof MANAGED_ENV)[number], string>>): void {
  for (const key of MANAGED_ENV) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
}

beforeEach(() => {
  savedEnv = {};
  for (const key of MANAGED_ENV) savedEnv[key] = process.env[key];
  mocks.warn.mockClear();
  mocks.error.mockClear();
  mocks.localCtor.mockClear();
  mocks.localRun.mockReset().mockResolvedValue({ ...PASSED });
  mocks.e2bRun.mockReset().mockResolvedValue({ ...PASSED });
  mocks.daytonaRun.mockReset().mockResolvedValue({ ...PASSED });
  __resetSandboxFactoryWarningsForTests();
});

afterEach(() => {
  for (const key of MANAGED_ENV) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('resolveSandboxBackends (credential gating)', () => {
  it('drops e2b/daytona when their API keys are absent (dev)', () => {
    expect(resolveSandboxBackends(FULL_ORDER, NO_KEYS)).toEqual(['local']);
  });

  it('keeps e2b only when E2B_API_KEY is present', () => {
    expect(resolveSandboxBackends(FULL_ORDER, PROD_E2B)).toEqual(['e2b']);
  });

  it('keeps daytona only when DAYTONA_API_KEY is present', () => {
    expect(resolveSandboxBackends(FULL_ORDER, PROD_DAYTONA)).toEqual(['daytona']);
  });

  it('whitespace-only keys are treated as absent', () => {
    expect(resolveSandboxBackends(FULL_ORDER, { NODE_ENV: 'test', E2B_API_KEY: '   ' })).toEqual([
      'local',
    ]);
  });
});

describe('resolveSandboxBackends (local backend is refused in production)', () => {
  it('drops local in production even with both vendor keys', () => {
    expect(
      resolveSandboxBackends(FULL_ORDER, {
        NODE_ENV: 'production',
        E2B_API_KEY: 'k-e2b',
        DAYTONA_API_KEY: 'k-day',
      })
    ).toEqual(['e2b', 'daytona']);
  });

  it('ignores ALLOW_LOCAL_SANDBOX_FALLBACK=true in production (no break-glass)', () => {
    expect(resolveSandboxBackends(FULL_ORDER, PROD_ALL_WITH_FLAG)).toEqual(['e2b', 'daytona']);
  });

  it('yields an empty chain in production with the flag on and no vendor keys', () => {
    expect(resolveSandboxBackends(FULL_ORDER, PROD_LOCAL_FLAG)).toEqual([]);
  });

  it.each(['true', 'TRUE', 'True', '1', 'yes', 'on'])(
    'never admits local in production for flag value %s',
    (flag) => {
      expect(
        resolveSandboxBackends(FULL_ORDER, {
          NODE_ENV: 'production',
          ALLOW_LOCAL_SANDBOX_FALLBACK: flag,
        })
      ).toEqual([]);
    }
  );

  it('matches NODE_ENV case-insensitively', () => {
    expect(
      resolveSandboxBackends(FULL_ORDER, {
        NODE_ENV: 'Production',
        ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
      })
    ).toEqual([]);
  });

  it.each(['production ', ' production', '\tProduction\n', ' PRODUCTION '])(
    'ignores whitespace around NODE_ENV (%j is still production)',
    (nodeEnv) => {
      for (const flag of [undefined, 'true']) {
        const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv };
        if (flag !== undefined) env.ALLOW_LOCAL_SANDBOX_FALLBACK = flag;
        expect(resolveSandboxBackends(FULL_ORDER, env)).toEqual([]);
      }
    }
  );

  it('an operator order that lists only local resolves to nothing in production', () => {
    expect(resolveSandboxBackends(['local'], PROD_LOCAL_FLAG)).toEqual([]);
  });

  it('keeps opensandbox in production (it is gated at construction, not here)', () => {
    expect(resolveSandboxBackends(['opensandbox', 'local'], PROD_LOCAL_FLAG)).toEqual([
      'opensandbox',
    ]);
  });
});

describe('isProductionRuntime', () => {
  it.each([
    'production',
    'Production',
    'PRODUCTION',
    ' production',
    'production ',
    '\tproduction\n',
  ])('is true for NODE_ENV=%j', (nodeEnv) => {
    expect(isProductionRuntime({ NODE_ENV: nodeEnv })).toBe(true);
  });

  // Only the exact word (modulo case and whitespace) counts as production
  // here. The local backend does NOT key off this: see isLocalSandboxAdmitted.
  it.each(['test', 'development', 'staging', 'prod', 'productions', ''])(
    'is false for NODE_ENV=%j',
    (nodeEnv) => {
      expect(isProductionRuntime({ NODE_ENV: nodeEnv })).toBe(false);
    }
  );

  it('is false when NODE_ENV is unset', () => {
    expect(isProductionRuntime({})).toBe(false);
  });

  it('reads process.env by default', () => {
    const saved = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      expect(isProductionRuntime()).toBe(true);
      process.env.NODE_ENV = 'test';
      expect(isProductionRuntime()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });
});

describe('isLocalSandboxAdmitted (S0-08: fails closed)', () => {
  it.each(['development', 'test', 'Development', ' TEST ', '\tdevelopment\n'])(
    'admits the local backend for NODE_ENV=%j',
    (nodeEnv) => {
      expect(isLocalSandboxAdmitted({ NODE_ENV: nodeEnv })).toBe(true);
    }
  );

  it.each(['production', 'staging', 'prod', 'dev', 'testing', 'developmen', ''])(
    'refuses the local backend for NODE_ENV=%j',
    (nodeEnv) => {
      expect(isLocalSandboxAdmitted({ NODE_ENV: nodeEnv })).toBe(false);
    }
  );

  it('refuses the local backend when NODE_ENV is unset', () => {
    expect(isLocalSandboxAdmitted({})).toBe(false);
  });
});

describe('resolveSandboxBackends outside production', () => {
  it.each(['test', 'development'])(
    'keeps local for NODE_ENV=%j regardless of the flag',
    (nodeEnv) => {
      for (const flag of [undefined, 'false', 'true']) {
        const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv };
        if (flag !== undefined) env.ALLOW_LOCAL_SANDBOX_FALLBACK = flag;
        expect(resolveSandboxBackends(FULL_ORDER, env)).toEqual(['local']);
      }
    }
  );

  // S0-08: an unset or unrecognised NODE_ENV is production for this guard.
  it.each(['staging', 'prod', ''])(
    'drops local for NODE_ENV=%j regardless of the flag',
    (nodeEnv) => {
      for (const flag of [undefined, 'false', 'true']) {
        const env: NodeJS.ProcessEnv = { NODE_ENV: nodeEnv };
        if (flag !== undefined) env.ALLOW_LOCAL_SANDBOX_FALLBACK = flag;
        expect(resolveSandboxBackends(FULL_ORDER, env)).toEqual([]);
      }
    }
  );

  it('drops local when NODE_ENV is unset', () => {
    expect(resolveSandboxBackends(FULL_ORDER, {})).toEqual([]);
    expect(resolveSandboxBackends(['local'], { ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' })).toEqual(
      []
    );
  });

  it('never builds the local backend when NODE_ENV is unset', async () => {
    setProcessEnv({});

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    await expect(run(sandbox)).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
    expect(mocks.localCtor).not.toHaveBeenCalled();
    expect(mocks.localRun).not.toHaveBeenCalled();
  });

  it('keeps the configured order next to vendor backends', () => {
    expect(
      resolveSandboxBackends(FULL_ORDER, {
        NODE_ENV: 'development',
        E2B_API_KEY: 'k-e2b',
        DAYTONA_API_KEY: 'k-day',
      })
    ).toEqual(['e2b', 'daytona', 'local']);
  });
});

describe('warnIfLocalFallbackFlagIgnored', () => {
  it('logs one structured warning when production still carries the flag', () => {
    warnIfLocalFallbackFlagIgnored(PROD_LOCAL_FLAG);

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = mocks.warn.mock.calls[0];
    expect(fields).toMatchObject({
      event: 'sandbox_local_fallback_flag_ignored',
      flag: 'ALLOW_LOCAL_SANDBOX_FALLBACK',
      nodeEnv: 'production',
    });
    expect(message).toMatch(/ignored in production/);
  });

  it('logs at most once per process, however many times it is called', () => {
    warnIfLocalFallbackFlagIgnored(PROD_LOCAL_FLAG);
    warnIfLocalFallbackFlagIgnored(PROD_LOCAL_FLAG);
    warnIfLocalFallbackFlagIgnored(PROD_ALL_WITH_FLAG);

    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });

  it('stays quiet in production when the flag is unset or not true', () => {
    warnIfLocalFallbackFlagIgnored(PROD_NO_KEYS);
    warnIfLocalFallbackFlagIgnored({
      NODE_ENV: 'production',
      ALLOW_LOCAL_SANDBOX_FALLBACK: 'false',
    });
    warnIfLocalFallbackFlagIgnored({ NODE_ENV: 'production', ALLOW_LOCAL_SANDBOX_FALLBACK: '' });

    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('stays quiet outside production, where the flag never mattered', () => {
    warnIfLocalFallbackFlagIgnored({ NODE_ENV: 'test', ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });
    warnIfLocalFallbackFlagIgnored({ ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('does not throw and does not stop the factory from being built', () => {
    setProcessEnv({ NODE_ENV: 'production', ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

    expect(() => new MultiBackendSandbox(FULL_ORDER)).not.toThrow();
    expect(() => new MultiBackendSandbox(FULL_ORDER)).not.toThrow();
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });
});

describe('MultiBackendSandbox in production', () => {
  it('fails with a typed, actionable error when the chain is empty (no keys, no flag)', async () => {
    setProcessEnv({ NODE_ENV: 'production' });

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const error = await run(sandbox).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
    expect((error as SandboxBackendUnavailableError).code).toBe('sandbox_backend_unavailable');
    expect((error as Error).message).toMatch(/No sandbox backend available/);
    expect(mocks.localCtor).not.toHaveBeenCalled();
    expect(mocks.localRun).not.toHaveBeenCalled();
  });

  it('keeps operator guidance out of the message a tenant reads (log and detail only)', async () => {
    setProcessEnv({ NODE_ENV: 'production' });

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const error = (await run(sandbox).catch(
      (err: unknown) => err
    )) as SandboxBackendUnavailableError;

    for (const leak of [
      /E2B_API_KEY/,
      /DAYTONA_API_KEY/,
      /OPENSANDBOX/,
      /SANDBOX_BACKENDS_ORDER/,
      /NODE_ENV/,
      /production/i,
      /e2b/i,
      /daytona/i,
    ]) {
      expect(error.message).not.toMatch(leak);
    }
    expect(error.message).toMatch(/temporarily unavailable/);

    // The actionable text still exists, for the operator.
    expect(error.detail).toMatch(/E2B_API_KEY/);
    expect(error.detail).toMatch(/OPENSANDBOX_ENABLED/);
    expect(error.detail).toMatch(/only used when NODE_ENV is development or test/);
    expect(error.detail).toMatch(
      /@e2b\/code-interpreter and @daytonaio\/sdk, ship with the api package/
    );
    expect(mocks.error).toHaveBeenCalledTimes(1);
    const [fields, logged] = mocks.error.mock.calls[0];
    expect(fields).toMatchObject({
      event: 'sandbox_backend_unavailable',
      reason: 'empty_chain',
      configuredOrder: FULL_ORDER,
    });
    expect(logged).toBe(error.detail);

    // `detail` is not enumerable: it survives neither JSON nor a spread.
    expect(Object.keys(error)).not.toContain('detail');
    expect(JSON.stringify(error)).not.toMatch(/E2B_API_KEY/);
    expect(JSON.stringify({ ...error })).not.toMatch(/E2B_API_KEY/);
  });

  it('never builds or runs the local backend with ALLOW_LOCAL_SANDBOX_FALLBACK=true and no keys', async () => {
    setProcessEnv({ NODE_ENV: 'production', ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const error = await run(sandbox).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
    expect((error as Error).message).toMatch(/No sandbox backend available/);
    expect((error as SandboxBackendUnavailableError).detail).toMatch(
      /only used when NODE_ENV is development or test/
    );
    expect(mocks.localCtor).not.toHaveBeenCalled();
    expect(mocks.localRun).not.toHaveBeenCalled();
  });

  it.each(['production ', ' PRODUCTION '])(
    'refuses local for NODE_ENV=%j (whitespace and case do not unlock it)',
    async (nodeEnv) => {
      setProcessEnv({ NODE_ENV: nodeEnv, ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

      const sandbox = new MultiBackendSandbox(FULL_ORDER);
      await expect(run(sandbox)).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
      expect(mocks.localCtor).not.toHaveBeenCalled();
      expect(mocks.localRun).not.toHaveBeenCalled();
      expect(mocks.warn).toHaveBeenCalledTimes(1);
    }
  );

  it('does not fall through to local when every vendor backend fails (flag on)', async () => {
    setProcessEnv({
      NODE_ENV: 'production',
      E2B_API_KEY: 'k-e2b',
      DAYTONA_API_KEY: 'k-day',
      ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
    });
    mocks.e2bRun.mockRejectedValue(new Error('e2b down'));
    mocks.daytonaRun.mockRejectedValue(new Error('daytona down'));

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const error = await run(sandbox).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
    expect((error as Error).message).toMatch(/All sandbox backends failed/);
    // Raw vendor errors stay out of the tenant-facing message ...
    expect((error as Error).message).not.toMatch(/e2b down/);
    expect((error as Error).message).not.toMatch(/daytona down/);
    expect((error as Error).message).not.toMatch(/Attempts/);
    // ... and live in `detail` and the server log instead.
    const detail = (error as SandboxBackendUnavailableError).detail;
    expect(detail).toMatch(/e2b:e2b down/);
    expect(detail).toMatch(/daytona:daytona down/);
    expect(detail).not.toMatch(/local/);
    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(mocks.error.mock.calls[0][0]).toMatchObject({
      event: 'sandbox_backend_unavailable',
      reason: 'all_backends_failed',
      lang: 'python',
      attempts: [
        { backend: 'e2b', reason: 'e2b down' },
        { backend: 'daytona', reason: 'daytona down' },
      ],
    });
    expect(mocks.e2bRun).toHaveBeenCalledTimes(1);
    expect(mocks.daytonaRun).toHaveBeenCalledTimes(1);
    expect(mocks.localCtor).not.toHaveBeenCalled();
    expect(mocks.localRun).not.toHaveBeenCalled();
  });

  it('still serves from an isolated backend, reporting the real chain (flag on)', async () => {
    setProcessEnv({
      NODE_ENV: 'production',
      E2B_API_KEY: 'k-e2b',
      ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
    });

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const result = await run(sandbox);

    expect(result.passed).toBe(true);
    expect(result.metadata?.backend).toBe('e2b');
    expect(result.metadata?.fallbackChain).toEqual(['e2b']);
    expect(mocks.localCtor).not.toHaveBeenCalled();
  });

  it('is empty when the operator order lists only local, even with the flag on', async () => {
    setProcessEnv({
      NODE_ENV: 'production',
      E2B_API_KEY: 'k-e2b',
      ALLOW_LOCAL_SANDBOX_FALLBACK: 'true',
    });

    const sandbox = new MultiBackendSandbox(['local']);
    await expect(run(sandbox)).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
    expect(mocks.localCtor).not.toHaveBeenCalled();
  });

  it('is empty when opensandbox is listed but not enabled (no silent local either)', async () => {
    setProcessEnv({ NODE_ENV: 'production', ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

    const sandbox = new MultiBackendSandbox(['opensandbox', 'local']);
    await expect(run(sandbox)).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
    expect(mocks.localCtor).not.toHaveBeenCalled();
  });
});

describe('MultiBackendSandbox outside production (unchanged)', () => {
  it('runs on the local backend when no vendor key is configured', async () => {
    setProcessEnv({ NODE_ENV: 'test' });

    const sandbox = new MultiBackendSandbox(FULL_ORDER);
    const result = await run(sandbox);

    expect(result.passed).toBe(true);
    expect(result.metadata?.backend).toBe('local');
    expect(result.metadata?.fallbackChain).toEqual(['local']);
    expect(mocks.localCtor).toHaveBeenCalledTimes(1);
    expect(mocks.localRun).toHaveBeenCalledTimes(1);
  });

  it('falls back to local after a vendor failure, with or without the flag', async () => {
    for (const flag of [undefined, 'false', 'true']) {
      mocks.localCtor.mockClear();
      mocks.localRun.mockClear();
      setProcessEnv({
        NODE_ENV: 'development',
        E2B_API_KEY: 'k-e2b',
        ...(flag === undefined ? {} : { ALLOW_LOCAL_SANDBOX_FALLBACK: flag }),
      });
      mocks.e2bRun.mockRejectedValue(new Error('e2b down'));

      const sandbox = new MultiBackendSandbox(FULL_ORDER);
      const result = await run(sandbox);

      expect(result.metadata?.backend).toBe('local');
      expect(result.metadata?.fallbackChain).toEqual(['e2b', 'local']);
      expect(mocks.localRun).toHaveBeenCalledTimes(1);
    }
  });

  it('does not emit the production-only warning', () => {
    setProcessEnv({ NODE_ENV: 'test', ALLOW_LOCAL_SANDBOX_FALLBACK: 'true' });

    new MultiBackendSandbox(FULL_ORDER);

    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
