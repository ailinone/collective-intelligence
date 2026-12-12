// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Which `Organization.settings` keys a TENANT admin may write through the
 * generic PATCH /v1/organization/settings.
 *
 * The route used to shallow-merge any JSON into the settings blob, which also
 * holds keys that decide the organization's limits and rollout: plan
 * overrides (`quotas`, `features`), the governance budget (owned by its own
 * validated route), collective-strategy canaries and caps, and the
 * MediaPlanner canary (own route). A tenant admin could self-promote limits,
 * enroll in platform canaries or switch off its own audit trail.
 *
 * Now the tenant may write only the closed list below, each validated by a
 * strict schema; anything else is refused with 400. A platform admin
 * (operator) may still write the platform-owned keys.
 *
 * Rollback: ORG_SETTINGS_TENANT_OPEN_KEYS=true accepts unknown keys from a
 * tenant again (platform-owned keys stay refused). Default: closed.
 */

import { z } from 'zod/v3';

const tenantSettingsSchemas = {
  auth: z
    .object({
      defaultMode: z.enum(['email_code', 'password', 'sso']).optional(),
      allowPasswordFallback: z.boolean().optional(),
      mfaRequired: z.boolean().optional(),
    })
    .strict(),
  // Organization opt-out for automatic end-user memory (on unless false).
  memory: z
    .object({
      enabled: z.boolean().optional(),
    })
    .strict(),
} as const;

export const TENANT_WRITABLE_SETTINGS_KEYS: readonly string[] = Object.keys(tenantSettingsSchemas);

/** Keys only the platform (operator or billing) may write. */
export const PLATFORM_OWNED_SETTINGS_KEYS: readonly string[] = [
  'tier',
  'quotas',
  'features',
  'governance',
  'collectiveConfig',
  'collectiveStrategyConfig',
  'mediaPlannerConfig',
];

function tenantOpenKeysEnabled(): boolean {
  return process.env.ORG_SETTINGS_TENANT_OPEN_KEYS === 'true';
}

export type SettingsWriteDecision =
  | { allowed: true; settings: Record<string, unknown> }
  | { allowed: false; status: 400; code: string; message: string };

export function evaluateSettingsWrite(
  settings: Record<string, unknown>,
  options: { platformAdmin: boolean }
): SettingsWriteDecision {
  if (options.platformAdmin) return { allowed: true, settings };

  const accepted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (PLATFORM_OWNED_SETTINGS_KEYS.includes(key)) {
      return {
        allowed: false,
        status: 400,
        code: 'settings_key_platform_owned',
        message: `Setting "${key}" is managed by the platform and cannot be changed here`,
      };
    }
    const schema = (tenantSettingsSchemas as Record<string, z.ZodTypeAny>)[key];
    if (!schema) {
      if (tenantOpenKeysEnabled()) {
        accepted[key] = value;
        continue;
      }
      return {
        allowed: false,
        status: 400,
        code: 'settings_key_not_allowed',
        message: `Unknown setting "${key}". Allowed: ${TENANT_WRITABLE_SETTINGS_KEYS.join(', ')}`,
      };
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return {
        allowed: false,
        status: 400,
        code: 'settings_value_invalid',
        message: `Invalid value for setting "${key}"`,
      };
    }
    accepted[key] = parsed.data;
  }
  return { allowed: true, settings: accepted };
}
