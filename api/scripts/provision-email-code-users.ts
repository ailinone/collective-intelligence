// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Provision organizations and users with email-code authentication enforced.
 *
 * Usage:
 *   pnpm tsx scripts/provision-email-code-users.ts ./path/to/setup-organizations.json
 *
 * The JSON file must follow the structure documented in
 * `scripts/setup-organizations.template.json`. Each organization entry is
 * processed in order:
 *   1. Organization is created (or updated) with tier = enterprise
 *   2. Organization auth settings -> defaultMode=email_code, allowPasswordFallback=false
 *   3. User owner is registered (or fetched) and assigned owner role
 *   4. Enterprise subscription is created if missing
 *   5. API key is generated, with an expiry (PROVISION_API_KEY_TTL_DAYS, default 30)
 *
 * No session tokens are minted here: the owner signs in by e-mail code. The
 * owner password (random unless given in the file) is never output, since
 * password login is disabled for these organizations.
 *
 * Output: API keys are written only to the file named by
 * CREDENTIALS_OUTPUT_FILE (absolute path, mode 0600, never overwritten); stdout
 * carries identifiers only. Move the file content to the secret manager
 * immediately and delete the file.
 */

import 'reflect-metadata';
import 'dotenv/config';

import { randomBytes } from 'crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

import { initializeDIContainer } from '@/di/container';
import { syncDefaultRoles } from '@/services/rbac-sync-service';
import { assignRoleToUser, getUserRoles } from '@/services/rbac-service';
import {
  listSubscriptions,
  createSubscription,
} from '@/services/billing-service';
import {
  organizationSettingsService,
} from '@/services/organization-settings-service';
import {
  createApiKey,
  type ApiKeyGenerationOptions,
} from '@/services/api-key-rotation';
import {
  ensureOrganizationByName,
  ensureUserInOrganization,
} from './lib/provision-principal';
import { requireCredentialOutputPath, writeCredentialFile } from './lib/provisioning-secrets';

interface OrganizationConfig {
  name: string;
  ownerEmail: string;
  ownerName: string;
  ownerPassword?: string;
  tier: 'enterprise';
  trialDays?: number;
  apiKeyName?: string;
}

interface SetupFile {
  apiUrl?: string;
  organizations: OrganizationConfig[];
}

interface ProvisionResult {
  organizationId: string;
  organizationName: string;
  userId: string;
  email: string;
  loginMode: 'email_code';
  roles: string[];
  apiKey: string;
  apiKeyExpiresAt: string;
}

const API_KEY_TTL_DAYS = Number.parseInt(process.env.PROVISION_API_KEY_TTL_DAYS ?? '', 10) || 30;

const prisma = new PrismaClient();

function randomPassword(): string {
  return randomBytes(24).toString('base64url');
}

async function loadConfig(pathArg: string): Promise<SetupFile> {
  const filePath = resolve(process.cwd(), pathArg);
  const raw = await readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as SetupFile;

  if (!parsed.organizations || parsed.organizations.length === 0) {
    throw new Error('Configuration file must include at least one organization');
  }

  return parsed;
}

async function ensureOrganization(
  configEntry: OrganizationConfig
): Promise<{ id: string; name: string }> {
  const org = await ensureOrganizationByName(configEntry.name, configEntry.tier);
  return { id: org.id, name: org.name };
}

async function ensureEmailCodeAuth(organizationId: string): Promise<void> {
  await organizationSettingsService.updateSettings(organizationId, {
    auth: {
      defaultMode: 'email_code',
      allowPasswordFallback: false,
    },
  });
}

async function ensureEnterpriseSubscription(
  organizationId: string,
  trialDays?: number
): Promise<void> {
  const subscriptions = await listSubscriptions(organizationId);
  const hasActiveEnterprise = subscriptions.some(
    (subscription) =>
      subscription.plan === 'enterprise' && subscription.status === 'active'
  );

  if (hasActiveEnterprise) {
    return;
  }

  await createSubscription({
    organizationId,
    plan: 'enterprise',
    billingCycle: 'monthly',
    amount: 0,
    currency: 'USD',
    trialDays,
    metadata: {
      source: 'provision-script',
      createdAt: new Date().toISOString(),
    },
  });
}

