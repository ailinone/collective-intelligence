// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type {
  CodeSandbox,
  SandboxRunOptions,
  SandboxRunResult,
  SandboxTestCase,
  SandboxTestResult,
  SupportedLanguage,
} from './code-sandbox';
import { SandboxLanguageUnsupportedError } from './code-sandbox';
import {
  buildInlineHarness,
  buildScriptHarness,
  parseHarnessOutput,
  parseScriptOutput,
} from './sandbox-harness';

/**
 * OpenSandbox backend (OS-T3) — self-hosted sandbox execution behind the
 * existing CodeSandbox contract.
 *
 * Speaks the OpenSandbox Lifecycle + execd HTTP APIs directly (no SDK
 * dependency; Apache-2.0 source audited at 88014e185cb545bdf363671e7eb6e50a01997e48):
 *   POST   /sandboxes                              (create; camelCase body)
 *   GET    /sandboxes/{id}                         (status polling)
 *   GET    /sandboxes/{id}/endpoints/{port}        (execd endpoint resolution)
 *   POST   {endpoint}/command                      (SSE stream of run events)
 *   DELETE /sandboxes/{id}                         (destroy)
 * Auth: `OPEN-SANDBOX-API-KEY` header. execd default port: 44772.
 *
 * One-shot per call (create → exec → destroy), mirroring e2b/daytona usage.
 * Fail-closed: any transport/protocol error throws so MultiBackendSandbox can
 * apply its breaker and fall through to the next backend. Secrets are never
 * included in error messages.
 */
export class OpenSandboxSandbox implements CodeSandbox {
  private readonly serverUrl: string;
  private readonly apiKey?: string;
  private readonly image: string;
  private readonly execdPort: number;
  private readonly cpuLimit: string;
  private readonly memoryLimit: string;
  private readonly sandboxTtlSeconds: number;
  private readonly timeoutMs: number;

  constructor(config: {
    serverUrl?: string;
    apiKey?: string;
    image?: string;
    execdPort?: number;
    cpuLimit?: string;
    memoryLimit?: string;
    sandboxTtlSeconds?: number;
    timeoutMs: number;
  }) {
    if (!config.serverUrl || config.serverUrl.trim().length === 0) {
      throw new Error('OpenSandbox backend is not configured (missing OPENSANDBOX_SERVER_URL)');
    }
    if (!config.image || config.image.trim().length === 0) {
      throw new Error('OpenSandbox backend is not configured (missing OPENSANDBOX_IMAGE)');
    }
    this.serverUrl = config.serverUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.image = config.image;
    this.execdPort = config.execdPort ?? 44772;
    this.cpuLimit = config.cpuLimit ?? '500m';
    this.memoryLimit = config.memoryLimit ?? '512Mi';
    this.sandboxTtlSeconds = config.sandboxTtlSeconds ?? 900;
    this.timeoutMs = config.timeoutMs;
  }

