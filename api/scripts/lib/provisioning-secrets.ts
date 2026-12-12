// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Credential hygiene for operator provisioning scripts.
 *
 * - Secrets come only from the environment; a missing value aborts the run
 *   (there is no default password or signing secret anywhere).
 * - Generated credentials are never printed: they are written to a file the
 *   operator names (mode 0600, never overwritten) or sealed to the operator's
 *   public key, so terminals and CI logs never hold them in clear text.
 * - Production targets require an explicit, positive confirmation.
 */

import { constants, createPublicKey, publicEncrypt } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export class ProvisioningConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisioningConfigError';
  }
}

type Env = Record<string, string | undefined>;

export const MIN_PROVISIONED_PASSWORD_LENGTH = 16;

function firstNonEmpty(env: Env, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Read a secret from the first non-empty variable in `names`. Throws when none
 * is set or the value is shorter than `minLength`; the value is never echoed.
 */
export function requireSecretEnv(
  env: Env,
  names: readonly string[],
  purpose: string,
  minLength = MIN_PROVISIONED_PASSWORD_LENGTH
): string {
  const value = firstNonEmpty(env, names);
  if (value === undefined) {
    throw new ProvisioningConfigError(
      `${purpose}: set ${names.join(' or ')}. There is no default value.`
    );
  }
  if (value.length < minLength) {
    throw new ProvisioningConfigError(
      `${purpose}: the value in ${names.join(' / ')} must be at least ${minLength} characters.`
    );
  }
  return value;
}

/**
 * Write generated credentials to the file named by `envVar` (absolute path,
 * created with mode 0600, refusing to overwrite an existing file).
 * Returns the path so the caller can tell the operator where to find it.
 */
export function writeCredentialFile(
  env: Env,
  payload: unknown,
  envVar = 'CREDENTIALS_OUTPUT_FILE'
): string {
  const target = requireCredentialOutputPath(env, envVar);
  writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  return target;
}

/** Validate the credential output path up front, before anything is minted. */
export function requireCredentialOutputPath(env: Env, envVar = 'CREDENTIALS_OUTPUT_FILE'): string {
  const target = env[envVar]?.trim();
  if (!target) {
    throw new ProvisioningConfigError(
      `${envVar} is required: credentials are written only to that file (mode 0600), never to stdout. ` +
        'Use a path outside the repository and move the content to the secret manager right away.'
    );
  }
  if (!isAbsolute(target)) {
    throw new ProvisioningConfigError(`${envVar} must be an absolute path.`);
  }
  if (existsSync(target)) {
    throw new ProvisioningConfigError(
      `${envVar} points to an existing file; refusing to overwrite.`
    );
  }
  return target;
}

/**
 * Load the operator's RSA public key (PEM, base64-encoded in `envVar`).
 * Validate it before minting anything so a misconfiguration never leaves a
 * live credential that nobody can read.
 */
export function loadOperatorPublicKey(env: Env, envVar = 'PROVISION_RECIPIENT_PUBLIC_KEY_B64') {
  const encoded = env[envVar]?.trim();
  if (!encoded) {
    throw new ProvisioningConfigError(
      `${envVar} is required: generated keys are only emitted encrypted to the operator's public key.`
    );
  }
  const key = createPublicKey(Buffer.from(encoded, 'base64').toString('utf8'));
  if (key.asymmetricKeyType !== 'rsa') {
    throw new ProvisioningConfigError(`${envVar} must hold an RSA public key (PEM).`);
  }
  return key;
}

/** RSA-OAEP(SHA-256) seal; decrypt with `openssl pkeyutl -decrypt -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256`. */
export function sealForOperator(
  publicKey: ReturnType<typeof createPublicKey>,
  plaintext: string
): string {
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(plaintext, 'utf8')
  ).toString('base64');
}

function databaseHost(databaseUrl: string): string {
  try {
    return new URL(databaseUrl).hostname;
  } catch {
    throw new ProvisioningConfigError('DATABASE_URL is not a valid URL.');
  }
}

/**
 * Positive production guard. The operator must declare the target with
 * PROVISION_TARGET_ENV=production|development. A production target (declared,
 * or inferred from NODE_ENV / the database URL) additionally requires
 * PROVISION_CONFIRM_DATABASE_HOST to equal the host in DATABASE_URL.
 */
export function assertProvisioningTarget(
  env: Env,
  productionHints: readonly string[] = []
): { production: boolean; databaseHost: string } {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ProvisioningConfigError('DATABASE_URL is required.');
  }
  const host = databaseHost(databaseUrl);

  const declared = env.PROVISION_TARGET_ENV?.trim();
  if (declared !== 'production' && declared !== 'development') {
    throw new ProvisioningConfigError(
      'PROVISION_TARGET_ENV must be set to "production" or "development".'
    );
  }

  const looksLikeProduction =
    env.NODE_ENV === 'production' || productionHints.some((hint) => databaseUrl.includes(hint));
  const production = declared === 'production' || looksLikeProduction;

  if (production && env.PROVISION_CONFIRM_DATABASE_HOST?.trim() !== host) {
    throw new ProvisioningConfigError(
      'Production target: set PROVISION_CONFIRM_DATABASE_HOST to the database host in DATABASE_URL to confirm.'
    );
  }

  return { production, databaseHost: host };
}
