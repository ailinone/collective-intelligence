// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tenant key for the training export (R0-33).
 *
 * The export never carries the organization id. It carries this key instead: an HMAC of the
 * organization id under the export pepper. It is stable (the same organization always gets the
 * same key, so every row of the tenant can be found and erased), it cannot be reversed without the
 * pepper, and it is not derivable from public data.
 */

import { createHmac } from 'node:crypto';

const KEY_LENGTH = 32;

export function tenantKeyFor(organizationId: string, pepper: string | null | undefined): string {
  if (!pepper) {
    throw new Error('FEEDBACK_HASH_PEPPER is not set — cannot derive a tenant key');
  }
  if (!organizationId) {
    throw new Error('organizationId is required to derive a tenant key');
  }
  return createHmac('sha256', pepper)
    .update(`tenant:${organizationId}`)
    .digest('hex')
    .slice(0, KEY_LENGTH);
}

/** The pepper as the process sees it now (read at call time, so tests and rotation work). */
export function feedbackPepper(): string | null {
  const value = process.env.FEEDBACK_HASH_PEPPER;
  return value && value.length > 0 ? value : null;
}
