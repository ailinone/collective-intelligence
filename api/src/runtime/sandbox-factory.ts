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
  SandboxBackend,
  SandboxRunOptions,
  SandboxRunResult,
  SandboxTestCase,
  SandboxTestResult,
  SupportedLanguage,
} from './code-sandbox';
import {
  NETWORK_ISOLATING_BACKENDS,
  SandboxBackendUnavailableError,
  SandboxLanguageUnsupportedError,
  isLocalSandboxAdmitted,
  isProductionRuntime,
} from './code-sandbox';
import { LocalProcessSandbox } from './local-process-sandbox';
import { E2BSandbox } from './e2b-sandbox';
import { DaytonaSandbox } from './daytona-sandbox';
import { OpenSandboxSandbox } from './opensandbox-sandbox';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'sandbox-factory' });

interface BackendEntry {
  backend: SandboxBackend;
  sandbox: CodeSandbox;
}

function parseBackendOrder(value: string | undefined): SandboxBackend[] {
  const defaults: SandboxBackend[] = ['e2b', 'daytona', 'local'];
  if (!value || value.trim().length === 0) return defaults;

  const parsed = value
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
    .filter(
      (entry): entry is SandboxBackend =>
        entry === 'e2b' || entry === 'daytona' || entry === 'local' || entry === 'opensandbox'
    );
  return parsed.length > 0 ? parsed : defaults;
}

