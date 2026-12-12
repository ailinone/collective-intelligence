// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Creates a short-lived bootstrap API key for calling admin/discovery
 * endpoints locally.
 *
 * Required env:
 *   BOOTSTRAP_USER_ID, BOOTSTRAP_ORG_ID  principal that owns the key
 *   CREDENTIALS_OUTPUT_FILE              absolute path; the plaintext key is
 *                                        written there as JSON (mode 0600)
 *   PROVISION_TARGET_ENV=development
 * Optional env:
 *   HCRA_BOOTSTRAP_TTL_HOURS             key lifetime (default 24)
 *
 * Refuses production databases (NODE_ENV=production or PROVISION_TARGET_ENV
 * other than "development"). Revoke the key once the rollout check is done.
 */
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import { prisma } from '../src/database/client';
import {
  ProvisioningConfigError,
  assertProvisioningTarget,
  requireCredentialOutputPath,
  writeCredentialFile,
} from './lib/provisioning-secrets';

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new ProvisioningConfigError(`${name} is required.`);
  }
  return value;
}

async function main(): Promise<void> {
  const target = assertProvisioningTarget(process.env);
  if (target.production) {
    throw new ProvisioningConfigError('Bootstrap keys are for development databases only.');
  }
  const userId = requireEnv('BOOTSTRAP_USER_ID');
  const organizationId = requireEnv('BOOTSTRAP_ORG_ID');
  requireCredentialOutputPath(process.env);
  const ttlHours = Number.parseInt(process.env.HCRA_BOOTSTRAP_TTL_HOURS ?? '', 10) || 24;

  const plaintext = `ai1sk_${randomBytes(24).toString('base64url')}`;
  const keyHash = await bcrypt.hash(plaintext, 10);
  const quickHash = createHash('sha256').update(plaintext).digest('hex');
  const keyPrefix = plaintext.slice(0, 16);

  const row = await prisma.apiKey.create({
    data: {
      name: 'HCRA Rollout Bootstrap',
      keyHash,
      quickHash,
      keyPrefix,
      userId,
      organizationId,
      status: 'active',
      expiresAt: new Date(Date.now() + ttlHours * 60 * 60 * 1000),
      permissions: { admin: true, discovery: true },
      metadata: { createdBy: 'hcra-create-bootstrap-key.ts', purpose: 'rollout-validation' },
    },
    select: { id: true, keyPrefix: true, createdAt: true, expiresAt: true },
  });

  const file = writeCredentialFile(process.env, { id: row.id, apiKey: plaintext });
  console.log('[OK] api_key created');
  console.log(`     id          = ${row.id}`);
  console.log(`     key_prefix  = ${row.keyPrefix}`);
  console.log(`     created_at  = ${row.createdAt.toISOString()}`);
  console.log(`     expires_at  = ${row.expiresAt?.toISOString() ?? 'n/a'}`);
  console.log(`     plaintext   = written to ${file} (mode 0600)`);
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error('[FAIL]', err instanceof ProvisioningConfigError ? err.message : err);
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
