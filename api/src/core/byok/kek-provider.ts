// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Key-encryption keys for BYOK provider credentials (R4-08).
 *
 * Envelope encryption: every credential is sealed with its own random data key (DEK); the DEK is
 * wrapped by a key-encryption key (KEK) that never leaves the key service. The KEK contract binds
 * each wrap to its context (organization, provider, credential, version), so a wrapped DEK copied
 * to another tenant's row does not unwrap.
 *
 * Providers (`BYOK_KEK_PROVIDER`):
 *   - off (default): BYOK is disabled; stored credentials are never read.
 *   - local-test: AES-256-GCM key wrap under `BYOK_LOCAL_TEST_KEK` held in process memory.
 *     NOT FOR PRODUCTION: the KEK sits next to the data it protects. It refuses to start when
 *     NODE_ENV=production.
 *   - kms: `KmsKekAdapter` over a `KmsClient` (AWS KMS / Google Cloud KMS shaped: encrypt and
 *     decrypt with an encryption context). No client ships with the API: the operator registers
 *     one with `registerKmsClient`; until then BYOK fails closed as unavailable.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const DEK_BYTES = 32;

/** What the KEK binds a wrap to. Every field must match again to unwrap. */
export interface KeyWrapContext {
  organizationId: string;
  provider: string;
  credentialId: string;
  version: number;
}

interface WrappedKey {
  wrapped: Buffer;
  keyId: string;
}

export interface KekProvider {
  /** Recorded on each row, so a credential is always unwrapped by the provider that wrapped it. */
  readonly kind: 'local-test' | 'kms';
  /** False for anything that must never protect production data. */
  readonly productionSafe: boolean;
  wrapKey(dek: Buffer, context: KeyWrapContext): Promise<WrappedKey>;
  unwrapKey(wrapped: Buffer, keyId: string, context: KeyWrapContext): Promise<Buffer>;
}

export class KekUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KekUnavailableError';
  }
}

/** The canonical byte string a wrap is bound to (also the GCM additional data of the credential). */
export function contextAad(context: KeyWrapContext): Buffer {
  return Buffer.from(
    `ci-byok/v1;org=${context.organizationId.toLowerCase()};provider=${context.provider};` +
      `credential=${context.credentialId.toLowerCase()};version=${context.version}`,
    'utf8'
  );
}

/** The same binding as a KMS encryption context (string to string). */
export function encryptionContext(context: KeyWrapContext): Record<string, string> {
  return {
    app: 'ci-byok',
    organization_id: context.organizationId.toLowerCase(),
    provider: context.provider,
    credential_id: context.credentialId.toLowerCase(),
    version: String(context.version),
  };
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** NOT FOR PRODUCTION. Test and local development only; see the module comment. */
export class LocalTestKekProvider implements KekProvider {
  readonly kind = 'local-test' as const;
  readonly productionSafe = false;

  constructor(
    private readonly kek: Buffer,
    private readonly keyId = 'local-test-kek-v1',
    env: NodeJS.ProcessEnv = process.env
  ) {
    if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
      throw new KekUnavailableError('the local test KEK provider refuses to run with NODE_ENV=production');
    }
    if (kek.length !== DEK_BYTES) throw new KekUnavailableError('the local test KEK must be 32 bytes');
  }

  async wrapKey(dek: Buffer, context: KeyWrapContext): Promise<WrappedKey> {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.kek, iv);
    cipher.setAAD(contextAad(context));
    const body = Buffer.concat([cipher.update(dek), cipher.final()]);
    return { wrapped: Buffer.concat([iv, cipher.getAuthTag(), body]), keyId: this.keyId };
  }

  async unwrapKey(wrapped: Buffer, keyId: string, context: KeyWrapContext): Promise<Buffer> {
    if (keyId !== this.keyId) throw new KekUnavailableError('unknown local test KEK id');
    const decipher = createDecipheriv('aes-256-gcm', this.kek, wrapped.subarray(0, IV_BYTES));
    decipher.setAAD(contextAad(context));
    decipher.setAuthTag(wrapped.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(wrapped.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  }
}

/** The two calls BYOK needs from a cloud key service. */
export interface KmsClient {
  encrypt(input: {
    keyId: string;
    plaintext: Uint8Array;
    encryptionContext: Record<string, string>;
  }): Promise<{ ciphertext: Uint8Array; keyId?: string }>;
  decrypt(input: {
    keyId: string;
    ciphertext: Uint8Array;
    encryptionContext: Record<string, string>;
  }): Promise<{ plaintext: Uint8Array }>;
}

const AWS_KEY = /^arn:aws(-[a-z]+)*:kms:[a-z0-9-]+:\d{12}:(key\/[0-9a-f-]{36}|alias\/[A-Za-z0-9/_-]+)$/;
const GCP_KEY = /^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]+\/cryptoKeys\/[A-Za-z0-9_-]+$/;

