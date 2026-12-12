// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Authentication Service
 * Enterprise-grade authentication with bcrypt + JWT and email-code flows
 */

import { createPublicKey, randomInt } from 'crypto';
import bcrypt from 'bcrypt';
import jwt, {
  type Algorithm,
  type Secret,
  type SignOptions,
  type VerifyOptions,
} from 'jsonwebtoken';
import { nanoid } from 'nanoid';
import { config } from '@/config';
import { Prisma, prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import type { AuthMode } from '@/types';
import { getEmailService } from './email-service';
import { assignRoleToUser, ensureBaselineRole, getUserRoles } from '@/services/rbac-service';
import { recordSecurityEvent } from '@/services/security-audit-service';
import { toInputJson } from '@/utils/json';
import { organizationSettingsService } from '@/services/organization-settings-service';
import { isUniqueConstraintError, getUniqueConstraintFields } from '@/utils/prisma-error-helpers';
import { normalizeFederatedRole } from '@/services/auth-role-mapping';
import {
  classifyNonAccessFederatedToken,
  extractClientScopedFederatedRoles,
  federatedAudienceIncludes,
  isExplicitFederatedAccessToken,
  recordAsymmetricFederationToken,
  recordSymmetricFederationToken,
  type AsymmetricFederationOutcome,
  type SymmetricFederationOutcome,
} from '@/services/auth-federation-policy';
import { getAuthAttemptGuard, normalizeAccountIdentifier } from '@/services/auth-attempt-guard';
import {
  consumeLegacyRefresh,
  hashToken,
  isTokenRevoked,
  newSessionId,
  revokeSession,
  revokeTokenHash,
  revokeUserTokensIssuedBefore,
  RevocationStoreUnavailableError,
  rotateRefresh,
  startSession,
} from '@/services/session-revocation-store';

const SALT_ROUNDS = 12;
const ACCESS_TOKEN_USE = 'access';
const REFRESH_TOKEN_USE = 'refresh';

// Email-code authentication policy (enterprise-safe defaults)
const EMAIL_CODE_EXPIRES_MS = 10 * 60 * 1000; // 10 minutes
const EMAIL_CODE_COOLDOWN_MS = 60 * 1000; // 1 minute
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_CODE_INVALID_MESSAGE = 'Invalid or expired code';
const EMAIL_CODE_LOCKED_MESSAGE =
  'Invalid or expired code: too many failed attempts. Request a new code later.';
// Ceiling on challenges issued per e-mail per hour (AUTH_EMAIL_CODE_MAX_CHALLENGES_PER_HOUR).
const EMAIL_CODE_CHALLENGE_WINDOW_MS = 60 * 60 * 1000;

function getEmailCodeMaxChallengesPerHour(): number {
  const parsed = Number.parseInt(process.env.AUTH_EMAIL_CODE_MAX_CHALLENGES_PER_HOUR ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
}

/**
 * Legacy compatibility: accept an e-mail address in place of the challenge id
 * on code login. Off by default; when enabled the e-mail is only resolved to
 * its latest pending challenge and verified through the counted path.
 */
function isEmailCodeEmailIdentifierAllowed(): boolean {
  return process.env.AUTH_EMAIL_CODE_ALLOW_EMAIL_IDENTIFIER === 'true';
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuidLike(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function mergeJsonMetadata(
  existing: unknown,
  extra: Record<string, unknown>
): Prisma.InputJsonValue {
  const normalizedExisting = toInputJson(existing);
  const base: Record<string, Prisma.InputJsonValue> =
    normalizedExisting &&
    typeof normalizedExisting === 'object' &&
    !Array.isArray(normalizedExisting)
      ? { ...(normalizedExisting as Record<string, Prisma.InputJsonValue>) }
      : {};

  for (const [key, value] of Object.entries(extra)) {
    base[key] = toInputJson(value);
  }

  return base;
}

function computeAdvisoryLockHash(input: string): bigint {
  // PostgreSQL advisory locks accept bigint. We generate a deterministic positive bigint hash.
  let hash = 0n;
  const mod = 9223372036854775807n; // 2^63 - 1
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31n + BigInt(input.charCodeAt(i))) % mod;
  }
  return hash;
}

/**
 * JWT Payload
 */
export interface JWTPayload {
  userId: string;
  organizationId: string;
  email: string;
  roles: string[];
  token_use?: 'access' | 'refresh';
  jti?: string;
  /** Session (refresh-token family) the token belongs to; absent on tokens issued before it existed. */
  sid?: string;
  iat?: number;
  exp?: number;
  nbf?: number;
  apiKeyId?: string;
  apiKeyPermissions?: Record<string, unknown> | null;
}

interface FederatedTokenPayload {
  userId: string;
  organizationId: string;
  email: string;
  roles: string[];
  token_use?: 'access' | 'refresh';
  jti?: string;
  iat?: number;
  exp?: number;
  nbf?: number;
}

interface FederatedJwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
  crv?: string;
}

interface FederatedJwksCache {
  expiresAt: number;
  keys: FederatedJwk[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFederatedJwk(value: unknown): value is FederatedJwk {
  return isRecord(value) && typeof value.kty === 'string';
}

function extractStringClaim(claims: Record<string, unknown>, names: string[]): string | null {
  for (const name of names) {
    const value = claims[name];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
}

function extractFederatedRoles(claims: Record<string, unknown>, audiences: string[]): string[] {
  const federation = config.security.federation;
  if (federation.legacyRoleClaims !== true) {
    return extractClientScopedFederatedRoles(claims, federation.roleClientId || 'ci-api');
  }

  const roles = new Set<string>();

  for (const role of extractStringArray(claims.roles)) {
    roles.add(role);
  }

  const realmAccess = claims.realm_access;
  if (isRecord(realmAccess)) {
    for (const role of extractStringArray(realmAccess.roles)) {
      roles.add(role);
    }
  }

  const resourceAccess = claims.resource_access;
  if (isRecord(resourceAccess)) {
    const preferredClients = [...audiences, String(claims.azp ?? ''), 'account'].filter(
      (value) => value.length > 0
    );
    for (const client of preferredClients) {
      const entry = resourceAccess[client];
      if (!isRecord(entry)) {
        continue;
      }
      for (const role of extractStringArray(entry.roles)) {
        roles.add(role);
      }
    }

    for (const entry of Object.values(resourceAccess)) {
      if (!isRecord(entry)) {
        continue;
      }
      for (const role of extractStringArray(entry.roles)) {
        roles.add(role);
      }
    }
  }

  return Array.from(roles);
}

function parseFederatedTokenPayload(
  value: unknown,
  audiences: string[]
): FederatedTokenPayload | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const candidate = value as Record<string, unknown>;

  const userId = extractStringClaim(candidate, ['userId', 'user_id', 'sub']);
  const organizationId = extractStringClaim(candidate, [
    'organizationId',
    'organization_id',
    'org_id',
    'tenant_id',
    'tid',
  ]);
  const email = extractStringClaim(candidate, ['email', 'upn', 'preferred_username']);

  if (!userId || !organizationId || !email || !email.includes('@')) {
    return null;
  }

  const tokenUseClaim = extractStringClaim(candidate, ['token_use']);
  if (
    tokenUseClaim !== null &&
    tokenUseClaim !== ACCESS_TOKEN_USE &&
    tokenUseClaim !== REFRESH_TOKEN_USE
  ) {
    return null;
  }

  const iat = typeof candidate.iat === 'number' ? candidate.iat : undefined;
  const exp = typeof candidate.exp === 'number' ? candidate.exp : undefined;
  const nbf = typeof candidate.nbf === 'number' ? candidate.nbf : undefined;
  const jti = extractStringClaim(candidate, ['jti']) ?? undefined;

  return {
    userId,
    organizationId,
    email: email.toLowerCase(),
    roles: extractFederatedRoles(candidate, audiences),
    token_use: tokenUseClaim ?? undefined,
    jti,
    iat,
    exp,
    nbf,
  };
}

function hasRequiredFederatedTemporalClaims(payload: FederatedTokenPayload): boolean {
  return typeof payload.iat === 'number' && typeof payload.exp === 'number';
}

function isJwtPayloadLike(value: unknown): value is JWTPayload {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.userId !== 'string' ||
    typeof candidate.organizationId !== 'string' ||
    typeof candidate.email !== 'string' ||
    !Array.isArray(candidate.roles)
  ) {
    return false;
  }

  if (!candidate.roles.every((role) => typeof role === 'string')) {
    return false;
  }

  if (
    candidate.token_use !== undefined &&
    candidate.token_use !== ACCESS_TOKEN_USE &&
    candidate.token_use !== REFRESH_TOKEN_USE
  ) {
    return false;
  }

  if (candidate.jti !== undefined && typeof candidate.jti !== 'string') {
    return false;
  }

  if (candidate.sid !== undefined && typeof candidate.sid !== 'string') {
    return false;
  }

  return true;
}

/** exp - iat of a signed token, in seconds (at least 1). */
function tokenLifetimeSeconds(token: string): number {
  const decoded = jwt.decode(token);
  if (isRecord(decoded) && typeof decoded.exp === 'number' && typeof decoded.iat === 'number') {
    return Math.max(1, decoded.exp - decoded.iat);
  }
  return 30 * 24 * 60 * 60;
}

/** Seconds until a token expires (at least 1), for revocation entries that must outlive it. */
function remainingLifetimeSeconds(token: string): number {
  const decoded = jwt.decode(token);
  if (isRecord(decoded) && typeof decoded.exp === 'number') {
    return Math.max(1, decoded.exp - Math.floor(Date.now() / 1000));
  }
  return 24 * 60 * 60;
}

/**
 * Refresh tokens issued before refresh-token families existed carry no `sid`. By default each is
 * accepted once and then joins a new family; `AUTH_REFRESH_ACCEPT_LEGACY_TOKENS=false` refuses
 * them (users sign in again).
 */
function acceptLegacyRefreshTokens(): boolean {
  return process.env.AUTH_REFRESH_ACCEPT_LEGACY_TOKENS !== 'false';
}

function hasRequiredTemporalClaims(payload: JWTPayload): boolean {
  return (
    typeof payload.iat === 'number' &&
    typeof payload.exp === 'number' &&
    typeof payload.nbf === 'number' &&
    typeof payload.jti === 'string' &&
    payload.jti.length > 0
  );
}

export interface AuthResult {
  success: boolean;
  loginMode: AuthMode;
  user?: {
    id: string;
    email: string;
    name: string;
    organizationId: string;
    roles: string[];
  };
  tokens?: {
    accessToken: string;
    refreshToken: string;
    expiresIn?: string;
  };
  error?: string;
  message?: string;
}

export interface AuthChallengeResult {
  success: boolean;
  loginMode?: AuthMode;
  challengeId?: string;
  expiresAt?: Date;
  cooldownExpiresAt?: Date;
  statusCode?: number;
  error?: string;
  message?: string;
}

/**
 * Authentication Service
 */
export class AuthService {
  private log = logger.child({ service: 'auth' });
  private emailService = getEmailService();
  private federatedJwksCache: FederatedJwksCache | null = null;

  private getLocalJwtVerifyOptions(): VerifyOptions {
    return {
      issuer: config.security.jwtIssuer,
      audience: config.security.jwtAudience,
      algorithms: config.security.jwtAlgorithms as Algorithm[],
      clockTolerance: config.security.jwtClockToleranceSeconds,
    };
  }

  private getFederationJwtVerifyOptions(): VerifyOptions {
    return {
      // Accepts multiple issuers/audiences (AUTH_FEDERATION_ISSUERS/AUDIENCES)
      // so dev-portal RP tokens verify alongside ci-minted exchanged tokens.
      // Runtime (jsonwebtoken) accepts arrays; the @types tuple form is the
      // declared shape, and config defaults guarantee at least one entry.
      issuer: config.security.federation.issuers as [string, ...string[]],
      audience: config.security.federation.audiences as [
        string | RegExp,
        ...(string | RegExp)[],
      ],
      algorithms: config.security.federation.algorithms as Algorithm[],
      clockTolerance: config.security.federation.clockToleranceSeconds,
    };
  }

  private async fetchFederatedJwks(): Promise<FederatedJwk[] | null> {
    const jwksUri = config.security.federation.jwksUri;
    if (!jwksUri) {
      return null;
    }

    const now = Date.now();
    if (this.federatedJwksCache && this.federatedJwksCache.expiresAt > now) {
      return this.federatedJwksCache.keys;
    }

    const response = await fetch(jwksUri, {
      headers: {
        accept: 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`federation_jwks_fetch_failed:${response.status}`);
    }

    const body = await response.json();
    if (!isRecord(body) || !Array.isArray(body.keys)) {
      throw new Error('federation_jwks_invalid_response');
    }

    const keys = body.keys.filter(isFederatedJwk);
    if (keys.length === 0) {
      throw new Error('federation_jwks_empty');
    }

    this.federatedJwksCache = {
      keys,
      expiresAt: now + config.security.federation.jwksCacheTtlSeconds * 1000,
    };

    return keys;
  }

  private selectFederatedJwk(
    keys: FederatedJwk[],
    kid: string | undefined,
    alg: string
  ): FederatedJwk | null {
    if (kid) {
      const byKid = keys.find((key) => key.kid === kid && (!key.alg || key.alg === alg));
      if (byKid) {
        return byKid;
      }
    }

    const byAlg = keys.find((key) => !key.alg || key.alg === alg);
    if (byAlg) {
      return byAlg;
    }

    return keys.length === 1 ? keys[0] : null;
  }

  private async verifyFederatedTokenWithJwks(token: string): Promise<unknown | null> {
    const federation = config.security.federation;
    if (!federation.jwksUri) {
      return null;
    }

    const decoded = jwt.decode(token, { complete: true });
    if (!isRecord(decoded) || !isRecord(decoded.header)) {
      return null;
    }

    const header = decoded.header;
    const alg = typeof header.alg === 'string' ? header.alg : null;
    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    if (!alg) {
      return null;
    }

    const allowedAsymmetricAlgorithms = federation.algorithms.filter(
      (algorithm) => !algorithm.startsWith('HS')
    );
    if (!allowedAsymmetricAlgorithms.includes(alg)) {
      return null;
    }

    let keys = await this.fetchFederatedJwks();
    if (!keys) {
      return null;
    }

    let jwk = this.selectFederatedJwk(keys, kid, alg);
    if (!jwk) {
      // Refresh once in case the issuer rotated keys after cache population.
      this.federatedJwksCache = null;
      keys = await this.fetchFederatedJwks();
      if (!keys) {
        return null;
      }
      jwk = this.selectFederatedJwk(keys, kid, alg);
    }
    if (!jwk) {
      return null;
    }

    // `createPublicKey` expects a `webcrypto.JsonWebKey` (structurally close
    // to our `FederatedJwk`, but defined in `node:crypto`; notably it has no
    // `kid` field — key-ID matching already happened in `selectFederatedJwk`
    // above, so dropping it here doesn't lose anything). Building the object
    // explicitly here lets us drop the `as unknown as Record<string, string>`
    // cast — the previous code laundered the type through `unknown`, which
    // hides any real shape mismatch instead of catching it. With this shape,
    // tsc validates each field; if `FederatedJwk` ever drifts from the JWK
    // contract, the compiler tells us at the site instead of at runtime.
    const jwkInput: import('crypto').webcrypto.JsonWebKey = {
      kty: jwk.kty,
      ...(jwk.use !== undefined ? { use: jwk.use } : {}),
      ...(jwk.alg !== undefined ? { alg: jwk.alg } : {}),
      ...(jwk.n !== undefined ? { n: jwk.n } : {}),
      ...(jwk.e !== undefined ? { e: jwk.e } : {}),
      ...(jwk.x !== undefined ? { x: jwk.x } : {}),
      ...(jwk.y !== undefined ? { y: jwk.y } : {}),
      ...(jwk.crv !== undefined ? { crv: jwk.crv } : {}),
    };
    const publicKey = createPublicKey({
      key: jwkInput,
      format: 'jwk',
    });

    return jwt.verify(token, publicKey as Secret, {
      ...this.getFederationJwtVerifyOptions(),
      algorithms: [alg as Algorithm],
    });
  }

  private verifyFederatedTokenWithSharedSecret(token: string): unknown | null {
    const federation = config.security.federation;
    if (federation.symmetricDisabled || !federation.sharedSecret) {
      return null;
    }

    const allowedHsAlgorithms = federation.algorithms.filter((algorithm) =>
      algorithm.startsWith('HS')
    );
    if (allowedHsAlgorithms.length === 0) {
      return null;
    }

    return jwt.verify(token, federation.sharedSecret, {
      ...this.getFederationJwtVerifyOptions(),
      algorithms: allowedHsAlgorithms as Algorithm[],
    });
  }

  private shouldEnforceStrictClaims(): boolean {
    return config.featureFlags.authStrictClaims;
  }

  private hasExpectedTokenUse(payload: JWTPayload, expected: 'access' | 'refresh'): boolean {
    if (!this.shouldEnforceStrictClaims()) {
      return payload.token_use === undefined || payload.token_use === expected;
    }
    return payload.token_use === expected;
  }

  /**
   * Register new user
   */
  async register(data: {
    email: string;
    password: string;
    name: string;
    organizationId?: string;
  }): Promise<AuthResult> {
    try {
      const normalizedEmail = data.email.trim().toLowerCase();

      // Check if user already exists (optimistic check)
      const existingUser = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (existingUser) {
        const authSettings = await this.resolveAuthSettings(existingUser.organizationId);
        return {
          success: false,
          loginMode: authSettings.mode,
          error: 'User already exists with this email',
        };
      }

      // SECURITY (rbac-silent-role-downgrade): mirror RegisterUserHandler.
      // Self-registration is anonymous, so it NEVER attaches to a pre-existing
      // organization — a caller-supplied `organizationId` used to be trusted
      // verbatim here, with no existence and no membership check, implanting
      // the new user straight into whatever tenant was named. Joining an
      // existing organization is an invitation flow.
      //
      // This method is currently unreachable (only `authRoutesClean` is wired,
      // see index.ts), but it is `public` and the guard must not live in only
      // one of the two registration implementations.
      if (data.organizationId) {
        this.log.warn(
          { email: normalizedEmail, organizationId: data.organizationId },
          'Refused anonymous registration into a caller-supplied organization'
        );
        const authSettings = await this.resolveAuthSettings(data.organizationId);
        return {
          success: false,
          loginMode: authSettings.mode,
          // Same code as RegisterUserHandler.ORGANIZATION_JOIN_REQUIRES_INVITATION
          // (duplicated as a literal rather than imported: auth-service is a
          // low-level service and must not depend on the application layer).
          error: 'organization_join_requires_invitation',
        };
      }

      const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

      // Use safe upsert for organization creation (handles race conditions)
      let organizationId: string | undefined;
      {
        try {
          const org = await prisma.organization.create({
            data: {
              name: `${data.name}'s Organization`,
              tier: 'free',
              status: 'active',
            },
          });
          organizationId = org.id;
        } catch (error: unknown) {
          // Handle unique constraint if organization creation fails
          // This should rarely happen, but handle gracefully
          if (isUniqueConstraintError(error)) {
            this.log.warn(
              { email: normalizedEmail },
              'Organization creation failed due to unique constraint, retrying'
            );
            // Organization might have been created by another request, continue with user creation
            // This is an edge case that should be handled by proper transaction management in the future
            throw new Error('Failed to create organization due to concurrent request');
          }
          throw error;
        }
      }

      // Sanitize user input to prevent XSS attacks
      const { sanitizeHTML } = await import('@/utils/sanitizers');
      const sanitizedName = sanitizeHTML(data.name);

      // Create user with error handling for race conditions
      let user;
      try {
        user = await prisma.user.create({
          data: {
            email: normalizedEmail,
            passwordHash,
            name: sanitizedName,
            organizationId,
            status: 'active',
          },
        });
      } catch (error: unknown) {
        // Handle unique constraint violation (race condition where user was created between check and create)
        if (isUniqueConstraintError(error)) {
          // After isUniqueConstraintError guard, we can safely access meta property
          // Use helper function to extract constraint fields
          const constraintFields = getUniqueConstraintFields(error);

          if (constraintFields?.includes('email')) {
            this.log.warn(
              { email: normalizedEmail },
              'User creation failed due to email unique constraint, user likely created by concurrent request'
            );
            const authSettings = await this.resolveAuthSettings(data.organizationId);
            return {
              success: false,
              loginMode: authSettings.mode,
              error: 'User already exists with this email',
            };
          }
        }
        // Re-throw other errors
        throw error;
      }

      const orgId = organizationId!;
      // Always the configured BASELINE role — never `owner`, never `admin`.
      // See RegisterUserHandler for the full rationale: an anonymous, unverified
      // caller must not bootstrap a super-role. Owner is a human decision made
      // through `pnpm run rbac:grant-owner`.
      const roles = await ensureBaselineRole(user.id, orgId, 'self-registration:new-org');

      const tokens = await this.generateTokens({
        userId: user.id,
        organizationId: orgId,
        email: user.email,
        roles,
      });

      this.log.info({ userId: user.id, email: user.email }, 'User registered successfully');

      await recordSecurityEvent({
        eventType: 'user_registered',
        severity: 'info',
        message: 'New user registered',
        userId: user.id,
        organizationId,
        metadata: { roles },
      });

      const authUser = {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId,
        roles,
      };

      return this.buildSuccessResult(authUser, tokens, 'password');
    } catch (error) {
      this.log.error({ error, email: data.email }, 'Failed to register user');
      const authSettings = await this.resolveAuthSettings();
      return {
        success: false,
        loginMode: authSettings.mode,
        error: 'Registration failed',
      };
    }
  }

  /**
   * Login user with password
   */
  async login(email: string, password: string): Promise<AuthResult> {
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
      });

      if (!user) {
        const authSettings = await this.resolveAuthSettings();
        return {
          success: false,
          loginMode: authSettings.mode,
          error: 'Invalid email or password',
        };
      }

      const authSettings = await this.resolveAuthSettings(user.organizationId);
      const loginMode = authSettings.mode;

      if (loginMode === 'sso') {
        return {
          success: false,
          loginMode,
          error: 'Password authentication is disabled for this organization',
          message: 'Please use SSO authentication',
        };
      }

      if (loginMode === 'email_code' && !authSettings.allowPasswordFallback) {
        return {
          success: false,
          loginMode,
          error: 'Password authentication is disabled for this organization',
          message: 'Please use email code authentication',
        };
      }

      const isValidPassword = await bcrypt.compare(password, user.passwordHash);
      if (!isValidPassword) {
        return {
          success: false,
          loginMode,
          error: 'Invalid email or password',
        };
      }

      // Check if user is active
      if (user.status !== 'active') {
        return {
          success: false,
          loginMode,
          error: 'User account is not active',
        };
      }

      await prisma.user.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });

      const roles = await getUserRoles(user.id, user.organizationId);

      const tokens = await this.generateTokens({
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        roles,
      });

      this.log.info({ userId: user.id, email: user.email }, 'User logged in successfully');

      const authUser = {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId: user.organizationId,
        roles,
      };

      return this.buildSuccessResult(authUser, tokens, loginMode);
    } catch (error) {
      this.log.error({ error, email }, 'Failed to login user');
      const authSettings = await this.resolveAuthSettings();
      return {
        success: false,
        loginMode: authSettings.mode,
        error: 'Login failed',
      };
    }
  }

  /**
   * Request email verification code
   */
  async requestEmailCode(email: string, organizationId?: string): Promise<AuthChallengeResult> {
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const now = new Date();

      const code = randomInt(100000, 999999).toString();
      const expiresAt = new Date(now.getTime() + EMAIL_CODE_EXPIRES_MS);
      const cooldownWindowStart = new Date(now.getTime() - EMAIL_CODE_COOLDOWN_MS);
      const cooldownExpiresAt = new Date(now.getTime() + EMAIL_CODE_COOLDOWN_MS);

      // Concurrency-safe rate limit + challenge creation (atomic per email) using advisory locks.
      const lockHash = computeAdvisoryLockHash(`email_code:${normalizedEmail}`);

      const createResult = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockHash})`;

        const recentChallenge = await tx.authLoginChallenge.findFirst({
          where: {
            email: normalizedEmail,
            status: 'pending',
            createdAt: { gt: cooldownWindowStart },
          },
          orderBy: { createdAt: 'desc' },
        });

        if (recentChallenge) {
          const base = recentChallenge.lastSentAt ?? recentChallenge.createdAt;
          return {
            kind: 'rate_limited' as const,
            cooldownExpiresAt: new Date(base.getTime() + EMAIL_CODE_COOLDOWN_MS),
          };
        }

        const issuedLastHour = await tx.authLoginChallenge.count({
          where: {
            email: normalizedEmail,
            createdAt: { gt: new Date(now.getTime() - EMAIL_CODE_CHALLENGE_WINDOW_MS) },
          },
        });

        if (issuedLastHour >= getEmailCodeMaxChallengesPerHour()) {
          return {
            kind: 'rate_limited' as const,
            cooldownExpiresAt: new Date(now.getTime() + EMAIL_CODE_CHALLENGE_WINDOW_MS),
          };
        }

        const user = await tx.user.findUnique({
          where: { email: normalizedEmail },
        });

        const challenge = await tx.authLoginChallenge.create({
          data: {
            email: normalizedEmail,
            organizationId: user?.organizationId || organizationId || null,
            codeHash: await bcrypt.hash(code, 10),
            expiresAt,
            status: 'pending',
            lastSentAt: now,
            metadata: user
              ? mergeJsonMetadata({}, { userId: user.id, userExists: true })
              : mergeJsonMetadata({}, { userExists: false }),
          },
        });

        return {
          kind: 'created' as const,
          userExists: Boolean(user),
          challengeId: challenge.id,
        };
      });

      if (createResult.kind === 'rate_limited') {
        return {
          success: false,
          loginMode: 'email_code',
          statusCode: 429,
          cooldownExpiresAt: createResult.cooldownExpiresAt,
          error: 'Rate limited. Please wait before requesting another code.',
        };
      }

      // The persisted challenge id is returned for unknown e-mails too, so the
      // response shape does not reveal whether the account exists; that
      // challenge can never yield a session (no user row to sign in).
      if (!createResult.userExists) {
        return {
          success: true,
          loginMode: 'email_code',
          challengeId: createResult.challengeId,
          expiresAt,
          cooldownExpiresAt,
          message: 'If the email exists, a login code was sent.',
        };
      }

      try {
        await this.emailService.sendLoginCode(normalizedEmail, code, expiresAt);
      } catch (sendError) {
        const useBestEffortEmailMode =
          process.env.NODE_ENV === 'test' ||
          (process.env.AUTH_EMAIL_PROVIDER || '').toLowerCase().trim() === 'console';

        if (!useBestEffortEmailMode) {
          throw sendError;
        }

        this.log.warn(
          { email: normalizedEmail, error: sendError },
          'Email send failed in test/console mode; continuing with challenge'
        );
      }

      return {
        success: true,
        loginMode: 'email_code',
        challengeId: createResult.challengeId,
        expiresAt,
        cooldownExpiresAt,
        message: 'If the email exists, a login code was sent.',
      };
    } catch (error) {
      this.log.error({ error, email }, 'Failed to request email code');
      return {
        success: false,
        loginMode: 'email_code',
        statusCode: 500,
        error: 'Failed to send email code',
      };
    }
  }

  /**
   * Verify email code and login.
   *
   * The identifier must be the challenge id the server issued (a UUID). Every
   * verification goes through the transactional, per-challenge attempt counter
   * and the per-account lockout. An e-mail address in place of the challenge id
   * is rejected unless AUTH_EMAIL_CODE_ALLOW_EMAIL_IDENTIFIER=true; even then it
   * is only resolved to the latest pending challenge and verified through the
   * same counted path.
   */
  async verifyEmailCode(challengeIdentifier: string, code: string): Promise<AuthResult> {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      const authSettings = await this.resolveAuthSettings();
      return {
        success: false,
        loginMode: authSettings.mode,
        error: 'Invalid code format. Code must be 6 digits.',
      };
    }

    const identifier = typeof challengeIdentifier === 'string' ? challengeIdentifier.trim() : '';

    if (isUuidLike(identifier)) {
      return this.verifyEmailCodeByChallengeId(identifier, code);
    }

    if (isEmailCodeEmailIdentifierAllowed() && identifier.includes('@')) {
      const challengeId = await this.findLatestPendingChallengeId(identifier);
      if (challengeId) {
        return this.verifyEmailCodeByChallengeId(challengeId, code);
      }
      const lockState = await getAuthAttemptGuard().recordFailure(identifier);
      return this.emailCodeFailure(lockState.locked ? 'locked' : 'invalid');
    }

    return this.emailCodeFailure('invalid');
  }

  private async findLatestPendingChallengeId(email: string): Promise<string | null> {
    const challenge = await prisma.authLoginChallenge.findFirst({
      where: {
        email: normalizeAccountIdentifier(email),
        status: 'pending',
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return challenge?.id ?? null;
  }

  /**
   * Uniform failure for the e-mail code factor: unknown challenge, wrong code,
   * expired or used challenge, unknown user and a login mode that forbids the
   * factor all produce the same response, so the endpoint does not reveal
   * whether an account exists.
   */
  private async emailCodeFailure(kind: 'invalid' | 'locked'): Promise<AuthResult> {
    const authSettings = await this.resolveAuthSettings();
    return {
      success: false,
      loginMode: authSettings.mode,
      error: kind === 'locked' ? EMAIL_CODE_LOCKED_MESSAGE : EMAIL_CODE_INVALID_MESSAGE,
    };
  }

  /**
   * Whether the organization's login policy accepts the given factor.
   * `sso` accepts neither password nor e-mail code; `email_code` accepts a
   * password only when password fallback is allowed. Enforcement can be
   * rolled back with AUTH_ENFORCE_ORG_LOGIN_MODE=false.
   */
  async isLoginFactorAllowed(
    organizationId: string | undefined,
    factor: 'password' | 'email_code'
  ): Promise<boolean> {
    if (process.env.AUTH_ENFORCE_ORG_LOGIN_MODE === 'false') {
      return true;
    }
    const settings = await this.resolveAuthSettings(organizationId);
    if (settings.mode === 'sso') {
      return false;
    }
    if (factor === 'password' && settings.mode === 'email_code') {
      return settings.allowPasswordFallback;
    }
    return true;
  }

  /**
   * Verify email code by challengeId
   */
  private async verifyEmailCodeByChallengeId(
    challengeId: string,
    code: string
  ): Promise<AuthResult> {
    const guard = getAuthAttemptGuard();
    try {
      const lockHash = computeAdvisoryLockHash(`email_challenge:${challengeId}`);

      const verification = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockHash})`;

        const challenge = await tx.authLoginChallenge.findUnique({
          where: { id: challengeId },
        });

        if (!challenge) {
          return { status: 'invalid' as const };
        }

        const accountEmail = normalizeAccountIdentifier(challenge.email);

        if ((await guard.getLockState(accountEmail)).locked) {
          return { status: 'locked' as const, accountEmail };
        }

        if (challenge.status === 'locked' || challenge.attemptCount >= EMAIL_CODE_MAX_ATTEMPTS) {
          if (challenge.status !== 'locked') {
            await tx.authLoginChallenge
              .update({
                where: { id: challengeId },
                data: { status: 'locked' },
              })
              .catch(() => undefined);
          }
          return { status: 'locked' as const, accountEmail };
        }

        if (challenge.expiresAt < new Date() || challenge.status !== 'pending') {
          return { status: 'invalid' as const, accountEmail };
        }

        const isValidCode = await bcrypt.compare(code, challenge.codeHash);

        if (!isValidCode) {
          const nextAttemptCount = challenge.attemptCount + 1;
          const shouldLock = nextAttemptCount >= EMAIL_CODE_MAX_ATTEMPTS;

          await tx.authLoginChallenge.update({
            where: { id: challengeId },
            data: {
              attemptCount: nextAttemptCount,
              ...(shouldLock ? { status: 'locked' } : {}),
            },
          });

          return {
            status: 'wrong_code' as const,
            accountEmail,
            challengeLocked: shouldLock,
          };
        }

        const user = await tx.user.findUnique({
          where: { email: accountEmail },
        });

        if (
          !user ||
          (challenge.organizationId && user.organizationId !== challenge.organizationId)
        ) {
          return { status: 'invalid' as const, accountEmail };
        }

        if (!(await this.isLoginFactorAllowed(user.organizationId, 'email_code'))) {
          await tx.authLoginChallenge.update({
            where: { id: challengeId },
            data: { status: 'used' },
          });
          return { status: 'invalid' as const, accountEmail };
        }

        await tx.authLoginChallenge.update({
          where: { id: challengeId },
          data: {
            status: 'verified',
            verifiedAt: new Date(),
          },
        });

        await tx.user.update({
          where: { id: user.id },
          data: { lastLoginAt: new Date() },
        });

        return {
          status: 'verified' as const,
          accountEmail,
          user: {
            id: user.id,
            email: user.email,
            name: user.name,
            organizationId: user.organizationId,
          },
        };
      });

      if (verification.status === 'wrong_code') {
        const lockState = await guard.recordFailure(verification.accountEmail);
        return this.emailCodeFailure(
          lockState.locked || verification.challengeLocked ? 'locked' : 'invalid'
        );
      }

      if (verification.status === 'locked') {
        return this.emailCodeFailure('locked');
      }

      if (verification.status !== 'verified') {
        return this.emailCodeFailure('invalid');
      }

      await guard.recordSuccess(verification.accountEmail);

      const user = verification.user;
      const roles = await getUserRoles(user.id, user.organizationId);
      const tokens = await this.generateTokens({
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        roles,
      });

      this.log.info({ userId: user.id }, 'User logged in with email code via challengeId');

      return this.buildSuccessResult(
        {
          id: user.id,
          email: user.email,
          name: user.name,
          organizationId: user.organizationId,
          roles,
        },
        tokens,
        'email_code'
      );
    } catch (error) {
      this.log.error({ error, challengeId }, 'Failed to verify email code by challengeId');
      const authSettings = await this.resolveAuthSettings();
      return {
        success: false,
        loginMode: authSettings.mode,
        error: 'Verification failed',
      };
    }
  }

  /**
   * Verify JWT token
   */
  async verifyToken(token: string): Promise<JWTPayload | null> {
    const localPayload = await this.verifyLocalToken(token);
    if (localPayload) {
      return localPayload;
    }

    return this.verifyFederatedToken(token);
  }

  private async verifyLocalToken(token: string): Promise<JWTPayload | null> {
    let decoded: unknown = null;
    try {
      decoded = jwt.verify(token, config.security.jwtSecret, this.getLocalJwtVerifyOptions());
    } catch (error) {
      // Invalid/expired local token => unauthenticated (not internal error)
      this.log.debug({ error }, 'Local JWT verification failed');
      return null;
    }

    if (!isJwtPayloadLike(decoded)) {
      return null;
    }

    const payload: JWTPayload = decoded;
    if (!this.hasExpectedTokenUse(payload, ACCESS_TOKEN_USE)) {
      return null;
    }

    if (this.shouldEnforceStrictClaims() && !hasRequiredTemporalClaims(payload)) {
      return null;
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
      });

      if (!user || user.status !== 'active') {
        return null;
      }

      const org = await prisma.organization.findUnique({
        where: { id: payload.organizationId },
      });

      if (!org || org.status !== 'active') {
        return null;
      }

      const roles = await getUserRoles(user.id, user.organizationId);

      return {
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        roles,
        token_use: ACCESS_TOKEN_USE,
        jti: payload.jti,
      };
    } catch (error) {
      // Database errors MUST bubble up so middleware returns 500 (not 401).
      this.log.error({ error }, 'Failed to verify local token against database');
      throw error;
    }
  }

  private async verifyFederatedToken(token: string): Promise<JWTPayload | null> {
    const federation = config.security.federation;
    if (!federation.enabled) {
      return null;
    }

    let decoded: unknown = null;
    let validatedWithSharedSecret = false;
    try {
      decoded = await this.verifyFederatedTokenWithJwks(token);
      if (decoded === null && federation.allowSharedSecretFallback) {
        decoded = this.verifyFederatedTokenWithSharedSecret(token);
        validatedWithSharedSecret = decoded !== null;
      }
      if (decoded === null) {
        return null;
      }
    } catch (error) {
      this.log.debug({ error }, 'Federated JWT verification failed');
      return null;
    }

    // An ID token (or refresh/service token) is not an authorization to call this API, whichever
    // key signed it.
    const nonAccessKind = classifyNonAccessFederatedToken(decoded);
    if (nonAccessKind !== null) {
      this.log.debug({ kind: nonAccessKind }, 'Federated JWT rejected: not an access token');
      if (validatedWithSharedSecret) {
        this.recordSharedSecretFederation('rejected_token_kind', decoded);
      } else {
        this.recordJwksFederation('rejected_token_kind', decoded);
      }
      return null;
    }

    // The token type is never presumed for an asymmetrically signed token either: a token that does
    // not say it is an access token (an ID token without `nonce`, a refresh token issued without a
    // type) is not an authorization to call this API.
    if (
      !validatedWithSharedSecret &&
      federation.requireExplicitTokenType !== false &&
      !isExplicitFederatedAccessToken(decoded, this.readTokenHeaderTyp(token))
    ) {
      this.log.debug('Federated JWT rejected: token type not declared');
      this.recordJwksFederation('rejected_untyped', decoded);
      return null;
    }

    if (validatedWithSharedSecret) {
      if (!federation.sharedSecretLegacyProvisioning) {
        return this.resolveSharedSecretFederatedPrincipal(decoded);
      }
      this.recordSharedSecretFederation('accepted_legacy_provisioning', decoded);
    }

    const parsedPayload = parseFederatedTokenPayload(decoded, federation.audiences);
    if (!parsedPayload) {
      if (!validatedWithSharedSecret) {
        this.recordJwksFederation('rejected_claims', decoded);
      }
      return null;
    }

    const normalizedRoles = Array.from(
      new Set(parsedPayload.roles.map((role) => normalizeFederatedRole(role)))
    );
    const payload: FederatedTokenPayload = {
      ...parsedPayload,
      roles: normalizedRoles.length > 0 ? normalizedRoles : ['viewer'],
      token_use: parsedPayload.token_use ?? ACCESS_TOKEN_USE,
    };

    if (!this.hasExpectedTokenUse(payload, ACCESS_TOKEN_USE)) {
      return null;
    }

    if (this.shouldEnforceStrictClaims() && !hasRequiredFederatedTemporalClaims(payload)) {
      return null;
    }

    try {
      // WHY: Ensure federated identities are persisted locally so downstream
      // domain/services that rely on local User/Organization records remain compatible.
      await this.ensureFederatedPrincipal(payload);
      if (!validatedWithSharedSecret) {
        this.recordJwksFederation('accepted', decoded);
      }
      return payload;
    } catch (error) {
      this.log.warn(
        {
          error,
          userId: payload.userId,
          organizationId: payload.organizationId,
          email: payload.email,
        },
        'Federated JWT rejected during principal synchronization'
      );
      return null;
    }
  }

  private recordJwksFederation(outcome: AsymmetricFederationOutcome, decoded: unknown): void {
    recordAsymmetricFederationToken(
      outcome,
      isRecord(decoded) ? decoded.aud : undefined,
      config.security.federation.audiences
    );
  }

  private readTokenHeaderTyp(token: string): unknown {
    const complete = jwt.decode(token, { complete: true });
    return isRecord(complete) && isRecord(complete.header) ? complete.header.typ : undefined;
  }

  private recordSharedSecretFederation(
    outcome: SymmetricFederationOutcome,
    decoded: unknown
  ): void {
    recordSymmetricFederationToken(
      outcome,
      isRecord(decoded) ? decoded.aud : undefined,
      config.security.federation.audiences
    );
  }

  /**
   * Identity resolution for a token whose signature verified with the shared secret.
   *
   * Every verifier of that secret can also mint tokens with it, so nothing in such a token is
   * authoritative: it never creates a user or organization and never grants a role. It only
   * identifies a principal that already exists and is active, and the roles returned are the ones
   * stored in the database for that principal.
   */
  private async resolveSharedSecretFederatedPrincipal(
    decoded: unknown
  ): Promise<JWTPayload | null> {
    const federation = config.security.federation;
    const reject = (outcome: SymmetricFederationOutcome): null => {
      this.log.debug({ outcome }, 'Shared-secret federated JWT rejected');
      this.recordSharedSecretFederation(outcome, decoded);
      return null;
    };

    if (!isRecord(decoded)) {
      return reject('rejected_claims');
    }

    // The portal audience (and any other audience accepted for asymmetric tokens) is never valid
    // for a token that the secret holder, rather than the issuer's private key, vouches for.
    if (!federatedAudienceIncludes(decoded.aud, federation.audience)) {
      return reject('rejected_audience');
    }

    // The token type is never presumed on this path.
    if (decoded.token_use !== ACCESS_TOKEN_USE) {
      return reject('rejected_token_kind');
    }

    const claims = parseFederatedTokenPayload(decoded, federation.audiences);
    if (
      !claims ||
      !hasRequiredFederatedTemporalClaims(claims) ||
      !isUuidLike(claims.userId) ||
      !isUuidLike(claims.organizationId)
    ) {
      return reject('rejected_claims');
    }

    try {
      const user = await prisma.user.findUnique({ where: { id: claims.userId } });
      if (!user) {
        return reject('rejected_unknown_user');
      }
      if (user.status !== 'active') {
        return reject('rejected_inactive');
      }
      if (
        user.organizationId !== claims.organizationId ||
        user.email.toLowerCase() !== claims.email
      ) {
        return reject('rejected_identity_mismatch');
      }

      const org = await prisma.organization.findUnique({ where: { id: user.organizationId } });
      if (!org || org.status !== 'active') {
        return reject('rejected_inactive');
      }

      const roles = await getUserRoles(user.id, user.organizationId);
      this.recordSharedSecretFederation('accepted', decoded);

      return {
        userId: user.id,
        organizationId: user.organizationId,
        email: user.email,
        roles,
        token_use: ACCESS_TOKEN_USE,
        jti: claims.jti,
        iat: claims.iat,
        exp: claims.exp,
        nbf: claims.nbf,
      };
    } catch (error) {
      // Database errors MUST bubble up so middleware returns 500 (not 401), as for local tokens.
      this.log.error({ error }, 'Failed to resolve shared-secret federated token against database');
      throw error;
    }
  }

  private async ensureFederatedPrincipal(payload: FederatedTokenPayload): Promise<void> {
    if (!isUuidLike(payload.userId) || !isUuidLike(payload.organizationId)) {
      throw new Error('federated_invalid_uuid_claims');
    }

    const federation = config.security.federation;
    const org = await prisma.organization.findUnique({
      where: { id: payload.organizationId },
    });

    if (!org) {
      if (!federation.autoProvisionOrganizations) {
        throw new Error('federated_organization_not_found');
      }

      // SECURITY/BILLING (fail-closed default, cross-repo quota/plan follow-up):
      // this JIT-provisions an Organization for a `tenant_id` `ci` has never
      // seen before, sight-unseen -- `id` has no concept of tier/plan/
      // subscription of its own (confirmed: `id`'s Account.plan defaults to
      // 'basic' and is never synced to billing/ci), so nothing upstream of
      // this call ever asserts what tier this organization should actually
      // be on. This used to hardcode 'enterprise' -- the single MOST
      // permissive tier in TIER_CONFIGS -- for every brand-new org reaching
      // `ci` this way, which is the opposite of fail-closed: an org that
      // exists only because a federated JWT happened to name an unfamiliar
      // organizationId got the highest rate limits/features by default,
      // with no billing relationship backing that. Default to 'free' instead
      // -- same fail-closed posture as `billing`'s own sandbox/free fallback
      // (services/usage_service.py) for a tenant with no real Subscription.
      // If this organization does have a real paid plan, that must come from
      // an actual billing-resolved entitlement (resolveEffectiveTierConfig /
      // getTenantEntitlements), not be assumed here at first-sight.
      await prisma.organization.create({
        data: {
          id: payload.organizationId,
          name: `Federated Organization ${payload.organizationId.slice(0, 8)}`,
          tier: 'free',
          status: 'active',
          settings: {
            identityProvider: 'ailin-accounts',
            provisioningSource: 'federated-token',
          },
        },
      });
    } else if (org.status !== 'active') {
      throw new Error('federated_organization_inactive');
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
    });

    if (user) {
      if (user.status !== 'active') {
        throw new Error('federated_user_inactive');
      }
      if (user.organizationId !== payload.organizationId) {
        throw new Error('federated_user_org_mismatch');
      }
      if (user.email.toLowerCase() !== payload.email) {
        throw new Error('federated_user_email_mismatch');
      }
      await this.syncFederatedRoles(user.id, payload.organizationId, payload.roles);
      return;
    }

    const emailCollision = await prisma.user.findUnique({
      where: { email: payload.email },
    });
    if (emailCollision) {
      throw new Error('federated_email_collision');
    }

    if (!federation.autoProvisionUsers) {
      throw new Error('federated_user_not_found');
    }

    const passwordHash = await bcrypt.hash(`federated-${nanoid(48)}`, SALT_ROUNDS);
    // SECURITY (rbac-silent-role-downgrade): do NOT populate the declared
    // `users.role` column from the incoming claim. It is not normalized on the
    // on-behalf path, it would be written BEFORE the authoritative grant
    // exists, and the two writes are not in one transaction — so a failed role
    // sync used to leave a row declaring a privilege that nothing backs. Let
    // the column default (`viewer`), then let assignRoleToUser →
    // updatePrimaryRole set it from the grant that actually succeeded.
    await prisma.user.create({
      data: {
        id: payload.userId,
        email: payload.email,
        name: payload.email.split('@')[0] || 'Federated User',
        passwordHash,
        organizationId: payload.organizationId,
        status: 'active',
      },
    });
    await this.syncFederatedRoles(payload.userId, payload.organizationId, payload.roles);
  }

  /**
   * Public, on-behalf provisioning for the trusted internal (`/v1/internal/*`)
   * surface. Unlike the federated user-JWT path (verifyFederatedToken →
   * ensureFederatedPrincipal), the service-token middleware authenticates a
   * first-party M2M client and resolves the acting user from a header without
   * ever running principal synchronization — so a user who only ever reaches
   * ci through the on-behalf BFF is never materialized (→ 409
   * acting_user_not_provisioned). This reuses the EXACT ensureFederatedPrincipal
   * logic (org/user creation, status/email/org invariants, auto-provision flags,
   * role sync) so both entrypoints share one provisioning path and the
   * invariants `User.id == id-sub` / `organizationId == id-tenant_id` hold
   * identically. email/tenant are asserted by the trusted BFF; the service
   * token is the trust boundary (see internal-service-auth-middleware.ts).
   */
  public async ensureProvisionedOnBehalf(input: {
    userId: string;
    organizationId: string;
    email: string;
  }): Promise<void> {
    // SECURITY (rbac-silent-role-downgrade): this deliberately accepts NO
    // `roles`. The trusted-BFF headers carry an identity (`x-acting-user`,
    // `x-acting-user-email`, `x-acting-user-tenant`) and nothing else; a `roles`
    // parameter here was a latent footgun — a future BFF change that forwarded a
    // roles header would additively grant that role with no further gate. The
    // acting user gets the configured baseline via syncFederatedRoles' fallback,
    // and any real authority is granted deliberately in ci.
    await this.ensureFederatedPrincipal({
      userId: input.userId,
      organizationId: input.organizationId,
      email: input.email.trim().toLowerCase(),
      roles: [],
    });
  }

  /**
   * Mirror the identity provider's role assertion into local grants.
   *
   * ADDITIVE BY DESIGN, and that has a consequence worth stating plainly: for a
   * federated principal the IdP is authoritative, so a LOCAL demotion (an admin
   * calling `PUT /v1/users/:id`, or `rbac:grant-owner --revoke-owner-from`) is
   * NOT durable — the next federated token verification re-asserts whatever the
   * IdP still claims and re-grants it. Demote such a principal at the identity
   * provider. Reconciling removals here would require provenance on
   * `user_roles` that the schema does not carry, and doing it naively would let
   * a federated login silently wipe grants made deliberately inside ci.
   *
   * `owner` is never granted from a claim (no `allowOwner`) — an IdP asserting
   * "owner" is an identity assertion, not an authority assertion.
   */
  private async syncFederatedRoles(
    userId: string,
    organizationId: string,
    roles: string[]
  ): Promise<void> {
    const normalizedRoles = Array.from(new Set(roles.map((role) => normalizeFederatedRole(role))));
    let assignedRoles = 0;

    for (const role of normalizedRoles) {
      try {
        // No `allowOwner`: an identity provider asserting "owner" is an
        // identity assertion, not an authority assertion. Owner is granted only
        // by an operator (`pnpm run rbac:grant-owner`) or by a verified owner
        // through `authorizeRoleChange`, so a federated `owner` claim is
        // refused here by design.
        await assignRoleToUser(userId, organizationId, role);
        assignedRoles += 1;
      } catch (error) {
        this.log.warn({ error, userId, organizationId, role }, 'Failed to assign federated role');
      }
    }

    if (assignedRoles > 0) {
      return;
    }

    try {
      // Explicit, named baseline grant — the read path never does this
      // implicitly any more, so provisioning must do it here.
      this.log.warn(
        { userId, organizationId, defaultRole: config.security.rbac.defaultRole },
        'No federated role assigned; provisioning principal with the configured default role'
      );
      await ensureBaselineRole(userId, organizationId, 'federated-provisioning:default');
    } catch (error) {
      this.log.error(
        { error, userId, organizationId, defaultRole: config.security.rbac.defaultRole },
        'Failed to assign fallback federated role'
      );
      throw error;
    }
  }

  /**
   * Verify API key
   */
  async verifyApiKey(apiKey: string): Promise<JWTPayload | null> {
    try {
      // Use quickHash for efficient lookup (same as api-key-rotation service)
      const { quickHash } = await import('@/services/api-key-rotation.js');
      const keyQuickHash = quickHash(apiKey);
      const keyPrefix = apiKey.substring(0, 15);

      const keys = await prisma.apiKey.findMany({
        where: {
          status: 'active',
          OR: [{ quickHash: keyQuickHash }, { keyPrefix }],
        },
        include: {
          user: true,
        },
      });

      for (const key of keys) {
        const isValid = await bcrypt.compare(apiKey, key.keyHash);
        if (isValid) {
          // Scale-to-100k Phase 4 (issue #149): lastUsedAt is a
          // display/analytics field, not something that needs per-request
          // precision. Writing it on EVERY authenticated request made
          // api_keys a hot-row contention point at scale
          // (docs/audit/15-capacity-100k-assessment.md, Postgres axis).
          // Debounce — skip the write entirely if this key was already
          // marked used within API_KEY_LAST_USED_DEBOUNCE_MS — cuts write
          // volume on a hot key from ~1/request to ~1/debounce-window.
          // Still awaited (not fire-and-forget): callers may rely on
          // lastUsedAt being persisted by the time verifyApiKey resolves.
          const debounceMs = Number(process.env.API_KEY_LAST_USED_DEBOUNCE_MS) || 60_000;
          const staleEnough = !key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > debounceMs;
          if (staleEnough) {
            await prisma.apiKey.update({
              where: { id: key.id },
              data: { lastUsedAt: new Date() },
            });
          }

          // Effective roles are EXACTLY the `user_roles` grants — the same rule
          // the global apiKeyAuthMiddleware applies, so the two entrypoints can
          // never disagree about what a key is allowed to do.
          //
          // Removed here, deliberately:
          //   - the `api_keys.metadata.roles` "snapshot". It was described as a
          //     security feature ("a key must not gain power when its user is
          //     promoted") but the primary request path never consulted it, so
          //     the promise was not kept anywhere — and where it WAS consulted
          //     it was strictly more dangerous: a frozen snapshot keeps granting
          //     a role after the user has been demoted.
          //   - the metadata BACKFILL, which was a write on the auth path.
          //   - synthesizing `config.security.rbac.defaultRole` for a principal
          //     with no grants. The middleware resolves such a principal to [],
          //     and inventing a role here would just be a second, quieter place
          //     where authority appears without a grant behind it.
          //
          // An API key's roles therefore track the user's CURRENT grants, with
          // the cache TTL as the lag bound. That is a real property with a real
          // consequence — promoting a user promotes their existing keys — which
          // is why `rbac:grant-owner` now refuses to grant an elevating role
          // while active keys exist unless the operator decides explicitly.
          let roles: string[] = [];
          try {
            roles = await getUserRoles(key.userId, key.organizationId);
            if (roles.length === 0) {
              this.log.warn(
                {
                  userId: key.userId,
                  organizationId: key.organizationId,
                  apiKeyId: key.id,
                },
                'API key principal has no RBAC role assignments; resolving as unprivileged (fail-closed)'
              );
            }
          } catch (error: unknown) {
            // A failed lookup is not an authorization. Fail closed — never fall
            // back to `users.role`, which is a declared hint and not a grant.
            const errorMessage = error instanceof Error ? error.message : String(error);
            this.log.warn(
              {
                error: errorMessage,
                userId: key.userId,
                organizationId: key.organizationId,
              },
              'Failed to resolve API key roles; resolving as unprivileged (fail-closed)'
            );
            roles = [];
          }

          return {
            userId: key.userId,
            organizationId: key.organizationId,
            email: key.user.email,
            roles,
            apiKeyId: key.id,
            apiKeyPermissions:
              key.permissions && typeof key.permissions === 'object'
                ? (key.permissions as Record<string, unknown>)
                : null,
          };
        }
      }

      return null;
    } catch (error) {
      this.log.error({ error }, 'Failed to verify API key');
      // Don't throw - return null to allow middleware to return 401 instead of 500
      // This ensures authentication failures return 401 (Unauthorized) instead of 500 (Internal Server Error)
      return null;
    }
  }

  /**
   * Revoke API key
   */
  async revokeApiKey(keyId: string, userId: string): Promise<boolean> {
    try {
      const key = await prisma.apiKey.findUnique({
        where: { id: keyId },
      });

      if (!key || key.userId !== userId) {
        return false;
      }

      await prisma.apiKey.update({
        where: { id: keyId },
        data: { status: 'revoked' },
      });
      // Best-effort: shrink the auth-cache staleness window below its TTL bound.
      // Dynamic import avoids a circular import (that middleware imports this service).
      const { invalidateApiKeyAuthCache } =
        await import('@/api/middleware/api-key-auth-middleware');
      invalidateApiKeyAuthCache(key.quickHash);

      return true;
    } catch (error) {
      this.log.error({ error }, 'Failed to revoke API key');
      return false;
    }
  }

  /**
   * Generate JWT tokens
   * SECURITY: Includes iss, aud, nbf, and jti (JWT ID) for validation and revocation
   * - issuer/audience: loaded from central typed config
   * - token_use: explicit claim separation between access and refresh tokens
   * - notBefore: current time (prevents replay with future-dated tokens)
   * - jti: unique token id per token (enables per-token revocation and replay detection)
   */
  async generateTokens(
    payload: {
      userId: string;
      organizationId: string;
      email: string;
      roles: string[];
    },
    session?: { sid: string; refreshJti: string }
  ): Promise<{ accessToken: string; refreshToken: string; expiresIn: string }> {
    const signingAlgorithm = config.security.jwtAlgorithms[0] as Algorithm;
    const baseSignOptions = {
      issuer: config.security.jwtIssuer,
      audience: config.security.jwtAudience,
      algorithm: signingAlgorithm,
      notBefore: 0,
    };
    const accessTokenOptions = {
      ...baseSignOptions,
      expiresIn: config.security.jwtExpiresIn,
    };

    const refreshTokenOptions = {
      ...baseSignOptions,
      expiresIn: config.security.jwtRefreshExpiresIn,
    };

    // Every login starts a session (refresh-token family); a refresh continues it. Both tokens
    // carry its id, so logout and refresh-token reuse can revoke the whole family.
    const sid = session?.sid ?? newSessionId();
    const refreshJti = session?.refreshJti ?? `rt_${nanoid(24)}`;
    const accessPayload = {
      ...payload,
      jti: `at_${nanoid(24)}`,
      sid,
      token_use: ACCESS_TOKEN_USE,
    };
    const refreshPayload = { ...payload, jti: refreshJti, sid, token_use: REFRESH_TOKEN_USE };

    const accessToken = jwt.sign(
      accessPayload,
      config.security.jwtSecret as Secret,
      accessTokenOptions as SignOptions
    );
    const refreshToken = jwt.sign(
      refreshPayload,
      config.security.jwtSecret as Secret,
      refreshTokenOptions as SignOptions
    );

    if (!session) {
      try {
        await startSession({
          sid,
          userId: payload.userId,
          refreshJti,
          ttlSeconds: tokenLifetimeSeconds(refreshToken),
        });
      } catch (error) {
        // Login still succeeds: the access token works, and the refresh token simply cannot be
        // exchanged (its family is unknown), which fails closed.
        this.log.error(
          { error: error instanceof Error ? error.message : String(error), userId: payload.userId },
          'Could not register the session; its refresh token will not be accepted'
        );
      }
    }

    return {
      accessToken,
      refreshToken,
      expiresIn: config.security.jwtExpiresIn,
    };
  }

  /**
   * End a session: the presented access token, every token of its session (refresh family) and,
   * when given, the refresh token's family. Returns false when the revocation store is down, so the
   * caller can report that the logout did not take effect.
   */
  async logout(accessToken: string, refreshToken?: string | null): Promise<boolean> {
    const refreshTtl = this.refreshLifetimeSeconds();
    const sessions = new Set<string>();
    const legacyRefreshJtis: Array<{ jti: string; ttl: number }> = [];

    const access = jwt.decode(accessToken);
    if (isRecord(access) && typeof access.sid === 'string') {
      sessions.add(access.sid);
    }

    if (refreshToken) {
      try {
        const decoded = jwt.verify(
          refreshToken,
          config.security.jwtSecret,
          this.getLocalJwtVerifyOptions()
        );
        if (isJwtPayloadLike(decoded) && decoded.token_use === REFRESH_TOKEN_USE) {
          if (decoded.sid) {
            sessions.add(decoded.sid);
          } else if (decoded.jti) {
            legacyRefreshJtis.push({ jti: decoded.jti, ttl: tokenLifetimeSeconds(refreshToken) });
          }
        }
      } catch {
        // An invalid refresh token cannot be used anyway; the access token is still revoked.
      }
    }

    try {
      await revokeTokenHash(hashToken(accessToken), remainingLifetimeSeconds(accessToken));
      for (const sid of sessions) {
        await revokeSession(sid, refreshTtl);
      }
      for (const { jti, ttl } of legacyRefreshJtis) {
        await consumeLegacyRefresh(jti, ttl);
      }
      return true;
    } catch (error) {
      this.log.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Logout could not reach the revocation store'
      );
      return false;
    }
  }

  /** Lifetime of a refresh token issued now, in seconds (from JWT_REFRESH_EXPIRES_IN). */
  private refreshLifetimeSeconds(): number {
    const probe = jwt.sign({ p: 1 }, 'lifetime-probe', {
      expiresIn: config.security.jwtRefreshExpiresIn,
    } as SignOptions);
    return tokenLifetimeSeconds(probe);
  }

  /**
   * Generate a short-lived internal access token (server-side use only).
   *
   * Used by the realtime WebSocket handler to authenticate internal HTTP
   * loopback calls (AilinRealtimeClient → /v1/chat/completions) on behalf of
   * a session-token-authenticated connection. This lets the WebSocket layer
   * operate without ever persisting or re-exposing the caller's long-lived
   * credential. The token must never be returned to a client.
   */
  async generateEphemeralAccessToken(
    payload: { userId: string; organizationId: string; email: string; roles: string[] },
    ttlSeconds = 300
  ): Promise<string> {
    const signingAlgorithm = config.security.jwtAlgorithms[0] as Algorithm;
    const signOptions = {
      issuer: config.security.jwtIssuer,
      audience: config.security.jwtAudience,
      algorithm: signingAlgorithm,
      notBefore: 0,
      expiresIn: ttlSeconds,
    };
    return jwt.sign(
      { ...payload, jti: `at_${nanoid(24)}`, token_use: ACCESS_TOKEN_USE },
      config.security.jwtSecret as Secret,
      signOptions as SignOptions
    );
  }

  /**
   * Build success result
   */
  private buildSuccessResult(
    user: { id: string; email: string; name: string; organizationId: string; roles: string[] },
    tokens: { accessToken: string; refreshToken: string; expiresIn: string },
    loginMode: AuthMode
  ): AuthResult {
    return {
      success: true,
      loginMode,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId: user.organizationId,
        roles: user.roles,
      },
      tokens,
    };
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshToken(refreshToken: string): Promise<AuthResult> {
    const invalidToken = async (): Promise<AuthResult> => {
      const authSettings = await this.resolveAuthSettings();
      return {
        success: false,
        loginMode: authSettings.mode,
        error: 'Invalid or expired refresh token',
      };
    };

    try {
      const decoded = jwt.verify(
        refreshToken,
        config.security.jwtSecret,
        this.getLocalJwtVerifyOptions()
      );

      if (!isJwtPayloadLike(decoded)) {
        return invalidToken();
      }

      const payload: JWTPayload = decoded;
      if (!this.hasExpectedTokenUse(payload, REFRESH_TOKEN_USE)) {
        return invalidToken();
      }

      if (this.shouldEnforceStrictClaims() && !hasRequiredTemporalClaims(payload)) {
        return invalidToken();
      }

      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
      });

      if (!user || user.status !== 'active') {
        return invalidToken();
      }

      const org = await prisma.organization.findUnique({
        where: { id: payload.organizationId },
      });

      if (!org || org.status !== 'active') {
        return invalidToken();
      }

      // Rotation: each refresh token is single-use. Presenting one that was already exchanged is
      // a replay (a stolen copy or a stolen original), so the whole session is revoked.
      const session = await this.rotateRefreshSession(payload, refreshToken);
      if (!session) {
        return invalidToken();
      }

      const roles = await getUserRoles(user.id, user.organizationId);
      const tokens = await this.generateTokens(
        {
          userId: user.id,
          organizationId: user.organizationId,
          email: user.email,
          roles,
        },
        session
      );

      const authSettings = await this.resolveAuthSettings(user.organizationId);
      const authUser = {
        id: user.id,
        email: user.email,
        name: user.name,
        organizationId: user.organizationId,
        roles,
      };

      return this.buildSuccessResult(authUser, tokens, authSettings.mode);
    } catch (error) {
      this.log.debug({ error }, 'Refresh token verification failed');
      return invalidToken();
    }
  }

  /**
   * Advance the refresh-token family of `payload`, or refuse. Returns the session the new pair
   * belongs to, or null when the refresh token must not be exchanged (reused, revoked, unknown,
   * issued before a password change, or the store is unreachable: fail closed).
   */
  private async rotateRefreshSession(
    payload: JWTPayload,
    refreshToken: string
  ): Promise<{ sid: string; refreshJti: string } | null> {
    const nextJti = `rt_${nanoid(24)}`;
    try {
      if (
        await isTokenRevoked({
          token: refreshToken,
          jti: payload.jti,
          sid: payload.sid,
          userId: payload.userId,
          issuedAt: payload.iat,
        })
      ) {
        return null;
      }

      if (payload.sid) {
        if (!payload.jti) {
          return null;
        }
        const outcome = await rotateRefresh({
          sid: payload.sid,
          presentedJti: payload.jti,
          nextJti,
          ttlSeconds: this.refreshLifetimeSeconds(),
        });
        if (outcome === 'reused') {
          this.log.warn(
            { userId: payload.userId, sid: payload.sid },
            'Refresh token reuse detected; session revoked'
          );
          await recordSecurityEvent({
            eventType: 'auth.refresh_token.reuse',
            severity: 'warning',
            message: 'A refresh token was presented after it had been exchanged; session revoked',
            userId: payload.userId,
            organizationId: payload.organizationId,
            metadata: { sid: payload.sid },
          }).catch(() => undefined);
        }
        return outcome === 'rotated' ? { sid: payload.sid, refreshJti: nextJti } : null;
      }

      // Issued before sessions existed: single use, then it joins a new session.
      if (!acceptLegacyRefreshTokens() || !payload.jti) {
        return null;
      }
      if (!(await consumeLegacyRefresh(payload.jti, tokenLifetimeSeconds(refreshToken)))) {
        return null;
      }
      const sid = newSessionId();
      await startSession({
        sid,
        userId: payload.userId,
        refreshJti: nextJti,
        ttlSeconds: this.refreshLifetimeSeconds(),
      });
      return { sid, refreshJti: nextJti };
    } catch (error) {
      if (error instanceof RevocationStoreUnavailableError) {
        this.log.warn({ error: error.message }, 'Refresh refused: revocation store unavailable');
        return null;
      }
      throw error;
    }
  }

  /**
   * Generate API key for user.
   *
   * `expiresAt` is optional: omitting it produces a non-expiring key (matching
   * GitHub's "no expiration" classic-PAT path). The DB column is nullable.
   * Caller is responsible for surface-level validation (date is in the future,
   * within max-allowed window for the org's policy, etc.) — this method only
   * forwards the value.
   */
  async generateApiKey(
    userId: string,
    name: string,
    expiresAt?: Date | null
  ): Promise<string | null> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        this.log.error({ userId }, 'User not found for API key generation');
        return null;
      }

      const { createApiKey } = await import('@/services/api-key-rotation.js');
      const { apiKey, plainKey } = await createApiKey({
        userId: user.id,
        organizationId: user.organizationId,
        name,
        ...(expiresAt ? { expiresAt } : {}),
      });

      this.log.info(
        { apiKeyId: apiKey.id, userId: user.id, expiresAt: expiresAt?.toISOString() ?? null },
        'API key generated'
      );
      return plainKey;
    } catch (error) {
      this.log.error({ error, userId }, 'Failed to generate API key');
      return null;
    }
  }

  /**
   * Change user password
   */
  async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<boolean> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
      });

      if (!user) {
        this.log.error({ userId }, 'User not found for password change');
        return false;
      }

      const isValidPassword = await bcrypt.compare(oldPassword, user.passwordHash);
      if (!isValidPassword) {
        this.log.warn({ userId }, 'Invalid old password provided');
        return false;
      }

      const newPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
      await prisma.user.update({
        where: { id: userId },
        data: { passwordHash: newPasswordHash },
      });

      // A password change ends every session issued before it (including a stolen one).
      try {
        await revokeUserTokensIssuedBefore(
          user.id,
          Math.floor(Date.now() / 1000),
          this.refreshLifetimeSeconds()
        );
      } catch (error) {
        this.log.error(
          { error: error instanceof Error ? error.message : String(error), userId: user.id },
          'Password changed but existing sessions could not be revoked (revocation store down)'
        );
      }

      await recordSecurityEvent({
        eventType: 'password_changed',
        severity: 'info',
        message: 'User password changed',
        userId: user.id,
        organizationId: user.organizationId,
      });

      this.log.info({ userId: user.id }, 'Password changed successfully');
      return true;
    } catch (error) {
      this.log.error({ error, userId }, 'Failed to change password');
      return false;
    }
  }

  /**
   * Resolve auth settings for organization
   */
  private async resolveAuthSettings(
    organizationId?: string
  ): Promise<{ mode: AuthMode; allowPasswordFallback: boolean }> {
    if (!organizationId) {
      return {
        mode: config.auth.defaultMode,
        allowPasswordFallback: config.auth.allowPasswordFallback,
      };
    }

    try {
      const settings = await organizationSettingsService.getSettings(organizationId);
      const authMode = (settings.auth?.defaultMode as AuthMode) || config.auth.defaultMode;
      const allowPasswordFallback =
        settings.auth?.allowPasswordFallback ?? config.auth.allowPasswordFallback;
      return { mode: authMode, allowPasswordFallback };
    } catch (error) {
      this.log.debug({ error, organizationId }, 'Failed to resolve auth settings, using default');
      return {
        mode: config.auth.defaultMode,
        allowPasswordFallback: config.auth.allowPasswordFallback,
      };
    }
  }
}

let authServiceInstance: AuthService | null = null;

export function getAuthService(): AuthService {
  // In tests, avoid leaking spies/mocks/state across suites by returning
  // a fresh service instance for each call.
  if (process.env.NODE_ENV === 'test') {
    return new AuthService();
  }

  if (!authServiceInstance) {
    authServiceInstance = new AuthService();
  }
  return authServiceInstance;
}
