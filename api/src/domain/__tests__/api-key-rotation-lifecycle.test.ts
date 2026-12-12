// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-15 (OP049-F02, OP050-F02): rotating an API key through the domain path
 * (`POST /v1/api-keys/:keyId/rotate` -> RotateApiKeyHandler -> UserAggregate -> repository).
 *
 *  - the old key gets an expiry at the end of the grace period (it used to stay `rotating`
 *    with no expiry and authenticate forever), never later than an expiry it already had;
 *  - a rotation for security reasons revokes the old key at once;
 *  - the repository writes only what the rotation changed: the new key is inserted and the old
 *    one is updated only if it is still `active`. It used to upsert the user row and every key of
 *    the user from the snapshot read at load time, which brought back a key revoked in between.
 */
import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';

const { prismaMock, bcryptHashMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    user: { upsert: vi.fn(), updateMany: vi.fn() },
    apiKey: { upsert: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  },
  bcryptHashMock: vi.fn(async () => '$2b$10$hashhashhashhashhashhashhashhashhashhashhashhashhash'),
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));
vi.mock('bcrypt', () => ({ default: { hash: bcryptHashMock, compare: vi.fn() } }));

import { ApiKeyEntity, ApiKeyStatus } from '@/domain/entities/api-key.entity';
import { UserEntity } from '@/domain/entities/user.entity';
import { UserAggregate } from '@/domain/aggregates/user.aggregate';
import { ApiKeyValue } from '@/domain/value-objects/api-key-value';
import { PrismaUserRepository } from '@/infrastructure/repositories/prisma-user-repository';
import { ConcurrentAggregateModificationError } from '@/domain/errors/concurrent-aggregate-modification-error';

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_ID = randomUUID();
const ORG_ID = randomUUID();

function key(overrides: Partial<Parameters<typeof ApiKeyEntity.reconstitute>[0]> = {}) {
  return ApiKeyEntity.reconstitute({
    id: randomUUID(),
    name: 'ci key',
    keyValue: ApiKeyValue.generate().getValue(),
    userId: USER_ID,
    organizationId: ORG_ID,
    status: 'active',
    lastUsedAt: new Date(),
    createdAt: new Date(Date.now() - 30 * DAY_MS),
    gracePeriodDays: 7,
    ...overrides,
  });
}

function aggregate(keys: ApiKeyEntity[]) {
  const user = UserEntity.reconstitute({
    id: USER_ID,
    email: 'owner@example.com',
    name: 'Owner',
    role: 'owner',
    status: 'active',
    organizationId: ORG_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
    passwordHash: '$2b$10$abcdefghijklmnopqrstuuWJ2W8a3F7Gm8QF0cVb2m9xvH3V8V1Sy',
  });
  return UserAggregate.reconstitute(user, keys);
}

describe('ApiKeyEntity.startRotation', () => {
  it('sets the expiry of the old key to the end of the grace period', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    const old = key({ gracePeriodDays: 7 });

    old.startRotation(randomUUID(), { now });

    expect(old.status).toBe(ApiKeyStatus.ROTATING);
    expect(old.toPersistence().expiresAt?.getTime()).toBe(now.getTime() + 7 * DAY_MS);
  });

  it('never extends an expiry the key already had', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    const earlier = new Date(now.getTime() + DAY_MS);
    const old = key({ gracePeriodDays: 7, expiresAt: earlier });

    old.startRotation(randomUUID(), { now });

    expect(old.toPersistence().expiresAt?.getTime()).toBe(earlier.getTime());
  });

  it('revokes at once when asked to', () => {
    const now = new Date('2026-11-27T12:00:00Z');
    const old = key();

    old.startRotation(randomUUID(), { now, revokeImmediately: true });

    expect(old.status).toBe(ApiKeyStatus.REVOKED);
    expect(old.toPersistence().revokedAt?.getTime()).toBe(now.getTime());
    expect(old.toPersistence().expiresAt?.getTime()).toBe(now.getTime());
  });
});

describe('UserAggregate.rotateApiKey', () => {
  it('a security rotation revokes the old key at once', () => {
    const old = key();
    const agg = aggregate([old]);

    agg.rotateApiKey(old.id, 'security');

    expect(old.status).toBe(ApiKeyStatus.REVOKED);
  });

  it('reports exactly the keys it created and changed', () => {
    const old = key();
    const untouched = key();
    const agg = aggregate([old, untouched]);

    const created = agg.rotateApiKey(old.id, 'manual');

    expect(agg.getChanges()).toEqual({
      isNew: false,
      userChanged: false,
      createdApiKeyIds: [created.id],
      updatedApiKeys: [{ id: old.id, expectedStatus: 'active' }],
    });
  });
});

describe('PrismaUserRepository.saveAggregate after a rotation', () => {
  const repository = new PrismaUserRepository();

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn(prismaMock)
    );
    prismaMock.apiKey.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.apiKey.create.mockResolvedValue({});
  });

  it('inserts the new key, updates the old one conditionally, and touches nothing else', async () => {
    const old = key();
    const untouched = key();
    const agg = aggregate([old, untouched]);
    const created = agg.rotateApiKey(old.id, 'manual');

    await repository.saveAggregate(agg);

    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.apiKey.upsert).not.toHaveBeenCalled();
    expect(prismaMock.apiKey.create).toHaveBeenCalledTimes(1);
    expect(prismaMock.apiKey.create.mock.calls[0][0].data.id).toBe(created.id);
    expect(bcryptHashMock).toHaveBeenCalledTimes(1);

    expect(prismaMock.apiKey.updateMany).toHaveBeenCalledTimes(1);
    const update = prismaMock.apiKey.updateMany.mock.calls[0][0];
    expect(update.where).toEqual({ id: old.id, userId: USER_ID, status: 'active' });
    expect(update.data.status).toBe('rotating');
    expect(update.data.expiresAt).toBeInstanceOf(Date);
    expect(update.data).not.toHaveProperty('permissions');
    expect(update.data).not.toHaveProperty('ipWhitelist');
    expect(update.data).not.toHaveProperty('requestCount');
  });

  it('fails the whole save when the old key was revoked concurrently', async () => {
    const old = key();
    const agg = aggregate([old]);
    agg.rotateApiKey(old.id, 'manual');
    prismaMock.apiKey.updateMany.mockResolvedValue({ count: 0 });

    await expect(repository.saveAggregate(agg)).rejects.toBeInstanceOf(
      ConcurrentAggregateModificationError
    );
  });

  it('still inserts a brand-new aggregate in full', async () => {
    const agg = UserAggregate.create({
      email: 'new@example.com',
      name: 'New',
      organizationId: ORG_ID,
    });
    // A new user needs a password hash before it can be persisted; the repository maps it.
    vi.spyOn(agg.getUser(), 'toPersistence').mockReturnValue({
      ...agg.getUser().toPersistence(),
      passwordHash: '$2b$10$abcdefghijklmnopqrstuuWJ2W8a3F7Gm8QF0cVb2m9xvH3V8V1Sy',
    });

    await repository.saveAggregate(agg);

    expect(prismaMock.user.upsert).toHaveBeenCalledTimes(1);
  });
});
