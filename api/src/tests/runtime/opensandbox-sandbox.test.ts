// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenSandboxSandbox, parseCommandStream } from '../../runtime/opensandbox-sandbox';
import { createCodeSandbox } from '../../runtime/sandbox-factory';
import { PASS_VERDICT, verdictFor } from './harness-verdict';

/**
 * OpenSandbox backend (OS-T3) tests. These exercise the adapter against a
 * local HTTP double of the OpenSandbox Lifecycle + execd APIs — contract
 * fidelity, fail-closed behavior and wiring — without a real server
 * (real-server E2E runs in the OS-05 deployment environment).
 */

interface FakeState {
  requests: string[];
  created: string[];
  destroyed: string[];
}

async function startFakeOpenSandbox(
  sseResponse: (command: string) => string
): Promise<{ server: http.Server; state: FakeState; url: string }> {
  const state: FakeState = { requests: [], created: [], destroyed: [] };

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    state.requests.push(`${req.method} ${url}`);

    const auth = req.headers['open-sandbox-api-key'];
    const isLifecycle = url === '/sandboxes' || /^\/sandboxes\/[^/]+$/.test(url);
    if (isLifecycle && url !== '/health' && auth !== 'test-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'MISSING_API_KEY', message: 'no key' }));
      return;
    }

    if (req.method === 'POST' && url === '/sandboxes') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        if (!parsed.image?.image || !parsed.resourceLimits?.cpu || !Array.isArray(parsed.entrypoint)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'INVALID_REQUEST', message: 'missing image/limits/entrypoint' }));
          return;
        }
        const id = `sbx-${state.created.length + 1}`;
        state.created.push(id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sandboxId: id, status: 'Pending' }));
      });
      return;
    }

    const statusMatch = url.match(/^\/sandboxes\/(sbx-\d+)$/);
    if (req.method === 'GET' && statusMatch) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'Running' }));
      return;
    }
    if (req.method === 'DELETE' && statusMatch) {
      state.destroyed.push(statusMatch[1]);
      res.writeHead(204);
      res.end();
      return;
    }

    const endpointMatch = url.match(/^\/sandboxes\/(sbx-\d+)\/endpoints\/44772$/);
    if (req.method === 'GET' && endpointMatch) {
      const address = server.address() as AddressInfo;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: `http://127.0.0.1:${address.port}` }));
      return;
    }

    if (req.method === 'POST' && url === '/command') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        // The harness script travels in the command; the fake answers the way the
        // real harness would, with a verdict line carrying that run's nonce.
        const command = (JSON.parse(body) as { command?: string }).command ?? '';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sseResponse(command));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'NOT_FOUND', message: url }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { server, state, url: `http://127.0.0.1:${address.port}` };
}

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n`)
    .join('\n');
}

const passEvents = (command: string) => [
  { type: 'stdout', text: verdictFor(command, PASS_VERDICT) },
  { type: 'execution_complete', exit_code: 0 },
];

describe('parseCommandStream', () => {
  it('accumulates stdout/stderr and exit code from SSE frames', () => {
    const raw = sse([
      { type: 'stdout', text: 'part1' },
      { type: 'stderr', text: 'warn' },
      { type: 'stdout', text: 'part2' },
      { type: 'execution_complete', exit_code: 0 },
    ]);
    const parsed = parseCommandStream(raw);
    expect(parsed.stdout).toBe('part1part2');
    expect(parsed.stderr).toBe('warn');
    expect(parsed.exitCode).toBe(0);
  });

  it('handles CRLF framing and skips malformed frames', () => {
    const raw = [
      'event: stdout\r\ndata: {"type":"stdout","text":"x"}\r\n\r\n',
      'data: not-json\r\n\r\n',
      'data: {"type":"execution_complete","exit_code":2}\r\n\r\n',
    ].join('');
    const parsed = parseCommandStream(raw);
    expect(parsed.stdout).toBe('x');
    expect(parsed.exitCode).toBe(2);
  });

  it('accepts a bare JSON body (degenerate server)', () => {
    const parsed = parseCommandStream('{"type":"execution_complete","exit_code":0}');
    expect(parsed.exitCode).toBe(0);
  });

  it('maps error events to a non-zero exit code', () => {
    const raw = sse([{ type: 'error', error: { exit_code: 127, name: 'ExitError', message: 'not found' } }]);
    const parsed = parseCommandStream(raw);
    expect(parsed.exitCode).toBe(127);
    expect(parsed.stderr).toContain('ExitError');
  });

  it('returns null exit code when no completion event arrives', () => {
    const parsed = parseCommandStream(sse([{ type: 'stdout', text: 'partial' }]));
    expect(parsed.exitCode).toBeNull();
    expect(parsed.stdout).toBe('partial');
  });
});

describe('OpenSandboxSandbox', () => {
  let fake: ReturnType<typeof startFakeOpenSandbox>;

  afterEach(async () => {
    if (fake) await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  function makeBackend(): OpenSandboxSandbox {
    return new OpenSandboxSandbox({
      serverUrl: fake.url,
      apiKey: 'test-key',
      image: 'registry.example/ailin/ci-sandbox:test',
      timeoutMs: 8000,
    });
  }

  it('runs the python harness end-to-end and destroys the sandbox', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    const backend = makeBackend();

    const result = await backend.testFunction('python', 'def add(a, b):\n    return a + b', 'add', [
      { args: [1, 2], expected: 3 },
    ]);

    expect(result.passed).toBe(true);
    expect(result.details.passedCases).toBe(1);
    expect(result.metadata?.backend).toBe('opensandbox');
    expect(fake.state.created).toHaveLength(1);
    expect(fake.state.destroyed).toEqual(fake.state.created);
    // Auth header and camelCase create contract were used.
    expect(fake.state.requests).toContainEqual(expect.stringMatching(/^POST \/sandboxes$/));
  });

  it('supports the node harness', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    const backend = makeBackend();

    const result = await backend.testFunction(
      'javascript',
      'function join(a, b) { return a + b; }',
      'join',
      [{ args: ['o', 'k'], expected: 'ok' }]
    );
    expect(result.passed).toBe(true);
  });

  it('reports a command that failed without a verdict as a sandbox error, not an exception and not a failed test', async () => {
    fake = await startFakeOpenSandbox(() =>
      sse([
        { type: 'stderr', text: 'boom' },
        { type: 'execution_complete', exit_code: 1 },
      ])
    );
    const backend = makeBackend();

    const result = await backend.testFunction('python', 'def add(a, b):\n    return a + b', 'add', [
      { args: [1, 2], expected: 3 },
    ]);
    expect(result.passed).toBe(false);
    // No verdict came back: a fault of the sandbox or the harness, not a failed test.
    expect(result.details.status).toBe('error');
    expect(result.details.reason).toBe('command_exit_1');
    expect(result.details.stderr).toBe('boom');
    // Sandbox is still cleaned up on failure paths.
    expect(fake.state.destroyed).toEqual(fake.state.created);
  });

  it('fails closed on create errors (401) without invoking exec', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    const backend = new OpenSandboxSandbox({
      serverUrl: fake.url,
      apiKey: 'wrong-key',
      image: 'registry.example/ailin/ci-sandbox:test',
      timeoutMs: 8000,
    });

    await expect(
      backend.testFunction('python', 'def add(a, b):\n    return a + b', 'add', [{ args: [1, 2], expected: 3 }])
    ).rejects.toThrow(/status 401/);
    expect(fake.state.requests.filter((r) => r.startsWith('POST /command'))).toHaveLength(0);
  });

  it('rejects unsupported languages before creating any sandbox', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    const backend = makeBackend();

    await expect(
      backend.testFunction('java', 'class A {}', 'main', [{ args: [], expected: null }])
    ).rejects.toThrow(/not implemented for language: java/);
    expect(fake.state.created).toHaveLength(0);
  });

  it('requires server URL and image (fail-closed construction)', () => {
    expect(() => new OpenSandboxSandbox({ timeoutMs: 1000 })).toThrow(/OPENSANDBOX_SERVER_URL/);
    expect(
      () => new OpenSandboxSandbox({ serverUrl: 'http://x', timeoutMs: 1000 })
    ).toThrow(/OPENSANDBOX_IMAGE/);
  });
});

describe('sandbox-factory wiring (OS-T3 default-off)', () => {
  let fake: ReturnType<typeof startFakeOpenSandbox>;

  afterEach(async () => {
    if (fake) await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  it('routes through the backend when explicitly enabled', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    vi.stubEnv('OPENSANDBOX_ENABLED', 'true');
    vi.stubEnv('OPENSANDBOX_SERVER_URL', fake.url);
    vi.stubEnv('OPENSANDBOX_API_KEY', 'test-key');
    vi.stubEnv('OPENSANDBOX_IMAGE', 'registry.example/ailin/ci-sandbox:test');
    vi.stubEnv('SANDBOX_BACKENDS_ORDER', 'opensandbox');

    const sandbox = createCodeSandbox();
    const result = await sandbox.testFunction('python', 'def add(a, b):\n    return a + b', 'add', [
      { args: [1, 2], expected: 3 },
    ]);
    expect(result.passed).toBe(true);
    expect(result.metadata?.backend).toBe('opensandbox');
    expect(fake.state.created).toHaveLength(1);
  });

  it('stays absent when the flag is off, even if configured', async () => {
    fake = await startFakeOpenSandbox((command) => sse(passEvents(command)));
    vi.stubEnv('OPENSANDBOX_SERVER_URL', fake.url);
    vi.stubEnv('OPENSANDBOX_API_KEY', 'test-key');
    vi.stubEnv('OPENSANDBOX_IMAGE', 'registry.example/ailin/ci-sandbox:test');
    vi.stubEnv('SANDBOX_BACKENDS_ORDER', 'opensandbox');
    // OPENSANDBOX_ENABLED deliberately unset.

    const sandbox = createCodeSandbox();
    let error: unknown;
    try {
      await sandbox.testFunction('python', 'def add(a, b):\n    return a + b', 'add', [
        { args: [1, 2], expected: 3 },
      ]);
    } catch (err) {
      error = err; // local fallback may or may not have python available
    }
    // The OpenSandbox server must never be contacted when the flag is off.
    expect(fake.state.created).toHaveLength(0);
    if (error) {
      expect(String(error)).not.toContain('OpenSandbox');
    }
  });
});
