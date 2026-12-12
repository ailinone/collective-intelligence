// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-15 (OP050-F01): removing a member used to load the whole organization aggregate and save it
 * back: `deleteMany(notIn: snapshot)` deleted users created in parallel, and an upsert per member
 * rewrote every other member's status and password hash from the stale snapshot (a suspended user
 * came back active, an old password became valid again, a member removed concurrently was
 * recreated). Removal is now a point delete under an organization lock, conditional on the member
 * not having changed since it was read.
 */
import 'reflect-metadata';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';

const { prismaMock, getUserRolesMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(),
    organization: { upsert: vi.fn() },
    user: {
      findFirst: vi.fn(),
      count: vi.fn(),
      deleteMany: vi.fn(),
      upsert: vi.fn(),
    },
  },
  getUserRolesMock: vi.fn(),
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));
vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return { ...actual, getUserRoles: getUserRolesMock };
});

import { RemoveOrganizationMemberHandler } from '@/application/handlers/remove-organization-member.handler';
import { RemoveOrganizationMemberCommand } from '@/application/commands/remove-organization-member.command';
import { PrismaOrganizationRepository } from '@/infrastructure/repositories/prisma-organization-repository';
import { OrganizationAggregate } from '@/domain/aggregates/organization.aggregate';
import { OrganizationEntity, OrganizationStatus } from '@/domain/entities/organization.entity';
import { UserEntity } from '@/domain/entities/user.entity';
import type { IUserRepository } from '@/domain/repositories/iuser-repository';

const ORG_ID = randomUUID();
const ACTOR_ID = randomUUID();
const TARGET_ID = randomUUID();
const TARGET_UPDATED_AT = new Date('2026-11-27T10:00:00Z');
const HASH = '$2b$10$abcdefghijklmnopqrstuuWJ2W8a3F7Gm8QF0cVb2m9xvH3V8V1Sy';

function member(id: string, role: string, updatedAt = new Date()) {
  return UserEntity.reconstitute({
    id,
    email: `${id.slice(0, 8)}@example.com`,
    name: 'M',
    role,
    status: 'active',
    organizationId: ORG_ID,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt,
    passwordHash: HASH,
  });
}

describe('PrismaOrganizationRepository.removeMember', () => {
  const repository = new PrismaOrganizationRepository();

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn(prismaMock)
    );
    prismaMock.$queryRaw.mockResolvedValue([{ id: ORG_ID }]);
    prismaMock.user.findFirst.mockResolvedValue({
      id: TARGET_ID,
      role: 'member',
      updatedAt: TARGET_UPDATED_AT,
    });
    prismaMock.user.deleteMany.mockResolvedValue({ count: 1 });
    prismaMock.user.count.mockResolvedValue(2);
  });

  it('locks the organization and deletes only the target, conditionally', async () => {
    const outcome = await repository.removeMember({
      organizationId: ORG_ID,
      memberId: TARGET_ID,
      expectedUpdatedAt: TARGET_UPDATED_AT,
    });

    expect(outcome).toBe('removed');
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(String(prismaMock.$queryRaw.mock.calls[0][0].join('?'))).toContain('FOR UPDATE');
    expect(prismaMock.user.deleteMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.user.deleteMany).toHaveBeenCalledWith({
      where: { id: TARGET_ID, organizationId: ORG_ID, updatedAt: TARGET_UPDATED_AT },
    });
    expect(prismaMock.user.upsert).not.toHaveBeenCalled();
  });

  it('reports a conflict when the member changed after it was read', async () => {
    const outcome = await repository.removeMember({
      organizationId: ORG_ID,
      memberId: TARGET_ID,
      expectedUpdatedAt: new Date('2026-11-27T09:00:00Z'),
    });

    expect(outcome).toBe('conflict');
    expect(prismaMock.user.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses to remove the last owner, counted under the lock', async () => {
    prismaMock.user.findFirst.mockResolvedValue({
      id: TARGET_ID,
      role: 'owner',
      updatedAt: TARGET_UPDATED_AT,
    });
    prismaMock.user.count.mockResolvedValue(1);

    await expect(
      repository.removeMember({ organizationId: ORG_ID, memberId: TARGET_ID })
    ).resolves.toBe('last_owner');
    expect(prismaMock.user.deleteMany).not.toHaveBeenCalled();
  });

  it('reports not_found for a member of another organization', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);

    await expect(
      repository.removeMember({ organizationId: ORG_ID, memberId: TARGET_ID })
    ).resolves.toBe('not_found');
  });
});

describe('PrismaOrganizationRepository.saveAggregate', () => {
  const repository = new PrismaOrganizationRepository();

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn(prismaMock)
    );
  });

  it('never deletes members missing from the snapshot nor rewrites existing ones', async () => {
    const org = OrganizationEntity.reconstitute({
      id: ORG_ID,
      name: 'Org',
      tier: 'pro',
      status: OrganizationStatus.ACTIVE,
      createdAt: new Date(),
      updatedAt: new Date(),
      memberCount: 1,
    });
    const aggregate = OrganizationAggregate.reconstitute(org, [member(ACTOR_ID, 'owner')]);

    await repository.saveAggregate(aggregate);

    expect(prismaMock.user.deleteMany).not.toHaveBeenCalled();
    for (const [args] of prismaMock.user.upsert.mock.calls) {
      expect(args.update).toEqual({});
    }
  });
});

describe('RemoveOrganizationMemberHandler', () => {
  const removeMember = vi.fn();
  const saveAggregate = vi.fn();
  const findAggregateById = vi.fn();
  const target = member(TARGET_ID, 'member', TARGET_UPDATED_AT);
  const userRepository = { findById: vi.fn(async () => target) } as unknown as IUserRepository;
  const handler = new RemoveOrganizationMemberHandler(userRepository, {
    removeMember,
    saveAggregate,
    findAggregateById,
  } as never);

  const command = () =>
    new RemoveOrganizationMemberCommand(ORG_ID, TARGET_ID, ACTOR_ID, ORG_ID);

  beforeEach(() => {
    vi.clearAllMocks();
    getUserRolesMock.mockImplementation(async (userId: string) =>
      userId === ACTOR_ID ? ['admin'] : ['member']
    );
    removeMember.mockResolvedValue('removed');
  });

  it('removes through the point operation, never by saving the aggregate', async () => {
    const result = await handler.execute(command());

    expect(result.success).toBe(true);
    expect(removeMember).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      memberId: TARGET_ID,
      expectedUpdatedAt: TARGET_UPDATED_AT,
    });
    expect(saveAggregate).not.toHaveBeenCalled();
    expect(findAggregateById).not.toHaveBeenCalled();
  });

  it('maps a concurrent change to a conflict', async () => {
    removeMember.mockResolvedValue('conflict');

    await expect(handler.execute(command())).resolves.toMatchObject({
      success: false,
      errorCode: 'conflict',
    });
  });

  it('keeps the last-owner rule', async () => {
    removeMember.mockResolvedValue('last_owner');

    await expect(handler.execute(command())).resolves.toMatchObject({
      success: false,
      errorCode: 'invalid_payload',
      error: 'Cannot remove last owner from organization',
    });
  });

  it('still refuses removing a member who outranks the caller', async () => {
    getUserRolesMock.mockImplementation(async (userId: string) =>
      userId === ACTOR_ID ? ['admin'] : ['owner']
    );

    await expect(handler.execute(command())).resolves.toMatchObject({ errorCode: 'forbidden' });
    expect(removeMember).not.toHaveBeenCalled();
  });
});
