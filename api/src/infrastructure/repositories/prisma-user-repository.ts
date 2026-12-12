// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Prisma User Repository
 * Infrastructure Layer: Concrete implementation of IUserRepository
 *
 * Clean Architecture Pattern:
 * - Implements domain interface
 * - Uses Prisma ORM
 * - Converts between domain entities and DB models
 * - No domain logic here (only persistence)
 */

import { IUserRepository } from '@/domain/repositories/iuser-repository';
import { UserEntity, UserRole, UserStatus } from '@/domain/entities/user.entity';
import { UserAggregate } from '@/domain/aggregates/user.aggregate';
import { ApiKeyEntity, ApiKeyStatus } from '@/domain/entities/api-key.entity';
import { ApiKeyValue } from '@/domain/value-objects/api-key-value';
import { API_KEY_PREFIX } from '@/utils/api-key-format';
import { UserId } from '@/domain/value-objects/user-id';
import { Email } from '@/domain/value-objects/email';
import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import bcrypt from 'bcrypt';
import { createHash } from 'node:crypto';
import { injectable } from 'tsyringe';
import {
  mapUserToPrismaCreate,
  mapUserToPrismaUpdate,
  mapApiKeyToPrismaCreate,
  mapApiKeyLifecycleUpdate,
} from '@/infrastructure/mappers/user-persistence-mapper';
import { ConcurrentAggregateModificationError } from '@/domain/errors/concurrent-aggregate-modification-error';

const VALID_USER_ROLES = new Set(Object.values(UserRole));
const VALID_USER_STATUSES = new Set(Object.values(UserStatus));
const VALID_API_KEY_STATUSES = new Set(Object.values(ApiKeyStatus));

function normalizeUserRole(role: string): UserRole {
  return VALID_USER_ROLES.has(role as UserRole) ? (role as UserRole) : UserRole.USER;
}

function normalizeUserStatus(status: string): UserStatus {
  return VALID_USER_STATUSES.has(status as UserStatus) ? (status as UserStatus) : UserStatus.ACTIVE;
}

function normalizeApiKeyStatus(status: string): ApiKeyStatus {
  return VALID_API_KEY_STATUSES.has(status as ApiKeyStatus)
    ? (status as ApiKeyStatus)
    : ApiKeyStatus.ACTIVE;
}

/**
 * Type guard to validate permissions is Record<string, boolean> | null
 */
