// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-02: `network: 'none'` makes the sandbox chain use only backends that
 * enforce isolation (E2B with internet off, Daytona with all network
 * blocked). The local process backend, which runs as a child of the API on
 * the API host, is never used for it, even where it is otherwise admitted.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { MultiBackendSandbox } from '@/runtime/sandbox-factory';
import { SandboxBackendUnavailableError } from '@/runtime/code-sandbox';
import { LocalProcessSandbox } from '@/runtime/local-process-sandbox';
import { E2BSandbox } from '@/runtime/e2b-sandbox';
import { DaytonaSandbox } from '@/runtime/daytona-sandbox';

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
});

const TESTS = [{ args: [1, 2], expected: 3 }];

describe('MultiBackendSandbox with network: none', () => {
  it('never runs the local backend, even in a test runtime where it is admitted', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.E2B_API_KEY;
    delete process.env.DAYTONA_API_KEY;
    const localRun = vi.spyOn(LocalProcessSandbox.prototype, 'testFunction');
    const sandbox = new MultiBackendSandbox(['local']);
    await expect(
      sandbox.testFunction('python', 'def add(a,b): return a+b', 'add', TESTS, { network: 'none' })
    ).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
    expect(localRun).not.toHaveBeenCalled();
  });

  it('skips local and uses an isolating backend when one is configured', async () => {
    process.env.NODE_ENV = 'test';
    process.env.E2B_API_KEY = 'test-key-not-real';
    const localRun = vi.spyOn(LocalProcessSandbox.prototype, 'testFunction');
    const e2bRun = vi.spyOn(E2BSandbox.prototype, 'testFunction').mockResolvedValue({
      passed: true,
      details: { language: 'python', functionName: 'add', passedCases: 1, totalCases: 1, failures: [] },
    });
    const sandbox = new MultiBackendSandbox(['local', 'e2b']);
    const result = await sandbox.testFunction('python', 'def add(a,b): return a+b', 'add', TESTS, { network: 'none' });
    expect(result.metadata?.backend).toBe('e2b');
    expect(e2bRun).toHaveBeenCalledWith('python', expect.any(String), 'add', TESTS, { network: 'none' });
    expect(localRun).not.toHaveBeenCalled();
  });
});

describe('adapters enforce the isolation they are trusted with', () => {
  it('E2B creates the sandbox with internet access disabled', async () => {
    const create = vi.fn(async () => ({
      sandboxId: 'sbx',
      runCode: async () => ({ logs: { stdout: ['{"results":[{"ok":true,"received":3}]}'], stderr: [] } }),
      kill: async () => undefined,
    }));
    const e2b = new E2BSandbox({ apiKey: 'k', timeoutMs: 5000 }, async () => ({ Sandbox: { create } }));
    await e2b.testFunction('python', 'def add(a,b): return a+b', 'add', TESTS, { network: 'none' });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ allowInternetAccess: false }));
  });

  it('E2B keeps its previous options when isolation is not requested', async () => {
    const create = vi.fn(async () => ({
      runCode: async () => ({ logs: { stdout: ['{"results":[{"ok":true,"received":3}]}'] } }),
      kill: async () => undefined,
    }));
    const e2b = new E2BSandbox({ apiKey: 'k', timeoutMs: 5000 }, async () => ({ Sandbox: { create } }));
    await e2b.testFunction('python', 'def add(a,b): return a+b', 'add', TESTS);
    expect(create.mock.calls[0][0]).not.toHaveProperty('allowInternetAccess');
  });

  it('Daytona creates the sandbox with all network blocked', async () => {
    const create = vi.fn(async () => ({
      process: {
        executeCommand: async () => ({ result: '{"results":[{"ok":true,"received":3}]}', exitCode: 0 }),
      },
      delete: async () => undefined,
    }));
    class FakeDaytona {
      create = create;
    }
    const daytona = new DaytonaSandbox(
      { apiKey: 'k', timeoutMs: 5000 },
      async () => ({ Daytona: FakeDaytona as unknown as never })
    );
    await daytona.testFunction('python', 'def add(a,b): return a+b', 'add', TESTS, { network: 'none' });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ networkBlockAll: true }), expect.anything());
  });
});
