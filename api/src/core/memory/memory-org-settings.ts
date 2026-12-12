// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Organization opt-out for automatic memory: `settings.memory.enabled`
 * (tenant-writable through PATCH /v1/organization/settings). Memory is on
 * unless the organization set it to false. Cached for 60 s per organization;
 * a failed read counts as opted out (no memory rather than a guess).
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';

const log = logger.child({ component: 'memory-org-settings' });
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { enabled: boolean; expiresAt: number }>();

export function parseOrganizationMemoryEnabled(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return true;
  const memory = (settings as Record<string, unknown>).memory;
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) return true;
  return (memory as Record<string, unknown>).enabled !== false;
}

export async function isMemoryEnabledForOrganization(organizationId: string): Promise<boolean> {
  if (!organizationId) return false;
  const now = Date.now();
  const cached = cache.get(organizationId);
  if (cached && cached.expiresAt > now) return cached.enabled;
  let enabled: boolean;
  try {
    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });
    enabled = org ? parseOrganizationMemoryEnabled(org.settings) : false;
  } catch (error) {
    log.warn({ organizationId, error: getErrorMessage(error) }, 'memory setting read failed; memory off for this request');
    return false;
  }
  cache.set(organizationId, { enabled, expiresAt: now + CACHE_TTL_MS });
  return enabled;
}

export function invalidateOrganizationMemorySetting(organizationId?: string): void {
  if (organizationId) cache.delete(organizationId);
  else cache.clear();
}