function isValidKmsKeyId(keyId: string): boolean {
  return AWS_KEY.test(keyId) || GCP_KEY.test(keyId);
}

/**
 * KEK in a cloud KMS. The adapter only enforces the contract (key id shape, context on both
 * calls, a 32-byte DEK in and out); the client does the call.
 */
export class KmsKekAdapter implements KekProvider {
  readonly kind = 'kms' as const;
  readonly productionSafe = true;

  constructor(
    private readonly client: KmsClient,
    private readonly keyId: string
  ) {
    if (!isValidKmsKeyId(keyId)) {
      throw new KekUnavailableError('BYOK_KMS_KEY_ID is not a KMS key ARN or Cloud KMS key name');
    }
  }

  async wrapKey(dek: Buffer, context: KeyWrapContext): Promise<WrappedKey> {
    if (dek.length !== DEK_BYTES) throw new KekUnavailableError('a data key must be 32 bytes');
    const out = await this.client.encrypt({
      keyId: this.keyId,
      plaintext: dek,
      encryptionContext: encryptionContext(context),
    });
    if (!out?.ciphertext || out.ciphertext.length === 0) {
      throw new KekUnavailableError('the KMS returned no ciphertext');
    }
    return { wrapped: Buffer.from(out.ciphertext), keyId: out.keyId ?? this.keyId };
  }

  async unwrapKey(wrapped: Buffer, keyId: string, context: KeyWrapContext): Promise<Buffer> {
    const out = await this.client.decrypt({
      keyId,
      ciphertext: wrapped,
      encryptionContext: encryptionContext(context),
    });
    const plaintext = Buffer.from(out?.plaintext ?? []);
    if (plaintext.length !== DEK_BYTES) throw new KekUnavailableError('the KMS returned a malformed data key');
    return plaintext;
  }
}

let registeredKmsClient: KmsClient | null = null;

/** Called once at boot by the deployment that ships a KMS SDK. */
export function registerKmsClient(client: KmsClient | null): void {
  registeredKmsClient = client;
}

type KekProviderSetting = 'off' | 'local-test' | 'kms';

export function readKekProviderSetting(env: NodeJS.ProcessEnv = process.env): KekProviderSetting {
  const raw = (env.BYOK_KEK_PROVIDER ?? '').trim().toLowerCase();
  return raw === 'local-test' || raw === 'kms' ? raw : 'off';
}

/**
 * The configured KEK provider, or null when BYOK is off. Throws KekUnavailableError when BYOK is
 * on but the provider cannot be built (missing KMS client or key id, bad local key, production).
 */
export function resolveKekProvider(env: NodeJS.ProcessEnv = process.env): KekProvider | null {
  const setting = readKekProviderSetting(env);
  if (setting === 'off') return null;
  if (setting === 'local-test') {
    const hex = (env.BYOK_LOCAL_TEST_KEK ?? '').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new KekUnavailableError('BYOK_LOCAL_TEST_KEK must be 64 hex characters');
    }
    return new LocalTestKekProvider(Buffer.from(hex, 'hex'), 'local-test-kek-v1', env);
  }
  if (!registeredKmsClient) throw new KekUnavailableError('BYOK_KEK_PROVIDER=kms but no KMS client is registered');
  return new KmsKekAdapter(registeredKmsClient, (env.BYOK_KMS_KEY_ID ?? '').trim());
}
