// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Remove Organization Member Handler
 * Application Layer: CQRS Command Handler
 */

import { inject, injectable } from 'tsyringe';
import { RemoveOrganizationMemberCommand } from '../commands/remove-organization-member.command';
import { IUserRepository } from '@/domain/repositories/iuser-repository';
import { IOrganizationRepository } from '@/domain/repositories/iorganization-repository';
import { UserId } from '@/domain/value-objects/user-id';

export interface RemoveOrganizationMemberResult {
  success: boolean;
  message?: string;
  error?: string;
  errorCode?: 'forbidden' | 'not_found' | 'invalid_payload' | 'conflict' | 'unexpected';
}

@injectable()
export class RemoveOrganizationMemberHandler {
  constructor(
    @inject('IUserRepository') private readonly userRepository: IUserRepository,
    @inject('IOrganizationRepository')
    private readonly organizationRepository: IOrganizationRepository
  ) {}

  async execute(command: RemoveOrganizationMemberCommand): Promise<RemoveOrganizationMemberResult> {
    try {
      if (command.requesterOrganizationId !== command.organizationId) {
        return {
          success: false,
          errorCode: 'forbidden',
          error: 'You are not a member of this organization',
        };
      }

      if (command.memberId === command.requesterUserId) {
        return {
          success: false,
          errorCode: 'invalid_payload',
          error: 'You cannot remove yourself from the organization',
        };
      }

      let memberUserId: UserId;

      try {
        memberUserId = UserId.create(command.memberId);
      } catch {
        return {
          success: false,
          errorCode: 'invalid_payload',
          error: 'Invalid user identifier provided',
        };
      }
      const targetUser = await this.userRepository.findById(memberUserId);

      if (!targetUser || targetUser.organizationId !== command.organizationId) {
        return {
          success: false,
          errorCode: 'not_found',
          error: 'User not found in this organization',
        };
      }

      // SECURITY (privilege escalation): the route's preHandler only proves the
      // actor holds `users:role_assign`, which a plain 'admin' has -- nothing
      // there stops an admin removing a strictly higher-ranked 'owner'. Mirror
      // the hierarchy check `authorizeRoleChange` applies for role/status
      // changes in user-management-routes.ts: compare rank from the
      // AUTHORITATIVE `user_roles` grants, not the declared `users.role` hint.
      const { getUserRoles, roleSetRank } = await import('@/services/rbac-service');
      const [actorRoles, targetRoles] = await Promise.all([
        getUserRoles(command.requesterUserId, command.organizationId),
        getUserRoles(command.memberId, command.organizationId),
      ]);
      if (roleSetRank(targetRoles) > roleSetRank(actorRoles)) {
        return {
          success: false,
          errorCode: 'forbidden',
          error: 'Cannot remove a member who outranks you',
        };
      }

      // Point removal under an organization lock, conditional on the member being unchanged
      // since it was read above. The aggregate used to be loaded and saved back whole, which
      // deleted users created in parallel and rewrote every other member's status and password
      // hash from a stale snapshot.
      const outcome = await this.organizationRepository.removeMember({
        organizationId: command.organizationId,
        memberId: command.memberId,
        expectedUpdatedAt: targetUser.toPersistence().updatedAt,
      });

      switch (outcome) {
        case 'removed':
          break;
        case 'not_found':
          return {
            success: false,
            errorCode: 'not_found',
            error: 'User not found in this organization',
          };
        case 'last_owner':
          return {
            success: false,
            errorCode: 'invalid_payload',
            error: 'Cannot remove last owner from organization',
          };
        case 'last_admin':
          return {
            success: false,
            errorCode: 'invalid_payload',
            error: 'Cannot remove last admin from organization',
          };
        case 'conflict':
          return {
            success: false,
            errorCode: 'conflict',
            error: 'The member was modified concurrently; reload and retry',
          };
      }

      return {
        success: true,
        message: 'Member removed successfully',
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        errorCode: 'unexpected',
        error: errorMessage,
      };
    }
  }
}