function isValidPermissions(value: unknown): value is Record<string, boolean> | null {
  if (value === null) {
    return true;
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return Object.values(obj).every((v) => typeof v === 'boolean');
}

@injectable()
export class PrismaUserRepository implements IUserRepository {
  private log = logger.child({ component: 'prisma-user-repository' });

  /**
   * Find user by ID
   */
  async findById(userId: UserId): Promise<UserEntity | null> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId.getValue() },
      });

      if (!user) {
        return null;
      }

      // Convert DB model to domain entity
      return UserEntity.reconstitute({
        id: user.id,
        email: user.email,
        name: user.name || user.email.split('@')[0],
        role: normalizeUserRole(user.role),
        status: normalizeUserStatus(user.status),
        organizationId: user.organizationId,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        passwordHash: user.passwordHash,
        statusReason: user.statusReason ?? undefined,
      });
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error(
        { error: errorMessage, userId: userId.getValue() },
        'Failed to find user by ID'
      );
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Find user by email
   */
  async findByEmail(email: Email): Promise<UserEntity | null> {
    try {
      const user = await prisma.user.findUnique({
        where: { email: email.getValue() },
      });

      if (!user) {
        return null;
      }

      return UserEntity.reconstitute({
        id: user.id,
        email: user.email,
        name: user.name || user.email.split('@')[0],
        role: normalizeUserRole(user.role),
        status: normalizeUserStatus(user.status),
        organizationId: user.organizationId,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        passwordHash: user.passwordHash,
        statusReason: user.statusReason ?? undefined,
      });
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error(
        { error: errorMessage, email: email.getValue() },
        'Failed to find user by email'
      );
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Find users by organization
   */
  async findByOrganization(organizationId: string): Promise<UserEntity[]> {
    try {
      // Defensive cap — the /v1/organizations/:id/members route has no
      // pagination in its query contract yet (that's a bigger change spanning
      // the query/handler/response schema), but an unbounded findMany here
      // means an enterprise org with thousands of members returns the whole
      // table in one response. This bounds the worst case without changing
      // the API's shape; real pagination is a separate, larger change.
      const users = await prisma.user.findMany({
        where: { organizationId },
        take: 1000,
      });

      return users.map((user) =>
        UserEntity.reconstitute({
          id: user.id,
          email: user.email,
          name: user.name || user.email.split('@')[0],
          role: normalizeUserRole(user.role),
          status: normalizeUserStatus(user.status),
          organizationId: user.organizationId,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
          passwordHash: user.passwordHash,
          statusReason: user.statusReason ?? undefined,
        })
      );
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error(
        { error: errorMessage, organizationId },
        'Failed to find users by organization'
      );
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Save user (create or update)
   * Type-safe with explicit mappers - NO as any casts
   */
  async save(user: UserEntity): Promise<void> {
    try {
      const data = user.toPersistence();

      await prisma.user.upsert({
        where: { id: data.id },
        create: mapUserToPrismaCreate(data),
        update: mapUserToPrismaUpdate(data),
      });

      this.log.info({ userId: data.id }, 'User saved successfully');
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error({ error: errorMessage }, 'Failed to save user');
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Save user aggregate (user + API keys).
   *
   * Persists only what changed in this unit of work (`UserAggregate.getChanges()`), never a
   * snapshot of the whole aggregate. Rewriting every key from the state read at load time used to
   * undo concurrent writes: a key revoked between the load and the save came back `active`, and a
   * concurrent suspension of the user was reverted. Now:
   *  - a new aggregate is inserted (user + its keys);
   *  - a key created in this unit of work is inserted (and only those keys are hashed);
   *  - a key changed in this unit of work is updated with only its lifecycle fields, and only if
   *    its status is still the one that was loaded; otherwise the whole save fails with
   *    `ConcurrentAggregateModificationError` and nothing is written;
   *  - the user row is written only when the aggregate changed it, and then only its status.
   *
   * C1 fix: accepts optional external transactionClient so that the caller can
   * include outbox writes in the same atomic commit.
   */
  async saveAggregate(aggregate: UserAggregate, transactionClient?: unknown): Promise<void> {
    try {
      const { user, apiKeys } = aggregate.toPersistence();
      const changes = aggregate.getChanges();
      const keysById = new Map(apiKeys.map((key) => [key.id, key]));
      const createdKeys = changes.isNew
        ? apiKeys
        : changes.createdApiKeyIds
            .map((id) => keysById.get(id))
            .filter((key): key is (typeof apiKeys)[number] => key !== undefined);

      // Hash outside the transaction: bcrypt is slow and must not widen the write window.
      const createdKeyRows = await Promise.all(
        createdKeys.map(async (apiKey) => ({
          apiKey,
          keyHash: await bcrypt.hash(apiKey.keyValue, 10),
          quickHash: await this.createQuickHash(apiKey.keyValue),
        }))
      );

      type SaveTx = {
        user: {
          upsert: (args: Parameters<typeof prisma.user.upsert>[0]) => Promise<unknown>;
          updateMany: (
            args: Parameters<typeof prisma.user.updateMany>[0]
          ) => Promise<{ count: number }>;
        };
        apiKey: {
          create: (args: Parameters<typeof prisma.apiKey.create>[0]) => Promise<unknown>;
          updateMany: (
            args: Parameters<typeof prisma.apiKey.updateMany>[0]
          ) => Promise<{ count: number }>;
        };
      };
      const doSave = async (tx: SaveTx) => {
        if (changes.isNew) {
          await tx.user.upsert({
            where: { id: user.id },
            create: mapUserToPrismaCreate(user),
            update: mapUserToPrismaUpdate(user),
          });
        } else if (changes.userChanged) {
          await tx.user.updateMany({
            where: { id: user.id },
            data: { status: user.status, statusReason: user.statusReason ?? null },
          });
        }

        for (const { apiKey, keyHash, quickHash } of createdKeyRows) {
          await tx.apiKey.create({ data: mapApiKeyToPrismaCreate(apiKey, keyHash, quickHash) });
        }

        if (!changes.isNew) {
          for (const { id, expectedStatus } of changes.updatedApiKeys) {
            const apiKey = keysById.get(id);
            if (!apiKey) continue;
            const result = await tx.apiKey.updateMany({
              where: { id, userId: user.id, status: expectedStatus },
              data: mapApiKeyLifecycleUpdate(apiKey),
            });
            if (result.count !== 1) {
              throw new ConcurrentAggregateModificationError('ApiKey', id);
            }
          }
        }
      };

      // C1: If an external transaction was provided, use it (no nested $transaction).
      // This allows the caller to atomically persist business data AND outbox events.
      if (transactionClient) {
        await doSave(transactionClient as unknown as SaveTx);
      } else {
        await prisma.$transaction(async (tx) => doSave(tx as unknown as SaveTx));
      }
      aggregate.markPersisted();

      this.log.info(
        {
          userId: user.id,
          createdApiKeys: createdKeyRows.length,
          updatedApiKeys: changes.updatedApiKeys.length,
        },
        'User aggregate changes saved'
      );
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error({ error: errorMessage }, 'Failed to save user aggregate');
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Delete user
   */
  async delete(userId: UserId): Promise<void> {
    try {
      await prisma.user.delete({
        where: { id: userId.getValue() },
      });

      this.log.info({ userId: userId.getValue() }, 'User deleted successfully');
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error({ error: errorMessage }, 'Failed to delete user');
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Check if email exists
   */
  async emailExists(email: Email): Promise<boolean> {
    try {
      const count = await prisma.user.count({
        where: { email: email.getValue() },
      });

      return count > 0;
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error({ error: errorMessage }, 'Failed to check email existence');
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Find user aggregate (user + API keys)
   */
  async findAggregateById(userId: UserId): Promise<UserAggregate | null> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId.getValue() },
        include: {
          apiKeys: true,
        },
      });

      if (!user) {
        return null;
      }

      // Reconstitute user entity
      const userEntity = UserEntity.reconstitute({
        id: user.id,
        email: user.email,
        name: user.name || user.email.split('@')[0],
        role: normalizeUserRole(user.role),
        status: normalizeUserStatus(user.status),
        organizationId: user.organizationId,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        passwordHash: user.passwordHash,
        statusReason: user.statusReason ?? undefined,
      });

      // Reconstitute API key entities
      const apiKeyEntities = user.apiKeys.map((key) => {
        let keyValue = key.keyHash;
        try {
          keyValue = ApiKeyValue.create(key.keyHash).getValue();
        } catch {
          // If stored hash is masked, fallback to prefix with placeholder
          keyValue = `${API_KEY_PREFIX}${key.id}`;
        }

        return ApiKeyEntity.reconstitute({
          id: key.id,
          name: key.name,
          keyValue,
          userId: key.userId,
          organizationId: key.organizationId,
          status: normalizeApiKeyStatus(key.status),
          statusReason: key.statusReason ?? undefined,
          lastUsedAt: key.lastUsedAt,
          requestCount: key.requestCount,
          lastRequestIp: key.lastRequestIp,
          expiresAt: key.expiresAt,
          createdAt: key.createdAt,
          rotatedAt: key.rotatedAt,
          revokedAt: key.revokedAt,
          rotationCount: key.rotationCount,
          previousKeyId: key.previousKeyId,
          nextKeyId: key.nextKeyId,
          autoRotate: key.autoRotate,
          rotationIntervalDays: key.rotationIntervalDays,
          gracePeriodDays: key.gracePeriodDays,
          ipWhitelist: key.ipWhitelist,
          permissions: isValidPermissions(key.permissions) ? key.permissions : null,
        });
      });

      // Reconstitute aggregate
      return UserAggregate.reconstitute(userEntity, apiKeyEntities);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.log.error(
        { error: errorMessage, userId: userId.getValue() },
        'Failed to find user aggregate'
      );
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * Create SHA-256 hash for quick lookup of API keys
   */
  private async createQuickHash(keyValue: string): Promise<string> {
    return createHash('sha256').update(keyValue).digest('hex');
  }
}
