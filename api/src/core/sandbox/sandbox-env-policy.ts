// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deny-by-default env policy for UNTRUSTED code execution.
 *
 * Before this policy, every untrusted-code spawn path (LocalProcessSandbox,
 * container-sandbox's host docker CLI wrapper, advanced-tool-execution-service)
 * inherited `process.env` wholesale — provider keys, DATABASE_URL, JWT secrets
 * all reached the child. Pattern after OpenSandbox's bwrap env blacklist
 * (bwrap.go:499: `*_API_KEY, *_TOKEN, *_SECRET, *_PASSWORD, EXECD_ACCESS_TOKEN,
 * JUPYTER_TOKEN, ...`): drop anything secret-shaped BY NAME, plus values that
 * embed credentials (URLs like `scheme://user:pass@host`).
 *
 * This is a blacklist, NOT a true allowlist sandbox boundary — the same caveat
 * OpenSandbox itself documents (seccomp blocklist "does not stop 0-days"). It
 * raises the bar for accidental secret leakage; it does not contain a
 * determined adversary (that is the egress/container isolation's job).
 */

/**
 * Names that are secret-shaped regardless of the generic patterns: explicit
 * operational credentials seen in this service's env.
 */
const SECRET_ENV_EXACT = new Set([
  'DATABASE_URL',
  'DIRECT_URL',
  'REDIS_URL',
  'JWT_SECRET',
  'SESSION_SECRET',
  'CSRF_SECRET',
  'EXECD_ACCESS_TOKEN',
  'JUPYTER_TOKEN',
  'GITHUB_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AILIN_CI_API_KEY',
  'BILLING_API_SECRET_KEY',
  'STARMAP_TOKEN',
  'SMTP_PASSWORD',
  'ENCRYPTION_KEY',
]);

/**
 * Generic suffix/segment patterns: any var whose NAME carries a secret-shaped
 * segment, in any namespace (PROVIDER_X_API_KEY, MY_TEAM_TOKEN, ...).
 */
const SECRET_ENV_PATTERNS: RegExp[] = [
  /(^|_)(API_?KEY|ACCESS_?KEY|SECRET_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|PRIVATE_?KEY|SIGNING_?KEY|CLIENT_?SECRET|REFRESH_?SECRET|AUTH_?KEY|SERVICE_?KEY)(_|\b)/i,
  // Key material that is not named like an API credential (DO002-F06).
  /(^|_)(ENCRYPTION_?KEY|MASTER_?KEY|KEK|DEK|HMAC(_?KEY)?|SALT|PEPPER)(_|\b)/i,
];

/** Value shape: a URL embedding userinfo credentials (`scheme://user:pass@`,
 * user side optional — `scheme://:pass@host` also matches). */
const CREDENTIAL_URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i;

export function isSecretEnvName(name: string): boolean {
  if (SECRET_ENV_EXACT.has(name.toUpperCase())) return true;
  return SECRET_ENV_PATTERNS.some((p) => p.test(name));
}

/**
 * Return a copy of `env` (default `process.env`) with secret-shaped entries
 * removed. Never mutates the input; never throws on odd values.
 */
export function sanitizeEnvForUntrustedExecution(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isSecretEnvName(name)) continue;
    if (CREDENTIAL_URL_VALUE.test(value)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Variables a local interpreter or toolchain needs to start. Everything else
 * in the parent's environment is withheld.
 */
const UNTRUSTED_PROCESS_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'GOPATH',
  'GOROOT',
  'GOCACHE',
  'GOMODCACHE',
  'JAVA_HOME',
  'DOTNET_ROOT',
  'DOTNET_CLI_HOME',
  // Windows process bootstrap.
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
]);

/**
 * SECURITY (S0-08): ALLOWLIST env for an untrusted program run as a child of
 * the API process (the local code sandbox). Only the variables an interpreter
 * needs survive, plus `LC_*`; the secret-shaped filter above still applies on
 * top, so a credential placed in an allowlisted name is dropped too.
 */
export function buildEnvForUntrustedProcess(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const allowed: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (UNTRUSTED_PROCESS_ENV_ALLOWLIST.has(upper) || upper.startsWith('LC_')) {
      allowed[name] = value;
    }
  }
  return sanitizeEnvForUntrustedExecution(allowed);
}
