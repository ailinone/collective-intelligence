// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { E2BSandbox, type E2BModuleLike, type E2BModuleLoader } from '../../runtime/e2b-sandbox';
import { FAIL_VERDICT, PASS_VERDICT, verdictFor } from './harness-verdict';
import {
  DaytonaSandbox,
  type DaytonaModuleLike,
  type DaytonaModuleLoader,
} from '../../runtime/daytona-sandbox';

// These tests drive the two vendor adapters with fakes that have the SHAPE of the real SDKs
// (checked against the published type definitions of @e2b/code-interpreter 2.9 and
// @daytonaio/sdk 0.231), not the shape the adapters used to assume. The earlier code read
// `execution.text` (the value of the last expression) as stdout and `response.stdout` from
// Daytona (the real field is `result`), so a working SDK would still have produced no output.

const TESTS = [{ args: [1, 2], expected: 3 }];
const PASS_JSON = PASS_VERDICT;
const FAIL_JSON = FAIL_VERDICT;

const ROOT = join(__dirname, '..', '..', '..');

function e2bModule(sandbox: {
  runCode: (...args: unknown[]) => Promise<unknown>;
  kill?: () => Promise<unknown>;
  sandboxId?: string;
}): { loader: E2BModuleLoader; create: ReturnType<typeof vi.fn> } {
  const create = vi.fn(async () => sandbox);
  const mod = { Sandbox: { create } } as unknown as E2BModuleLike;
  return { loader: async () => mod, create };
}

