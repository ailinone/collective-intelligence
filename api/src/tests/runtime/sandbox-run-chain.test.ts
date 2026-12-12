// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-23: free execution (`runScript`) goes through the same fail-closed chain as
 * the test runs, and a language a backend cannot run is a property of the
 * request: the chain moves on without counting it against the backend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxRunResult } from '../../runtime/code-sandbox';
import {
  SandboxBackendUnavailableError,
  SandboxLanguageUnsupportedError,
} from '../../runtime/code-sandbox';
import { MultiBackendSandbox } from '../../runtime/sandbox-factory';

const mocks = vi.hoisted(() => ({
  e2bScript: vi.fn(),
  daytonaScript: vi.fn(),
}));

vi.mock('@/utils/logger', () => {
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: () => log,
  };
  return { logger: log, createLogger: () => log };
});
vi.mock('../../runtime/local-process-sandbox', () => ({ LocalProcessSandbox: class {} }));
vi.mock('../../runtime/e2b-sandbox', () => ({
  E2BSandbox: class {
    runScript(...args: unknown[]) {
      return mocks.e2bScript(...args);
    }
  },
}));
vi.mock('../../runtime/daytona-sandbox', () => ({
  DaytonaSandbox: class {
    runScript(...args: unknown[]) {
      return mocks.daytonaScript(...args);
    }
  },
}));

const TWO: SandboxRunResult = {
  status: 'completed',
  exitCode: 0,
  stdout: '2\n',
  stderr: '',
  outputTruncated: false,
};

const SAVED = { e2b: process.env.E2B_API_KEY, daytona: process.env.DAYTONA_API_KEY };

describe('MultiBackendSandbox.runScript', () => {
  beforeEach(() => {
    process.env.E2B_API_KEY = 'e2b-key-for-tests';
    process.env.DAYTONA_API_KEY = 'daytona-key-for-tests';
    mocks.e2bScript.mockReset();
    mocks.daytonaScript.mockReset();
  });
  afterEach(() => {
    for (const [key, value] of [
      ['E2B_API_KEY', SAVED.e2b],
      ['DAYTONA_API_KEY', SAVED.daytona],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('runs on the first backend and reports which one answered, with network isolation requested', async () => {
    mocks.e2bScript.mockResolvedValue({ ...TWO });
    const result = await new MultiBackendSandbox(['e2b', 'daytona']).runScript(
      'python',
      'print(1+1)',
      { network: 'none', timeoutMs: 5_000 }
    );
    expect(result).toMatchObject({ status: 'completed', exitCode: 0, stdout: '2\n' });
    expect(result.metadata).toMatchObject({ backend: 'e2b', fallbackChain: ['e2b'] });
    expect(mocks.e2bScript).toHaveBeenCalledWith('python', 'print(1+1)', {
      network: 'none',
      timeoutMs: 5_000,
    });
    expect(mocks.daytonaScript).not.toHaveBeenCalled();
  });

  it('skips a backend that cannot run the language, and does not open its breaker', async () => {
    mocks.e2bScript.mockImplementation(async (lang: string) => {
      if (lang !== 'python') throw new SandboxLanguageUnsupportedError('e2b', lang);
      return { ...TWO };
    });
    mocks.daytonaScript.mockResolvedValue({ ...TWO, stdout: 'js\n' });
    const sandbox = new MultiBackendSandbox(['e2b', 'daytona']);

    // Far more JavaScript runs than the breaker threshold.
    for (let i = 0; i < 5; i += 1) {
      const js = await sandbox.runScript('javascript', 'console.log("js")', { network: 'none' });
      expect(js.metadata?.backend).toBe('daytona');
    }
    // Python still goes to e2b first: it was never counted as unhealthy.
    const py = await sandbox.runScript('python', 'print(1+1)', { network: 'none' });
    expect(py.metadata?.backend).toBe('e2b');
    expect(mocks.e2bScript).toHaveBeenCalledTimes(6);
  });

  it('says the language is unsupported when no backend can run it, not that the sandbox is down', async () => {
    mocks.e2bScript.mockRejectedValue(new SandboxLanguageUnsupportedError('e2b', 'go'));
    mocks.daytonaScript.mockRejectedValue(new SandboxLanguageUnsupportedError('daytona', 'go'));
    const error = await new MultiBackendSandbox(['e2b', 'daytona'])
      .runScript('go', 'package main', { network: 'none' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SandboxLanguageUnsupportedError);
    expect(error).not.toBeInstanceOf(SandboxBackendUnavailableError);
  });

  it('a backend that really fails is recorded and the next one answers', async () => {
    mocks.e2bScript.mockRejectedValue(new Error('upstream 500'));
    mocks.daytonaScript.mockResolvedValue({ ...TWO });
    const result = await new MultiBackendSandbox(['e2b', 'daytona']).runScript('python', 'print(1+1)', {
      network: 'none',
    });
    expect(result.metadata).toMatchObject({ backend: 'daytona', fallbackChain: ['e2b', 'daytona'] });
  });

  it('with every backend failing it is the generic unavailable error, without vendor detail in the message', async () => {
    mocks.e2bScript.mockRejectedValue(new Error('e2b upstream 500 secret-detail'));
    mocks.daytonaScript.mockRejectedValue(new Error('daytona upstream 502'));
    const error = (await new MultiBackendSandbox(['e2b', 'daytona'])
      .runScript('python', 'print(1+1)', { network: 'none' })
      .catch((e: unknown) => e)) as SandboxBackendUnavailableError;
    expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
    expect(error.message).not.toMatch(/secret-detail|upstream/);
    expect(error.detail).toMatch(/secret-detail/);
  });
});
