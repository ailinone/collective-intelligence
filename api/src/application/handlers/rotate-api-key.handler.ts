// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * RotateApiKey Command Handler
 * CQRS Pattern: Command Handler
 *
 * C1 fix (ADR-001): Events written to outbox within same $transaction as business data.
 * No direct eventBus.publish() — outbox poller handles delivery.
 */

import { injectable, inject } from 'tsyringe';
import { RotateApiKeyCommand } from '../commands/rotate-api-key.command';
import { IUserRepository } from '@/domain/repositories/iuser-repository';
import { UserId } from '@/domain/value-objects/user-id';
import { BaseDomainEvent } from '@/domain/events/base-domain-event';
import { prisma } from '@/database/client';
import { narrowAs } from '@/utils/type-guards';
import { writeEventsToOutbox } from '@/infrastructure/events/outbox-writer';
import { resolveRotationGracePeriodDays } from '@/services/api-key-rotation';
import { invalidateApiKeyAuthCacheForUser } from '@/api/middleware/api-key-auth-middleware';

export interface RotateApiKeyResult {
  success: boolean;
  newKeyId?: string;
  gracePeriodEnds?: Date;
  error?: string;
}

@injectable()
export class RotateApiKeyHandler {
  constructor(@inject('IUserRepository') private readonly userRepository: IUserRepository) {}

  async execute(command: RotateApiKeyCommand): Promise<RotateApiKeyResult> {
    try {
      // 1. Load user aggregate
      const userId = UserId.create(command.userId);
      const userAggregate = await this.userRepository.findAggregateById(userId);

      if (!userAggregate) {
        return {
          success: false,
          error: 'User not found',
        };
      }

      // 2. Verify API key belongs to user
      const apiKey = userAggregate.getApiKey(command.apiKeyId);

      if (!apiKey) {
        return {
          success: false,
          error: 'API key not found or does not belong to user',
        };
      }

      // 3. Rotate API key (creates new key; the old one expires at the end of the grace period,
      //    or is revoked at once when the rotation is for security reasons)
      const gracePeriodDays = resolveRotationGracePeriodDays(
        undefined,
        apiKey.toPersistence().gracePeriodDays
      );
      const newKey = userAggregate.rotateApiKey(command.apiKeyId, command.reason, {
        gracePeriodDays,
      });

      // 4. Save aggregate + outbox events in SINGLE atomic transaction (C1 fix)
      await prisma.$transaction(async (tx) => {
        await this.userRepository.saveAggregate(userAggregate, tx);

        const events = userAggregate.getDomainEvents() as BaseDomainEvent[];
        await writeEventsToOutbox(
          narrowAs<Parameters<typeof writeEventsToOutbox>[0]>(tx),
          events,
          'User'
        );
      });

      // 5. The cached auth context still has the old key as active with no expiry.
      invalidateApiKeyAuthCacheForUser(command.userId);

      // 6. When the old key stops authenticating (now, for a security rotation).
      const gracePeriodEnds = apiKey.toPersistence().expiresAt ?? new Date();

      // NO eventBus.publishMany() here — outbox poller handles delivery (C1 fix)

      return {
        success: true,
        newKeyId: newKey.id,
        gracePeriodEnds,
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errorMessage,
      };
    }
  }
}