describe('E2BSandbox against the real SDK shape', () => {
  const config = { apiKey: 'k-e2b', timeoutMs: 20_000 };

  it('reads what the script printed from execution.logs.stdout, not execution.text', async () => {
    const kill = vi.fn(async () => true);
    const { loader } = e2bModule({
      sandboxId: 'sbx-1',
      // `text` is the value of the last expression (here the print() return value); the JSON the
      // harness prints lives only in logs.stdout, split into raw chunks.
      runCode: async (script: unknown) => {
        const line = verdictFor(script, PASS_VERDICT);
        const cut = Math.floor(line.length / 2);
        return { text: 'None', logs: { stdout: [line.slice(0, cut), line.slice(cut)], stderr: [] } };
      },
      kill,
    });

    const result = await new E2BSandbox(config, loader).testFunction(
      'python',
      'def add(a, b):\n    return a + b',
      'add',
      TESTS
    );

    expect(result.passed).toBe(true);
    expect(result.metadata).toMatchObject({
      backend: 'e2b',
      fallbackChain: ['e2b'],
      executionId: 'sbx-1',
    });
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('reports a failing case when the function returns the wrong value', async () => {
    const { loader } = e2bModule({
      runCode: async (script: unknown) => ({ logs: { stdout: [verdictFor(script, FAIL_JSON)], stderr: [] } }),
      kill: async () => true,
    });
    const result = await new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    expect(result.passed).toBe(false);
    expect(result.details.failures[0]).toMatchObject({ received: 4, expected: 3 });
  });

  it('creates the sandbox with the key, the template and a lifetime above the run timeout', async () => {
    const { loader, create } = e2bModule({
      runCode: async (script: unknown) => ({ logs: { stdout: [verdictFor(script, PASS_JSON)], stderr: [] } }),
      kill: async () => true,
    });
    await new E2BSandbox(
      { apiKey: 'k-e2b', template: ' my-template ', region: 'eu', timeoutMs: 20_000 },
      loader
    ).testFunction('python', 'x', 'add', TESTS);

    expect(create).toHaveBeenCalledTimes(1);
    const opts = (create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(opts.apiKey).toBe('k-e2b');
    expect(opts.template).toBe('my-template');
    expect(opts.timeoutMs as number).toBeGreaterThan(20_000);
    // The E2B SDK has no region option: it must not be forwarded.
    expect(opts).not.toHaveProperty('region');
  });

  it('omits the template when none is configured', async () => {
    const { loader, create } = e2bModule({
      runCode: async (script: unknown) => ({ logs: { stdout: [verdictFor(script, PASS_JSON)], stderr: [] } }),
      kill: async () => true,
    });
    await new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    expect((create.mock.calls[0] as unknown[])[0]).not.toHaveProperty('template');
  });

  it('runs python with the run timeout', async () => {
    const runCode = vi.fn(async (script: unknown) => ({ logs: { stdout: [verdictFor(script, PASS_JSON)], stderr: [] } }));
    const { loader } = e2bModule({ runCode, kill: async () => true });
    await new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS, {
      timeoutMs: 5_000,
    });
    expect(runCode.mock.calls[0][1]).toMatchObject({ language: 'python', timeoutMs: 5_000 });
  });

  it('keeps the raised error next to stderr when the script fails before printing', async () => {
    const { loader } = e2bModule({
      runCode: async () => ({
        logs: { stdout: [], stderr: ['warning\n'] },
        error: { name: 'SyntaxError', value: 'invalid syntax', traceback: '...' },
      }),
      kill: async () => true,
    });
    const result = await new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    expect(result.passed).toBe(false);
    // No verdict came back: a fault of the sandbox or the harness, not a failed test.
    expect(result.details.status).toBe('error');
    expect(result.details.stderr).toContain('warning');
    expect(result.details.stderr).toContain('SyntaxError: invalid syntax');
  });

  it('kills the sandbox even when runCode throws, and keeps the original error', async () => {
    const kill = vi.fn(async () => true);
    const { loader } = e2bModule({
      runCode: async () => {
        throw new Error('timed out');
      },
      kill,
    });
    await expect(
      new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS)
    ).rejects.toThrow('timed out');
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('does not let a failing kill() replace the result', async () => {
    const { loader } = e2bModule({
      runCode: async (script: unknown) => ({ logs: { stdout: [verdictFor(script, PASS_JSON)], stderr: [] } }),
      kill: async () => {
        throw new Error('kill failed');
      },
    });
    const result = await new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    expect(result.passed).toBe(true);
  });

  it('says which package could not be loaded, without echoing the key', async () => {
    const loader: E2BModuleLoader = async () => {
      throw new Error("Cannot find package '@e2b/code-interpreter'");
    };
    const promise = new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    await expect(promise).rejects.toThrow(/@e2b\/code-interpreter could not be loaded/);
    await expect(promise).rejects.not.toThrow(/k-e2b/);
  });

  it('fails clearly when the module has no Sandbox.create', async () => {
    const loader: E2BModuleLoader = async () => ({}) as E2BModuleLike;
    await expect(
      new E2BSandbox(config, loader).testFunction('python', 'x', 'add', TESTS)
    ).rejects.toThrow(/Sandbox\.create is not available/);
  });

  it('refuses to run without a key, before loading the SDK', async () => {
    const loader = vi.fn(async () => ({}) as E2BModuleLike);
    await expect(
      new E2BSandbox({ apiKey: '  ', timeoutMs: 1000 }, loader).testFunction(
        'python',
        'x',
        'add',
        TESTS
      )
    ).rejects.toThrow(/missing E2B_API_KEY/);
    expect(loader).not.toHaveBeenCalled();
  });

  it('supports python only', async () => {
    const { loader } = e2bModule({ runCode: async () => ({}) });
    await expect(
      new E2BSandbox(config, loader).testFunction('javascript', 'x', 'add', TESTS)
    ).rejects.toThrow(/does not run javascript/);
  });
});

interface FakeDaytona {
  loader: DaytonaModuleLoader;
  ctor: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  executeCommand: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
}

function fakeDaytona(
  response: unknown | ((command: unknown) => Promise<unknown>),
  deleteImpl?: () => Promise<unknown>
): FakeDaytona {
  const executeCommand = vi.fn(async (command: unknown) =>
    typeof response === 'function'
      ? (response as (command: unknown) => Promise<unknown>)(command)
      : response
  );
  const del = vi.fn(deleteImpl ?? (async () => undefined));
  const create = vi.fn(async () => ({ process: { executeCommand }, delete: del }));
  const ctor = vi.fn();
  class Daytona {
    constructor(config: unknown) {
      ctor(config);
    }
    create = create;
  }
  const mod = { Daytona } as unknown as DaytonaModuleLike;
  return { loader: async () => mod, ctor, create, executeCommand, del };
}

describe('DaytonaSandbox against the real SDK shape', () => {
  const config = { apiKey: 'k-day', timeoutMs: 20_000 };

  it('passes when the harness prints its JSON on stdout (artifacts.stdout preferred)', async () => {
    const fake = fakeDaytona(async (command) => ({
      exitCode: 0,
      result: `${verdictFor(command, PASS_JSON)}\nwarning on stderr\n`,
      artifacts: { stdout: verdictFor(command, PASS_JSON) },
    }));
    const result = await new DaytonaSandbox(config, fake.loader).testFunction(
      'python',
      'def add(a, b):\n    return a + b',
      'add',
      TESTS
    );
    expect(result.passed).toBe(true);
    expect(result.metadata).toMatchObject({ backend: 'daytona', fallbackChain: ['daytona'] });
    expect(fake.del).toHaveBeenCalledTimes(1);
  });

  it('falls back to result when the toolbox reports no separate stdout', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    const result = await new DaytonaSandbox(config, fake.loader).testFunction(
      'python',
      'x',
      'add',
      TESTS
    );
    expect(result.passed).toBe(true);
  });

  it('builds the client with apiKey and apiUrl (not the deprecated serverUrl)', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox(
      { ...config, apiUrl: ' https://daytona.example/api ' },
      fake.loader
    ).testFunction('python', 'x', 'add', TESTS);
    expect(fake.ctor).toHaveBeenCalledWith({
      apiKey: 'k-day',
      apiUrl: 'https://daytona.example/api',
    });
  });

  it('leaves apiUrl out when it is not configured', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox(config, fake.loader).testFunction('python', 'x', 'add', TESTS);
    expect(fake.ctor).toHaveBeenCalledWith({ apiKey: 'k-day' });
  });

  it('creates an ephemeral sandbox with a creation timeout in seconds', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox({ ...config, timeoutMs: 20_500 }, fake.loader).testFunction(
      'python',
      'x',
      'add',
      TESTS
    );
    const [params, options] = fake.create.mock.calls[0] as [
      Record<string, unknown>,
      { timeout: number },
    ];
    expect(params).toMatchObject({ ephemeral: true, language: 'python' });
    expect(params.autoStopInterval).toBeGreaterThan(0);
    expect(params).not.toHaveProperty('image');
    expect(params).not.toHaveProperty('timeout');
    expect(options).toEqual({ timeout: 21 });
  });

  it('uses the configured workspace image instead of a language', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox(
      { ...config, workspaceImage: ' python:3.12 ' },
      fake.loader
    ).testFunction('python', 'x', 'add', TESTS);
    const params = (fake.create.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(params.image).toBe('python:3.12');
    expect(params).not.toHaveProperty('language');
  });

  it('runs the harness through a python3 heredoc with the timeout in seconds', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox(config, fake.loader).testFunction('python', 'x', 'add', TESTS, {
      timeoutMs: 4_200,
    });
    const [command, cwd, env, timeout] = fake.executeCommand.mock.calls[0] as unknown[];
    expect(String(command)).toMatch(/^python3 - <<'PY'\n/);
    expect(cwd).toBeUndefined();
    expect(env).toBeUndefined();
    expect(timeout).toBe(5);
  });

  it('runs javascript through node', async () => {
    const fake = fakeDaytona(async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }));
    await new DaytonaSandbox(config, fake.loader).testFunction(
      'javascript',
      'function add(a, b) { return a + b; }',
      'add',
      TESTS
    );
    expect(String((fake.executeCommand.mock.calls[0] as unknown[])[0])).toMatch(
      /^node - <<'NODE'\n/
    );
    expect((fake.create.mock.calls[0] as unknown[])[0]).toMatchObject({ language: 'javascript' });
  });

  it('a command that failed without a verdict is a sandbox error carrying the command output, not a failed test', async () => {
    const fake = fakeDaytona({ exitCode: 1, result: 'Traceback: boom' });
    const result = await new DaytonaSandbox(config, fake.loader).testFunction(
      'python',
      'x',
      'add',
      TESTS
    );
    expect(result.passed).toBe(false);
    expect(result.details.status).toBe('error');
    expect(result.details.reason).toBe('command_exit_1');
    expect(result.details.failures).toHaveLength(0);
    expect(result.details.stderr).toBe('Traceback: boom');
    expect(fake.del).toHaveBeenCalledTimes(1);
  });

  it('deletes the sandbox even when the command throws, and keeps the original error', async () => {
    const fake = fakeDaytona(async () => {
      throw new Error('toolbox unreachable');
    });
    await expect(
      new DaytonaSandbox(config, fake.loader).testFunction('python', 'x', 'add', TESTS)
    ).rejects.toThrow('toolbox unreachable');
    expect(fake.del).toHaveBeenCalledTimes(1);
  });

  it('does not let a failing delete() replace the result', async () => {
    const fake = fakeDaytona(
      async (command) => ({ exitCode: 0, result: verdictFor(command, PASS_JSON) }),
      async () => {
        throw new Error('delete failed');
      }
    );
    const result = await new DaytonaSandbox(config, fake.loader).testFunction(
      'python',
      'x',
      'add',
      TESTS
    );
    expect(result.passed).toBe(true);
  });

  it('names the official package when it cannot be loaded, without echoing the key', async () => {
    const loader: DaytonaModuleLoader = async () => {
      throw new Error("Cannot find package '@daytonaio/sdk'");
    };
    const promise = new DaytonaSandbox(config, loader).testFunction('python', 'x', 'add', TESTS);
    await expect(promise).rejects.toThrow(/@daytonaio\/sdk could not be loaded/);
    await expect(promise).rejects.not.toThrow(/k-day/);
  });

  it('fails clearly when the module has no Daytona client', async () => {
    const loader: DaytonaModuleLoader = async () => ({}) as DaytonaModuleLike;
    await expect(
      new DaytonaSandbox(config, loader).testFunction('python', 'x', 'add', TESTS)
    ).rejects.toThrow(/Daytona client is not available/);
  });

  it('refuses to run without a key, before loading the SDK', async () => {
    const loader = vi.fn(async () => ({}) as DaytonaModuleLike);
    await expect(
      new DaytonaSandbox({ apiKey: '', timeoutMs: 1000 }, loader).testFunction(
        'python',
        'x',
        'add',
        TESTS
      )
    ).rejects.toThrow(/missing DAYTONA_API_KEY/);
    expect(loader).not.toHaveBeenCalled();
  });
});

describe('vendor SDK packages', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };

  it('ships the two official SDKs as dependencies of the api package', () => {
    expect(pkg.dependencies['@e2b/code-interpreter']).toMatch(/^\^?\d/);
    expect(pkg.dependencies['@daytonaio/sdk']).toMatch(/^\^?\d/);
  });

  it('never depends on the unscoped `daytona-sdk` placeholder package', () => {
    // On npm, `daytona-sdk` is an empty 278 byte package from an unrelated publisher. The
    // official Daytona SDK is `@daytonaio/sdk`.
    expect(pkg.dependencies).not.toHaveProperty('daytona-sdk');
    for (const file of ['daytona-sandbox.ts', 'e2b-sandbox.ts', 'sandbox-factory.ts']) {
      const source = readFileSync(join(ROOT, 'src', 'runtime', file), 'utf8');
      expect(source, file).not.toMatch(/['"]daytona-sdk['"]/);
    }
  });
});
