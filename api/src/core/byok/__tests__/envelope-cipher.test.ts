// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-08: envelope encryption of BYOK credentials and the KEK contract.
 *
 * Credentials and keys are synthetic and built at run time; nothing here looks like a real key.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CredentialOpenError,
  credentialFingerprint,
  openCredential,
  sealCredential,
} from '../envelope-cipher';
import {
  KekUnavailableError,
  KmsKekAdapter,
  LocalTestKekProvider,
  encryptionContext,
  registerKmsClient,
  resolveKekProvider,
  type KmsClient,
} from '../kek-provider';

const syntheticCredential = (): string => ['byok', 'synthetic', randomUUID()].join('-');
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ctx = (organizationId: string, version = 1, credentialId = randomUUID()) => ({
  organizationId,
  provider: 'openai',
  credentialId,
  version,
});
const localKek = () => new LocalTestKekProvider(randomBytes(32), 'local-test-kek-v1', {} as NodeJS.ProcessEnv);

/** A KMS stand-in that, like the real services, binds the ciphertext to the encryption context. */
function fakeKms(): KmsClient & { calls: number } {
  const master = randomBytes(32);
  const local = new LocalTestKekProvider(master, 'fake-kms', {} as NodeJS.ProcessEnv);
  const asContext = (c: Record<string, string>) => ({
    organizationId: c.organization_id,
    provider: c.provider,
    credentialId: c.credential_id,
    version: Number(c.version),
  });
  return {
    calls: 0,
    async encrypt({ plaintext, encryptionContext: c }) {
      this.calls += 1;
      const out = await local.wrapKey(Buffer.from(plaintext), asContext(c));
      return { ciphertext: out.wrapped };
    },
    async decrypt({ ciphertext, encryptionContext: c }) {
      this.calls += 1;
      return { plaintext: await local.unwrapKey(Buffer.from(ciphertext), 'fake-kms', asContext(c)) };
    },
  };
}

afterEach(() => registerKmsClient(null));

describe('envelope encryption (R4-08)', () => {
  it('round-trips a credential for the organization that sealed it', async () => {
    const kek = localKek();
    const secret = syntheticCredential();
    const c = ctx(ORG_A);
    const sealed = await sealCredential(secret, c, kek);
    expect(sealed.ciphertext.toString('utf8')).not.toContain(secret);
    expect(sealed.wrappedDek.length).toBeGreaterThan(32);
    expect(await openCredential(sealed, c, kek)).toBe(secret);
  });

  it("another tenant's blob fails authentication (AAD), even with the same KEK", async () => {
    const kek = localKek();
    const c = ctx(ORG_A);
    const sealed = await sealCredential(syntheticCredential(), c, kek);
    await expect(openCredential(sealed, { ...c, organizationId: ORG_B }, kek)).rejects.toBeInstanceOf(CredentialOpenError);
    await expect(openCredential(sealed, { ...c, version: 2 }, kek)).rejects.toBeInstanceOf(CredentialOpenError);
    await expect(openCredential(sealed, { ...c, provider: 'anthropic' }, kek)).rejects.toBeInstanceOf(CredentialOpenError);
  });

  it('a wrapped data key swapped in from another row does not open the credential', async () => {
    const kek = localKek();
    const a = ctx(ORG_A);
    const b = ctx(ORG_B);
    const sealedA = await sealCredential(syntheticCredential(), a, kek);
    const sealedB = await sealCredential(syntheticCredential(), b, kek);
    await expect(openCredential({ ...sealedB, wrappedDek: sealedA.wrappedDek }, b, kek)).rejects.toBeInstanceOf(CredentialOpenError);
    await expect(openCredential({ ...sealedA, ciphertext: sealedB.ciphertext }, a, kek)).rejects.toBeInstanceOf(CredentialOpenError);
  });

  it('a different KEK cannot open it', async () => {
    const c = ctx(ORG_A);
    const sealed = await sealCredential(syntheticCredential(), c, localKek());
    await expect(openCredential(sealed, c, localKek())).rejects.toBeInstanceOf(CredentialOpenError);
  });

  it('the fingerprint is short, stable and not the credential', () => {
    const secret = syntheticCredential();
    expect(credentialFingerprint(secret)).toBe(credentialFingerprint(secret));
    expect(credentialFingerprint(secret)).toHaveLength(16);
    expect(secret).not.toContain(credentialFingerprint(secret));
  });
});

describe('KEK providers', () => {
  it('the local test provider refuses to run in production', () => {
    expect(() => new LocalTestKekProvider(randomBytes(32), 'k', { NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(KekUnavailableError);
  });

  it('the KMS adapter passes the binding as encryption context and round-trips through the client', async () => {
    const kms = fakeKms();
    const keyId = `arn:aws:kms:us-east-1:${'1'.repeat(12)}:key/${randomUUID()}`;
    const kek = new KmsKekAdapter(kms, keyId);
    const c = ctx(ORG_A);
    const secret = syntheticCredential();
    const sealed = await sealCredential(secret, c, kek);
    expect(sealed.kekProvider).toBe('kms');
    expect(sealed.kekKeyId).toBe(keyId);
    expect(await openCredential(sealed, c, kek)).toBe(secret);
    await expect(openCredential(sealed, { ...c, organizationId: ORG_B }, kek)).rejects.toBeInstanceOf(CredentialOpenError);
    expect(encryptionContext(c)).toMatchObject({ app: 'ci-byok', organization_id: ORG_A.toLowerCase(), version: '1' });
  });

  it('the KMS adapter rejects a malformed key id and a malformed data key', async () => {
    expect(() => new KmsKekAdapter(fakeKms(), 'my-key')).toThrow(KekUnavailableError);
    const broken: KmsClient = {
      encrypt: async () => ({ ciphertext: Buffer.from('x') }),
      decrypt: async () => ({ plaintext: Buffer.alloc(5) }),
    };
    const kek = new KmsKekAdapter(broken, 'projects/p1/locations/global/keyRings/r1/cryptoKeys/k1');
    await expect(kek.unwrapKey(Buffer.from('x'), 'k', ctx(ORG_A))).rejects.toBeInstanceOf(KekUnavailableError);
  });

  it('resolution: off by default, fails closed when on but not configured', () => {
    expect(resolveKekProvider({} as NodeJS.ProcessEnv)).toBeNull();
    expect(() => resolveKekProvider({ BYOK_KEK_PROVIDER: 'local-test' } as NodeJS.ProcessEnv)).toThrow(KekUnavailableError);
    expect(() => resolveKekProvider({ BYOK_KEK_PROVIDER: 'kms' } as NodeJS.ProcessEnv)).toThrow(/no KMS client/);
    registerKmsClient(fakeKms());
    expect(() => resolveKekProvider({ BYOK_KEK_PROVIDER: 'kms', BYOK_KMS_KEY_ID: 'bad' } as NodeJS.ProcessEnv)).toThrow(KekUnavailableError);
    const kek = resolveKekProvider({
      BYOK_KEK_PROVIDER: 'kms',
      BYOK_KMS_KEY_ID: 'projects/p1/locations/global/keyRings/r1/cryptoKeys/k1',
    } as NodeJS.ProcessEnv);
    expect(kek?.kind).toBe('kms');
    const local = resolveKekProvider({
      BYOK_KEK_PROVIDER: 'local-test',
      BYOK_LOCAL_TEST_KEK: randomBytes(32).toString('hex'),
    } as NodeJS.ProcessEnv);
    expect(local?.productionSafe).toBe(false);
  });
});
