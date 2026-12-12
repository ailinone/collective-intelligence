// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxBackendUnavailableError } from '../../runtime/code-sandbox';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('child_process', () => ({ spawn: spawnMock }));

import { LocalProcessSandbox } from '../../runtime/local-process-sandbox';

const CASES = [{ args: [1], expected: 1 }];

describe('LocalProcessSandbox production guard (defence in depth)', () => {
  let savedNodeEnv: string | undefined;

  beforeEach(() => {
    savedNodeEnv = process.env.NODE_ENV;
    spawnMock.mockReset();
  });

  afterEach(() => {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
  });

  it.each(['production', 'Production', 'PRODUCTION', 'production ', ' Production\t'])(
    'refuses to run anything when NODE_ENV=%j, even if built directly',
    async (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;

      const error = (await new LocalProcessSandbox()
        .testFunction('python', 'def f(x):\n    return x\n', 'f', CASES)
        .catch((err: unknown) => err)) as SandboxBackendUnavailableError;

      expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
      expect(error.code).toBe('sandbox_backend_unavailable');
      // The message may reach a tenant: generic. The reason is in `detail`.
      expect(error.message).not.toMatch(/NODE_ENV/);
      expect(error.detail).toMatch(/only runs when NODE_ENV is development or test/);
      expect(spawnMock).not.toHaveBeenCalled();
    }
  );

  // S0-08: a missing or unrecognised NODE_ENV is production for this guard.
  it.each([undefined, '', 'staging', 'prod', 'dev'])(
    'refuses to run anything when NODE_ENV=%j (not an explicit development/test runtime)',
    async (nodeEnv) => {
      if (nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = nodeEnv;

      const error = (await new LocalProcessSandbox()
        .testFunction('python', 'def f(x):\n    return x\n', 'f', CASES)
        .catch((err: unknown) => err)) as SandboxBackendUnavailableError;

      expect(error).toBeInstanceOf(SandboxBackendUnavailableError);
      expect(spawnMock).not.toHaveBeenCalled();
    }
  );

  it('refuses for every supported language in production, before any process is spawned', async () => {
    process.env.NODE_ENV = 'production';

    for (const lang of ['javascript', 'typescript', 'python', 'go', 'java', 'csharp'] as const) {
      await expect(
        new LocalProcessSandbox().testFunction(lang, 'code', 'f', CASES)
      ).rejects.toBeInstanceOf(SandboxBackendUnavailableError);
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not refuse outside production (the guard is the only thing it adds)', async () => {
    process.env.NODE_ENV = 'test';

    // The sandbox writes its scratch files under os.tmpdir(); point that at a
    // throwaway directory so this test leaves nothing behind.
    const scratch = mkdtempSync(join(tmpdir(), 'lps-guard-'));
    const savedTmp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = scratch;
    try {
      // java has no harness generator, so the sandbox itself rejects it. That
      // proves control got past the guard without spawning anything.
      const error = await new LocalProcessSandbox()
        .testFunction('java', 'class A {}', 'f', CASES)
        .catch((err: unknown) => err);

      expect(error).not.toBeInstanceOf(SandboxBackendUnavailableError);
      expect(String(error)).toMatch(/Language not supported in harness generator/);
      expect(spawnMock).not.toHaveBeenCalled();
    } finally {
      for (const [key, value] of Object.entries(savedTmp)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
