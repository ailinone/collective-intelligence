// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Login User Handler
 * Application Layer: CQRS Command Handler
 *
 * Handles user authentication
 */

import { injectable, inject } from 'tsyringe';
import bcrypt from 'bcrypt';
import { LoginUserCommand } from '../commands/login-user.command';
import { IUserRepository } from '@/domain/repositories/iuser-repository';
import { Email } from '@/domain/value-objects/email';
import { UserStatus } from '@/domain/entities/user.entity';
import { getAuthAttemptGuard, ACCOUNT_LOCKED_MESSAGE } from '@/services/auth-attempt-guard';
import { getAuthService } from '@/services/auth-service';

export const INVALID_CREDENTIALS_MESSAGE = 'Invalid email or password';

export type LoginFailureReason =
  'invalid_credentials' | 'account_locked' | 'account_inactive' | 'password_login_disabled';

// Equalizes the cost of an unknown-account attempt with a real bcrypt check
// (same cost factor as stored hashes), removing the timing oracle.
let dummyHashPromise: Promise<string> | null = null;
function getDummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = bcrypt.hash('login-timing-equalizer', 12);
  }
  return dummyHashPromise;
}

export interface LoginUserResult {
  success: boolean;
  userId?: string;
  email?: string;
  organizationId?: string;
  /**
   * The DECLARED `users.role` column. Display/diagnostics only.
   *
   * SECURITY (rbac-silent-role-downgrade): this handler deliberately no longer
   * returns a `roles` array. It used to return `[user.role]`, and the route fed
   * that straight into the JWT `roles` claim — so the access token asserted
   * whatever the denormalized hint column happened to say, with no `user_roles`
   * row behind it. The route now mints the claim from `getUserRoles()`, the
   * authoritative join. A claim must never assert a role the database does not
   * back.
   */
  role?: string;
  error?: string;
  reason?: LoginFailureReason;
  retryAfterSeconds?: number;
}

@injectable()
export class LoginUserHandler {
  constructor(@inject('IUserRepository') private readonly userRepository: IUserRepository) {}

  async execute(command: LoginUserCommand): Promise<LoginUserResult> {
    try {
      // 1. Validate email format
      const email = Email.create(command.email);
      const accountId = email.getValue();
      const guard = getAuthAttemptGuard();

      // 2. Per-account lockout applies before any credential check, to real
      //    and unknown accounts alike.
      const lockState = await guard.getLockState(accountId);
      if (lockState.locked) {
        return {
          success: false,
          error: ACCOUNT_LOCKED_MESSAGE,
          reason: 'account_locked',
          retryAfterSeconds: lockState.retryAfterSeconds,
        };
      }

      // 3. Verify the password first; status and policy are only revealed to
      //    a caller that already proved the password.
      const user = await this.userRepository.findByEmail(email);
      const passwordMatches = user
        ? await user.verifyPassword(command.password)
        : await bcrypt.compare(command.password, await getDummyPasswordHash()).then(() => false);

      if (!user || !passwordMatches) {
        const failure = await guard.recordFailure(accountId);
        return failure.locked
          ? {
              success: false,
              error: ACCOUNT_LOCKED_MESSAGE,
              reason: 'account_locked',
              retryAfterSeconds: failure.retryAfterSeconds,
            }
          : { success: false, error: INVALID_CREDENTIALS_MESSAGE, reason: 'invalid_credentials' };
      }

      // 4. Check status
      if (user.status !== UserStatus.ACTIVE) {
        const statusMessage =
          user.status === UserStatus.SUSPENDED ? 'Account is suspended' : 'Account is not active';
        return {
          success: false,
          error: statusMessage,
          reason: 'account_inactive',
        };
      }

      // 5. Organization login policy (sso / email_code without fallback).
      if (!(await getAuthService().isLoginFactorAllowed(user.organizationId, 'password'))) {
        return {
          success: false,
          error: 'Password authentication is disabled for this organization',
          reason: 'password_login_disabled',
        };
      }

      await guard.recordSuccess(accountId);

      // 6. Return user data for JWT generation. NO `roles` — the caller resolves
      //    effective roles from the RBAC join table (see LoginUserResult).
      return {
        success: true,
        userId: user.id, // Already string from getter
        email: user.email, // Already string from getter
        organizationId: user.organizationId,
        role: user.role as string,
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
