// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deny-by-default env policy for untrusted code execution.
 *
 * Fixture design (kimi transfer: each case kills a SPECIFIC plausible wrong
 * implementation — documented per test):
 *   - "generic-suffix impl" — matches only exact names → killed by namespaced
 *     variants (MYTEAM_STAGING_API_KEY);
 *   - "prefix-only impl" — matches only ^SECRET → killed by suffix positions
 *     (GITHUB_TOKEN, DB_PASSWORD);
 *   - "value-blind impl" — filters only by name → killed by a benign-looking
 *     name whose VALUE is a credentialed URL;
 *   - "overzealous impl" — drops everything "to be safe" → killed by the
 *     essential-env assertions (PATH, HOME survive; children must run).
 */
import { describe, it, expect } from 'vitest';
import {
  buildEnvForUntrustedProcess,
  isSecretEnvName,
  sanitizeEnvForUntrustedExecution,
} from '../sandbox-env-policy';

describe('isSecretEnvName — pattern contract', () => {
  it('matches the explicit operational credentials', () => {
    for (const name of [
      'DATABASE_URL',
      'JWT_SECRET',
      'OPENAI_API_KEY',
      'AILIN_CI_API_KEY',
      'EXECD_ACCESS_TOKEN',
      'JUPYTER_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'STARMAP_TOKEN',
    ]) {
      expect(isSecretEnvName(name), name).toBe(true);
      // case-insensitive
      expect(isSecretEnvName(name.toLowerCase()), name).toBe(true);
    }
  });

  it('matches secret-shaped segments in ANY namespace (kills prefix-only impls)', () => {
    expect(isSecretEnvName('MYTEAM_STAGING_API_KEY')).toBe(true);
    expect(isSecretEnvName('INTERNAL_VAULT_CLIENT_SECRET')).toBe(true);
    expect(isSecretEnvName('DB_PASSWORD')).toBe(true);
    expect(isSecretEnvName('SLACK_BOT_TOKEN')).toBe(true);
    expect(isSecretEnvName('OAUTH2_REFRESH_SECRET')).toBe(true);
  });

  it('does NOT match operational non-secrets (kills overzealous impls)', () => {
    for (const name of [
      'PATH',
      'HOME',
      'LANG',
      'TMPDIR',
      'NODE_ENV',
      'PORT',
      'SYSTEMROOT',
      'NPX_QUIET_LOG_LEVEL',
      // TOKENIZERS_PARALLELISM asserted separately below (kills naive-substring impls)
    ]) {
      expect(isSecretEnvName(name), name).toBe(false);
    }
  });

  it('requires secret segments to be complete tokens — no substring false-positives', () => {
    // A naive `name.includes('TOKEN')` impl would drop TOKENIZERS_PARALLELISM
    // (HuggingFace perf knob) — a false positive that breaks untrusted children
    // for zero security gain. The segment rule demands the keyword close on an
    // underscore or word boundary, so TOKENIZERS does NOT match while
    // SLACK_BOT_TOKEN and EXECD_ACCESS_TOKEN do.
    expect(isSecretEnvName('TOKENIZERS_PARALLELISM')).toBe(false);
    expect(isSecretEnvName('SLACK_BOT_TOKEN')).toBe(true);
  });
});

describe('sanitizeEnvForUntrustedExecution — value and copy semantics', () => {
  it('drops secret-shaped entries (kills value-blind impls on the name side)', () => {
    const out = sanitizeEnvForUntrustedExecution({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-fake-value-never-a-real-key',
      DATABASE_URL: 'postgres://user:fakepw@db.internal:5432/app',
      NODE_ENV: 'test',
    });
    expect(Object.keys(out).sort()).toEqual(['NODE_ENV', 'PATH']);
  });

  it('drops benign-named entries whose VALUE embeds URL credentials', () => {
    const out = sanitizeEnvForUntrustedExecution({
      APP_BACKEND: 'postgres://admin:hunter2@db.internal:5432/prod',
      APP_FRONTEND: 'https://app.internal',
    });
    expect(out.APP_BACKEND).toBeUndefined();
    expect(out.APP_FRONTEND).toBe('https://app.internal');
  });

  it('keeps URLs without userinfo (ports/hosts are not credentials)', () => {
    const out = sanitizeEnvForUntrustedExecution({
      REDIS_STANDALONE: 'redis://cache.internal:6379',
    });
    // REDIS_STANDALONE is not in the exact set and has no secret segment —
    // survives the name check; its value has no userinfo.
    expect(out.REDIS_STANDALONE).toBe('redis://cache.internal:6379');
  });

  it('never mutates the input object', () => {
    const input: NodeJS.ProcessEnv = { PATH: '/bin', JWT_SECRET: 'x-fake' };
    const snapshot = { ...input };
    sanitizeEnvForUntrustedExecution(input);
    expect(input).toEqual(snapshot);
  });

  it('skips undefined values without throwing', () => {
    const out = sanitizeEnvForUntrustedExecution({ A_OK: '1', UNSET: undefined });
    expect(out).toEqual({ A_OK: '1' });
  });
});

describe('key material not named like an API credential (DO002-F06)', () => {
  it('drops ENCRYPTION_KEY and master-key/KEK/HMAC/salt-shaped names', () => {
    for (const name of [
      'ENCRYPTION_KEY',
      'FIELD_ENCRYPTION_KEY',
      'VAULT_MASTER_KEY',
      'TENANT_KEK',
      'WEBHOOK_HMAC_KEY',
      'PASSWORD_SALT',
      'AUTH_PEPPER',
    ]) {
      expect(isSecretEnvName(name), name).toBe(true);
    }
    expect(isSecretEnvName('SALTSTACK_MINION_ID')).toBe(false);
  });
});

describe('buildEnvForUntrustedProcess — allowlist (S0-08)', () => {
  it('keeps only what an interpreter needs, dropping every other parent variable', () => {
    const out = buildEnvForUntrustedProcess({
      PATH: '/usr/bin',
      HOME: '/home/app',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TMPDIR: '/tmp',
      NODE_ENV: 'development',
      ENCRYPTION_KEY: 'fake-key-material',
      SOME_INTERNAL_ENDPOINT: 'https://internal.example',
      PROVIDER_REGION: 'us-east-1',
    });
    expect(Object.keys(out).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'TMPDIR']);
  });

  it('still drops an allowlisted name whose value embeds credentials', () => {
    const out = buildEnvForUntrustedProcess({
      PATH: '/usr/bin',
      HOME: 'https://user:fakepw@host.example',
    });
    expect(out).toEqual({ PATH: '/usr/bin' });
  });
});