/**
 * Provision the organization's owner account DIRECTLY.
 *
 * This used to go through `RegisterUserHandler`, i.e. through the anonymous
 * `POST /v1/auth/register` code path, naming an organization this very script
 * had just created. That only worked while anonymous registration was allowed
 * to join an existing tenant — which is precisely the hole that had to be
 * closed. An operator script provisions directly and grants authority
 * explicitly (step 4 below).
 */
async function ensureUser(
  org: { id: string; name: string },
  configEntry: OrganizationConfig
): Promise<{ userId: string }> {
  const password = configEntry.ownerPassword ?? randomPassword();
  const result = await ensureUserInOrganization({
    email: configEntry.ownerEmail,
    name: configEntry.ownerName,
    password,
    organizationId: org.id,
  });

  return { userId: result.userId };
}

async function createApiKeyForUser(
  userId: string,
  organizationId: string,
  apiKeyName: string,
  expiresAt: Date
): Promise<string> {
  const options: ApiKeyGenerationOptions = {
    userId,
    organizationId,
    name: apiKeyName,
    expiresAt,
  };
  const { plainKey } = await createApiKey(options);
  return plainKey;
}

async function provisionOrganization(
  configEntry: OrganizationConfig
): Promise<ProvisionResult> {
  // 1. Organization
  const organization = await ensureOrganization(configEntry);

  // 2. Auth settings
  await ensureEmailCodeAuth(organization.id);

  // 3. User
  const { userId } = await ensureUser(organization, configEntry);

  // 4. Assign owner role
  // Operator-run provisioning script: explicit, deliberate owner grant.
  const roles = await assignRoleToUser(userId, organization.id, 'owner', {
    allowOwner: true,
    assignedBy: 'script:provision-email-code-users',
  });

  // 5. Subscription
  await ensureEnterpriseSubscription(organization.id, configEntry.trialDays);

  // 6. API key
  const apiKeyName =
    configEntry.apiKeyName ?? `${configEntry.name} Root Key`;
  const apiKeyExpiresAt = new Date(Date.now() + API_KEY_TTL_DAYS * 24 * 60 * 60 * 1000);
  const apiKey = await createApiKeyForUser(
    userId,
    organization.id,
    apiKeyName,
    apiKeyExpiresAt
  );

  return {
    organizationId: organization.id,
    organizationName: organization.name,
    userId,
    email: configEntry.ownerEmail,
    loginMode: 'email_code',
    roles,
    apiKey,
    apiKeyExpiresAt: apiKeyExpiresAt.toISOString(),
  };
}

async function main(): Promise<void> {
  const configPathArg = process.argv[2];
  if (!configPathArg) {
    console.error(
      'Missing configuration file path. Usage: pnpm tsx scripts/provision-email-code-users.ts ./path/to/setup-organizations.json'
    );
    process.exit(1);
  }

  try {
    requireCredentialOutputPath(process.env);
    const setup = await loadConfig(configPathArg);

    initializeDIContainer();
    await prisma.$connect();
    await syncDefaultRoles();

    const results: Record<string, ProvisionResult> = {};

    for (const orgConfig of setup.organizations) {
      const result = await provisionOrganization(orgConfig);

      // Refresh cached roles to ensure future requests see fresh data
      await getUserRoles(result.userId, result.organizationId);

      results[orgConfig.ownerEmail.toLowerCase()] = result;
    }

    const credentialsFile = writeCredentialFile(process.env, results);
    console.log('========================================');
    console.log('Provisioning completed successfully.');
    for (const [email, result] of Object.entries(results)) {
      console.log(`${email}: organization ${result.organizationId}, user ${result.userId}`);
    }
    console.log(`API keys written to ${credentialsFile} (mode 0600).`);
    console.log('Move them to the secret manager now and delete the file.');
    console.log('========================================');
  } catch (error) {
    console.error('Provisioning failed:', error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main();
}


