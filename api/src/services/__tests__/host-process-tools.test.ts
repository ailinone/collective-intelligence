// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-18: tools that start a program on the API host (code-quality tools, git) are refused outside
 * development/test, workflow steps cannot carry a host command, and a symlink planted under the
 * tools base cannot lead a file tool out of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pino from 'pino';

const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, result: { stdout: string; stderr: string }) => void
    ) => {
      callback(null, { stdout: '', stderr: '' });
    }
  )
);

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: execFileMock };
});

const { executeHealFileTool, executeRegisterWorkflowTool, resolveLocalNodeTool } =
  await import('@/services/advanced-tool-execution-service');
const { executeGitStatusTool, isPathWithinDirectory } = await import('@/services/tool-execution-service');

const log = pino({ level: 'silent' });
let workDir: string;

beforeEach(() => {
  execFileMock.mockClear();
  workDir = mkdtempSync(path.join(tmpdir(), 'host-process-'));
  writeFileSync(path.join(workDir, 'script.py'), 'print(1)\n');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workDir, { recursive: true, force: true });
});

function context() {
  return { workingDirectory: workDir, log, organizationId: 'org-1', userId: 'user-1' };
}

describe('code-quality tools on the API host', () => {
  it('run in a test runtime (positive control)', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const result = await executeHealFileTool({ filePath: 'script.py', dryRun: true }, 'call-1', context());
    expect(result.success).toBe(true);
    expect(execFileMock).toHaveBeenCalled();
  });

  it('are refused in production before any process starts', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const result = await executeHealFileTool({ filePath: 'script.py', dryRun: true }, 'call-1', context());
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/disabled in this runtime/);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('are refused when NODE_ENV is unset', async () => {
    vi.stubEnv('NODE_ENV', '');
    const result = await executeHealFileTool({ filePath: 'script.py', dryRun: true }, 'call-1', context());
    expect(result.success).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('run in production only with the explicit operator opt-in', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('TOOLS_HOST_PROCESS_MODE', 'allow');
    const result = await executeHealFileTool({ filePath: 'script.py', dryRun: true }, 'call-1', context());
    expect(result.success).toBe(true);
    expect(execFileMock).toHaveBeenCalled();
  });
});

describe('git tools on the API host', () => {
  it('run in a test runtime (positive control)', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    await executeGitStatusTool('call-1', context());
    expect(execFileMock).toHaveBeenCalledWith('git', ['status', '--porcelain'], expect.anything(), expect.any(Function));
  });

  it('are refused in production before any process starts', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const result = await executeGitStatusTool('call-1', context());
    expect(result.success).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('local Node tools', () => {
  it('resolve only from the installation node_modules/.bin, never a package runner', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'install-'));
    try {
      expect(() => resolveLocalNodeTool('tsc', root)).toThrow(/not installed/);
      mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(path.join(root, 'node_modules', '.bin', 'tsc'), '');
      expect(resolveLocalNodeTool('tsc', root)).toBe(path.join(root, 'node_modules', '.bin', 'tsc'));
      expect(() => resolveLocalNodeTool('cowsay', root)).toThrow(/Unknown local tool/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('workflow registration', () => {
  it('accepts tool steps (positive control)', async () => {
    const result = await executeRegisterWorkflowTool(
      { workflow: { id: 'wf-ok', name: 'ok', steps: [{ id: 's1', name: 'read', tool: 'read_file', params: {} }] } },
      'call-1',
      context()
    );
    expect(result.success).toBe(true);
  });

  it('refuses a step that names a host command', async () => {
    const result = await executeRegisterWorkflowTool(
      { workflow: { id: 'wf-cmd', name: 'cmd', steps: [{ id: 's1', name: 'run', command: 'curl example.com' }] } },
      'call-1',
      context()
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/cannot run host commands/);
    expect(execFileMock).not.toHaveBeenCalled();
  });
});

describe('file tool path guard', () => {
  it('admits a path under the base and refuses a symlink that leads out of it', () => {
    const outside = mkdtempSync(path.join(tmpdir(), 'outside-'));
    try {
      writeFileSync(path.join(outside, 'secret.txt'), 'x');
      symlinkSync(outside, path.join(workDir, 'escape'));
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'script.py'))).toBe(true);
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'new', 'file.txt'))).toBe(true);
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'escape', 'secret.txt'))).toBe(false);
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'escape', 'new.txt'))).toBe(false);
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'escape'))).toBe(false);
      expect(isPathWithinDirectory(workDir, path.join(workDir, '..', 'x'))).toBe(false);
      vi.stubEnv('TOOLS_PATH_SYMLINK_CHECK', 'off');
      expect(isPathWithinDirectory(workDir, path.join(workDir, 'escape', 'secret.txt'))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