function hasCredential(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

// Vendor SDK sandboxes (e2b, daytona) are only wired into the chain when their
// API key is present. Their SDKs (@e2b/code-interpreter and the official
// @daytonaio/sdk) are dependencies of this package, loaded on first use:
// building entries without credentials only guarantees per-request failures,
// pollutes the circuit breaker and lies in the fallbackChain metadata. Gating
// here keeps the chain honest: a backend either is usable or is not attempted
// at all.
//
// The `local` backend runs untrusted code as a child process INSIDE this API
// process (same container, same secrets, same network). It is development
// tooling: it is admitted only when NODE_ENV is explicitly `development` or
// `test` (S0-08, `isLocalSandboxAdmitted`). An unset, empty or misspelled
// NODE_ENV counts as production and drops it, and nothing re-enables it
// there, not even ALLOW_LOCAL_SANDBOX_FALLBACK=true (that flag used to be a
// break-glass; it is now ignored and only reported by
// `warnIfLocalFallbackFlagIgnored`). The image's final stage also sets
// NODE_ENV=production, so a service started from it without the compose
// file is protected too.
export function resolveSandboxBackends(
  order: SandboxBackend[],
  env: NodeJS.ProcessEnv = process.env
): SandboxBackend[] {
  const enableLocal = isLocalSandboxAdmitted(env);

  const resolved: SandboxBackend[] = [];
  for (const backend of order) {
    if (backend === 'local') {
      if (enableLocal) resolved.push(backend);
      continue;
    }
    if (backend === 'e2b' && !hasCredential(env.E2B_API_KEY)) continue;
    if (backend === 'daytona' && !hasCredential(env.DAYTONA_API_KEY)) continue;
    resolved.push(backend);
  }
  return resolved;
}

let localFallbackFlagWarned = false;

// An operator who still has ALLOW_LOCAL_SANDBOX_FALLBACK=true in the production
// environment (the GitHub variable, the compose file or a hand-made service
// env) must learn that it no longer does anything, instead of assuming the
// local fallback is armed. Logged once per process, never throws: refusing to
// boot over a stale variable would turn a hardening change into an outage.
// It fires when the first MultiBackendSandbox is built (the `getCodeSandbox()`
// singleton, created when CodeExecutionService is first instantiated, which
// happens while the code routes are registered at boot). A process that never
// builds the sandbox never warns.
export function warnIfLocalFallbackFlagIgnored(env: NodeJS.ProcessEnv = process.env): void {
  if (localFallbackFlagWarned) return;
  if (!isProductionRuntime(env)) return;
  if ((env.ALLOW_LOCAL_SANDBOX_FALLBACK || '').toLowerCase() !== 'true') return;
  localFallbackFlagWarned = true;
  log.warn(
    {
      event: 'sandbox_local_fallback_flag_ignored',
      flag: 'ALLOW_LOCAL_SANDBOX_FALLBACK',
      nodeEnv: 'production',
    },
    'ALLOW_LOCAL_SANDBOX_FALLBACK=true is ignored in production: the local process sandbox is never used there. Remove the variable and configure E2B, Daytona or OpenSandbox instead.'
  );
}

/** Test hook: lets a test observe the once-per-process warning again. */
export function __resetSandboxFactoryWarningsForTests(): void {
  localFallbackFlagWarned = false;
}

// OpenSandbox (OS-T3) is opt-in: it must be explicitly enabled AND fully
// configured (server URL + image) before it enters the fallback chain. Without
// all three, the backend is silently absent — fail-closed to e2b/daytona/local.
function shouldEnableOpenSandboxBackend(): boolean {
  if ((process.env.OPENSANDBOX_ENABLED || '').toLowerCase() !== 'true') return false;
  const url = process.env.OPENSANDBOX_SERVER_URL;
  const image = process.env.OPENSANDBOX_IMAGE;
  return Boolean(url && url.trim().length > 0 && image && image.trim().length > 0);
}

function getDefaultTimeoutMs(): number {
  const parsed = Number(process.env.SANDBOX_DEFAULT_TIMEOUT_MS || 30000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
}

// ── Per-backend circuit breaker ───────────────────────────────────────────────
// The fallback chain is strictly sequential and each backend gets a FULL
// timeout (default 30s) before the next is tried — a dead E2B meant every
// /v1/code/execute call waited ~30s (or ~60s with Daytona also down) before
// reaching the local backend, on every single request. Running backends
// concurrently is NOT an option here (this executes user code — duplicated
// side effects/cost), so instead a small breaker skips a backend for a
// cooldown window after consecutive failures: the first failing request pays
// the timeout once, subsequent requests go straight to the next backend. The
// LAST backend in the chain is always attempted (final resort — never skip
// everything).
const BREAKER_THRESHOLD = Number(process.env.SANDBOX_BREAKER_THRESHOLD) || 2;
const BREAKER_COOLDOWN_MS = Number(process.env.SANDBOX_BREAKER_COOLDOWN_MS) || 60_000;

interface BreakerState {
  consecutiveFailures: number;
  openUntil: number;
}

// What a tenant may read when the platform has no usable sandbox. The same text
// ends up in the `/v1/code/execute` response, so it names no vendor, no env var
// and no per-backend error; those go to the server log (the `log.error` calls in
// `testFunction`) and to the non-enumerable `error.detail`.
const PUBLIC_UNAVAILABLE_NOTICE = 'Code execution is temporarily unavailable.';

export class MultiBackendSandbox implements CodeSandbox {
  private readonly backends: BackendEntry[];
  private readonly order: SandboxBackend[];
  private readonly breaker = new Map<SandboxBackend, BreakerState>();

  constructor(order: SandboxBackend[]) {
    const timeoutMs = getDefaultTimeoutMs();
    const entries: BackendEntry[] = [];
    this.order = order;

    warnIfLocalFallbackFlagIgnored();

    for (const backend of resolveSandboxBackends(order)) {
      if (backend === 'e2b') {
        entries.push({
          backend,
          sandbox: new E2BSandbox({
            apiKey: process.env.E2B_API_KEY,
            template: process.env.E2B_TEMPLATE,
            region: process.env.E2B_REGION,
            timeoutMs,
          }),
        });
        continue;
      }

      if (backend === 'opensandbox' && shouldEnableOpenSandboxBackend()) {
        entries.push({
          backend,
          sandbox: new OpenSandboxSandbox({
            serverUrl: process.env.OPENSANDBOX_SERVER_URL,
            apiKey: process.env.OPENSANDBOX_API_KEY,
            image: process.env.OPENSANDBOX_IMAGE,
            execdPort: Number(process.env.OPENSANDBOX_EXECD_PORT || 44772) || 44772,
            cpuLimit: process.env.OPENSANDBOX_CPU_LIMIT,
            memoryLimit: process.env.OPENSANDBOX_MEMORY_LIMIT,
            sandboxTtlSeconds: Number(process.env.OPENSANDBOX_TTL_SECONDS || 900) || 900,
            timeoutMs,
          }),
        });
        continue;
      }

      if (backend === 'daytona') {
        entries.push({
          backend,
          sandbox: new DaytonaSandbox({
            apiUrl: process.env.DAYTONA_API_URL,
            apiKey: process.env.DAYTONA_API_KEY,
            workspaceImage: process.env.DAYTONA_WORKSPACE_IMAGE,
            timeoutMs,
          }),
        });
        continue;
      }

      if (backend === 'local') {
        entries.push({
          backend,
          sandbox: new LocalProcessSandbox(),
        });
      }
    }

    this.backends = entries;
  }

  async testFunction(
    lang: SupportedLanguage,
    userCode: string,
    functionName: string,
    tests: SandboxTestCase[],
    options?: SandboxRunOptions
  ): Promise<SandboxTestResult> {
    return this.runOnChain(lang, options, (sandbox) =>
      sandbox.testFunction(lang, userCode, functionName, tests, options)
    );
  }

  async runScript(
    lang: SupportedLanguage,
    code: string,
    options?: SandboxRunOptions
  ): Promise<SandboxRunResult> {
    return this.runOnChain(lang, options, (sandbox, backend) => {
      if (typeof sandbox.runScript !== 'function') {
        throw new SandboxLanguageUnsupportedError(backend, lang);
      }
      return sandbox.runScript(lang, code, options);
    });
  }

  /**
   * Run `call` on the first backend of the chain that can take it, in order.
   * A backend that cannot run the language is skipped without a breaker
   * penalty (it is not unhealthy); a backend that fails is recorded and the
   * next one is tried. The result carries the chain that was walked.
   */
  private async runOnChain<
    T extends { metadata?: { backend: SandboxBackend; fallbackChain?: SandboxBackend[] } },
  >(
    lang: SupportedLanguage,
    options: SandboxRunOptions | undefined,
    call: (sandbox: CodeSandbox, backend: SandboxBackend) => Promise<T>
  ): Promise<T> {
    // Isolation requested: only backends that enforce it may run the code.
    const candidates =
      options?.network === 'none'
        ? this.backends.filter((entry) => NETWORK_ISOLATING_BACKENDS.has(entry.backend))
        : this.backends;

    if (candidates.length === 0) {
      // Fail closed: every configured backend was gated out (missing vendor
      // credentials, OpenSandbox not enabled) and local execution is not
      // admitted. Never silently escape to a local process in production:
      // surface a typed error instead. The actionable text (what to configure)
      // is for the operator: it goes to the log and to `error.detail`, not into
      // `error.message`, which reaches the tenant.
      const detail =
        (options?.network === 'none'
          ? 'No sandbox backend that enforces network isolation is configured (network: none was requested; only e2b and daytona qualify, never local). '
          : '') +
        'No sandbox backend available: configure E2B_API_KEY or DAYTONA_API_KEY (their SDKs, @e2b/code-interpreter and @daytonaio/sdk, ship with the api package), or enable the opensandbox backend (OPENSANDBOX_ENABLED=true with OPENSANDBOX_SERVER_URL and OPENSANDBOX_IMAGE, and list opensandbox in SANDBOX_BACKENDS_ORDER). The local process backend is only used when NODE_ENV is development or test. Review SANDBOX_BACKENDS_ORDER.';
      log.error(
        {
          event: 'sandbox_backend_unavailable',
          reason: 'empty_chain',
          configuredOrder: this.order,
          networkIsolationRequired: options?.network === 'none',
          lang,
        },
        detail
      );
      throw new SandboxBackendUnavailableError(
        `No sandbox backend available. ${PUBLIC_UNAVAILABLE_NOTICE}`,
        detail
      );
    }

    const fallbackChain: SandboxBackend[] = [];
    const errors: Array<{ backend: SandboxBackend; reason: string }> = [];
    let unsupported = 0;
    let lastUnsupported: SandboxLanguageUnsupportedError | undefined;

    for (let index = 0; index < candidates.length; index += 1) {
      const entry = candidates[index];
      const isLastResort = index === candidates.length - 1;

      // Circuit open → skip without paying the timeout, EXCEPT the last
      // backend, which is always attempted so a fully-open board still runs.
      const state = this.breaker.get(entry.backend);
      if (!isLastResort && state && Date.now() < state.openUntil) {
        errors.push({ backend: entry.backend, reason: 'circuit_open (skipped)' });
        continue;
      }

      fallbackChain.push(entry.backend);
      try {
        const result = await call(entry.sandbox, entry.backend);
        this.breaker.delete(entry.backend); // success closes the circuit
        result.metadata = {
          ...(result.metadata ?? {}),
          backend: entry.backend,
          fallbackChain,
        };
        return result;
      } catch (error) {
        if (error instanceof SandboxLanguageUnsupportedError) {
          // The request, not the backend: no breaker penalty.
          unsupported += 1;
          lastUnsupported = error;
          errors.push({ backend: entry.backend, reason: 'language_unsupported' });
          continue;
        }
        const failures = (state?.consecutiveFailures ?? 0) + 1;
        this.breaker.set(entry.backend, {
          consecutiveFailures: failures,
          openUntil: failures >= BREAKER_THRESHOLD ? Date.now() + BREAKER_COOLDOWN_MS : 0,
        });
        errors.push({
          backend: entry.backend,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Every backend that was tried could not run this language: say so, do not
    // report an outage that is not one.
    if (lastUnsupported && unsupported === errors.length) {
      throw lastUnsupported;
    }

    // The per-backend reasons are raw vendor/SDK errors (including the failed
    // SDK import cause). Server log and `error.detail` only, never the message.
    const detail = `All sandbox backends failed for ${lang}. Attempts: ${errors
      .map((item) => `${item.backend}:${item.reason}`)
      .join(' | ')}`;
    log.error(
      {
        event: 'sandbox_backend_unavailable',
        reason: 'all_backends_failed',
        lang,
        attempts: errors,
      },
      'All sandbox backends failed'
    );
    throw new SandboxBackendUnavailableError(
      `All sandbox backends failed for ${lang}. ${PUBLIC_UNAVAILABLE_NOTICE}`,
      detail
    );
  }
}

export function createCodeSandbox(): CodeSandbox {
  const order = parseBackendOrder(process.env.SANDBOX_BACKENDS_ORDER);
  return new MultiBackendSandbox(order);
}
