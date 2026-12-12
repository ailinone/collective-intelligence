// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Envelope encryption of one BYOK provider credential (R4-08).
 *
 * seal: a fresh 32-byte data key encrypts the credential with AES-256-GCM, using the canonical
 * context (organization, provider, credential id, version) as additional authenticated data; the
 * data key is then wrapped by the KEK under the same context and dropped from memory.
 *
 * open: the caller supplies the context it expects (its OWN organization). A row that belongs to
 * another tenant, provider or version fails authentication twice, at the KEK and at GCM, so a
 * stolen or swapped blob yields an error, never a credential.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DEK_BYTES, contextAad, type KekProvider, type KeyWrapContext } from './kek-provider';

const IV_BYTES = 12;

export interface SealedCredential {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  wrappedDek: Buffer;
  kekProvider: KekProvider['kind'];
  kekKeyId: string;
}

export class CredentialOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialOpenError';
  }
}

/** A short, non-reversible tag that lets an administrator tell two credentials apart. */
export function credentialFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
}

export async function sealCredential(
  secret: string,
  context: KeyWrapContext,
  kek: KekProvider
): Promise<SealedCredential> {
  const dek = randomBytes(DEK_BYTES);
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(contextAad(context));
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const { wrapped, keyId } = await kek.wrapKey(dek, context);
    return { ciphertext, iv, authTag: cipher.getAuthTag(), wrappedDek: wrapped, kekProvider: kek.kind, kekKeyId: keyId };
  } finally {
    dek.fill(0);
  }
}

export async function openCredential(
  sealed: SealedCredential,
  expected: KeyWrapContext,
  kek: KekProvider
): Promise<string> {
  if (sealed.kekProvider !== kek.kind) {
    throw new CredentialOpenError('the credential was sealed by a different KEK provider');
  }
  let dek: Buffer;
  try {
    dek = await kek.unwrapKey(sealed.wrappedDek, sealed.kekKeyId, expected);
  } catch {
    throw new CredentialOpenError('the data key did not unwrap for this context');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, sealed.iv);
    decipher.setAAD(contextAad(expected));
    decipher.setAuthTag(sealed.authTag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new CredentialOpenError('the credential did not authenticate for this context');
  } finally {
    dek.fill(0);
  }
}