  // ── HTTP helpers ─────────────────────────────────────────────────────────────

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...extra,
    };
    if (this.apiKey && this.apiKey.trim().length > 0) {
      headers['OPEN-SANDBOX-API-KEY'] = this.apiKey;
    }
    return headers;
  }

  private async request(
    method: string,
    url: string,
    init: { body?: unknown; headers?: Record<string, string>; timeoutMs: number }
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: this.headers(init.headers),
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.name : String(error);
      throw new Error(`OpenSandbox request failed (${method}): ${reason}`);
    }
    return response;
  }

  private async ensureOk(response: Response, context: string): Promise<void> {
    if (response.ok) return;
    let detail = '';
    try {
      const body = (await response.json()) as { message?: string; code?: string };
      detail = body?.code ?? (body?.message ? String(body.message).slice(0, 200) : '');
    } catch {
      detail = response.statusText;
    }
    throw new Error(
      `OpenSandbox ${context} failed with status ${response.status}${detail ? `: ${detail}` : ''}`
    );
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  private async createSandbox(deadlineMs: number): Promise<string> {
    const response = await this.request('POST', `${this.serverUrl}/sandboxes`, {
      body: {
        image: { image: this.image },
        resourceLimits: { cpu: this.cpuLimit, memory: this.memoryLimit },
        entrypoint: ['tail', '-f', '/dev/null'],
        timeout: this.sandboxTtlSeconds,
        metadata: { name: 'ailin-ci-code-sandbox' },
      },
      timeoutMs: Math.min(deadlineMs, 15_000),
    });
    await this.ensureOk(response, 'create sandbox');

    const body = (await response.json()) as { sandboxId?: string; id?: string };
    const sandboxId = body?.sandboxId ?? body?.id;
    if (!sandboxId || typeof sandboxId !== 'string') {
      throw new Error('OpenSandbox create sandbox returned no sandbox id');
    }
    return sandboxId;
  }

  private async waitUntilRunning(sandboxId: string, deadlineMs: number): Promise<void> {
    const startedAt = Date.now();
    let lastStatus = 'unknown';
    while (Date.now() - startedAt < deadlineMs) {
      const response = await this.request(
        'GET',
        `${this.serverUrl}/sandboxes/${encodeURIComponent(sandboxId)}`,
        { timeoutMs: 10_000 }
      );
      if (response.status === 404) {
        // Eventual consistency right after create: the sandbox row may not be
        // observable yet. Treat as "not ready" rather than fatal.
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      await this.ensureOk(response, 'get sandbox status');
      const body = (await response.json()) as { status?: string };
      lastStatus = body?.status ?? 'unknown';
      if (lastStatus === 'Running' || lastStatus === 'Allocated') return;
      if (lastStatus === 'Error' || lastStatus === 'Failed' || lastStatus === 'Expired') {
        throw new Error(`OpenSandbox reached terminal status ${lastStatus}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`OpenSandbox sandbox not ready in time (status=${lastStatus})`);
  }

  private async resolveExecdEndpoint(
    sandboxId: string
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const response = await this.request(
      'GET',
      `${this.serverUrl}/sandboxes/${encodeURIComponent(sandboxId)}/endpoints/${this.execdPort}`,
      { timeoutMs: 10_000 }
    );
    await this.ensureOk(response, 'resolve execd endpoint');
    const body = (await response.json()) as {
      url?: string;
      host?: string;
      port?: number;
      headers?: Record<string, string>;
    };
    const url =
      body?.url ?? (body?.host ? `http://${body.host}:${body.port ?? this.execdPort}` : undefined);
    if (!url) {
      throw new Error('OpenSandbox endpoint resolution returned no URL');
    }
    return { url: url.replace(/\/+$/, ''), headers: body?.headers ?? {} };
  }

  private async destroySandbox(sandboxId: string): Promise<void> {
    try {
      await this.request('DELETE', `${this.serverUrl}/sandboxes/${encodeURIComponent(sandboxId)}`, {
        timeoutMs: 10_000,
      });
    } catch {
      // Best-effort: destroy failures must not mask the execution result.
      // The sandbox TTL bounds any leaked instance.
    }
  }

  // ── Execution ────────────────────────────────────────────────────────────────

  private buildCommand(lang: SupportedLanguage, script: string): string {
    if (lang === 'python') {
      return `python - <<'PY'\n${script}\nPY`;
    }
    if (lang === 'javascript' || lang === 'typescript') {
      return `node - <<'NODE'\n${script}\nNODE`;
    }
    throw new SandboxLanguageUnsupportedError('opensandbox', lang);
  }

  private async executeCommand(
    endpoint: { url: string; headers: Record<string, string> },
    command: string,
    timeoutMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const response = await this.request('POST', `${endpoint.url}/command`, {
      body: { command, timeout: Math.max(1_000, Math.floor(timeoutMs)) },
      headers: { Accept: 'text/event-stream', ...endpoint.headers },
      timeoutMs: timeoutMs + 5_000,
    });
    await this.ensureOk(response, 'execute command');

    const raw = await response.text();
    return parseCommandStream(raw);
  }

  async testFunction(
    lang: SupportedLanguage,
    userCode: string,
    functionName: string,
    tests: SandboxTestCase[],
    options: SandboxRunOptions = {}
  ): Promise<SandboxTestResult> {
    const totalBudgetMs = options.timeoutMs ?? this.timeoutMs;
    const harness = buildInlineHarness(lang, userCode, functionName, tests, {
      timeoutMs: totalBudgetMs,
    });
    const output = await this.runHarness(lang, harness.script, totalBudgetMs);
    const result = parseHarnessOutput(
      lang,
      functionName,
      tests,
      output.stdout,
      output.stderr,
      'opensandbox',
      harness.nonce
    );
    if (result.details.status === 'error' && output.exitCode !== null && output.exitCode !== 0) {
      result.details.reason = `command_exit_${output.exitCode}`;
    }
    return result;
  }

  async runScript(
    lang: SupportedLanguage,
    code: string,
    options: SandboxRunOptions = {}
  ): Promise<SandboxRunResult> {
    const totalBudgetMs = options.timeoutMs ?? this.timeoutMs;
    const harness = buildScriptHarness(lang, code, { timeoutMs: totalBudgetMs });
    const output = await this.runHarness(lang, harness.script, totalBudgetMs);
    const result = parseScriptOutput(output.stdout, output.stderr, 'opensandbox', harness.nonce);
    if (result.status === 'error' && output.exitCode !== null && output.exitCode !== 0) {
      result.reason = `command_exit_${output.exitCode}`;
    }
    return result;
  }

  /** Provision a sandbox, run the harness script in it and always destroy it. */
  private async runHarness(
    lang: SupportedLanguage,
    script: string,
    totalBudgetMs: number
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const startedAt = Date.now();
    const remaining = () => totalBudgetMs - (Date.now() - startedAt);

    // Validate language before provisioning anything (fail fast, no sandbox leak).
    const command = this.buildCommand(lang, script);

    // Reserve budget: create+ready ≤ 40%, exec gets the rest, destroy is off-budget.
    const sandboxId = await this.createSandbox(Math.min(15_000, Math.max(5_000, remaining())));
    try {
      await this.waitUntilRunning(sandboxId, Math.max(5_000, Math.floor(remaining() * 0.4)));
      const endpoint = await this.resolveExecdEndpoint(sandboxId);
      return await this.executeCommand(endpoint, command, Math.max(5_000, remaining()));
    } finally {
      await this.destroySandbox(sandboxId);
    }
  }
}

// ── SSE parsing ────────────────────────────────────────────────────────────────

interface RunStreamEvent {
  type?: string;
  text?: string;
  exit_code?: number;
  error?: { exit_code?: number; name?: string; message?: string };
}

/**
 * Parses the execd `/command` response. The documented transport is SSE
 * (`event:`/`data:` frames, JSON payloads); degenerate servers may return a
 * bare JSON object — both are handled.
 */
export function parseCommandStream(raw: string): {
  stdout: string;
  stderr: string;
  exitCode: number | null;
} {
  const events = parseSseEvents(raw);
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;

  for (const event of events) {
    const type = event.type ?? '';
    if (type === 'stdout' && typeof event.text === 'string') {
      stdout += event.text;
    } else if (type === 'stderr' && typeof event.text === 'string') {
      stderr += event.text;
    } else if (type === 'execution_complete') {
      exitCode = typeof event.exit_code === 'number' ? event.exit_code : (exitCode ?? 0);
    } else if (type === 'error') {
      const code = event.error?.exit_code;
      exitCode = typeof code === 'number' ? code : 1;
      const name = event.error?.name ?? 'error';
      const message = event.error?.message ?? '';
      stderr += `${stderr ? '\n' : ''}${name}${message ? `: ${message}` : ''}`;
    }
  }
  return { stdout, stderr, exitCode };
}

function parseSseEvents(raw: string): RunStreamEvent[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  // Fast path: bare JSON object (no SSE framing).
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as RunStreamEvent;
      return [parsed];
    } catch {
      // fall through to SSE framing
    }
  }

  const events: RunStreamEvent[] = [];
  for (const frame of trimmed.split(/\r?\n\r?\n/)) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload.length === 0 || payload === '[DONE]') continue;
      try {
        events.push(JSON.parse(payload) as RunStreamEvent);
      } catch {
        // Skip malformed frames; a partial final frame is not fatal.
      }
    }
  }
  return events;
}
