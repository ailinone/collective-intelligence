// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-31: a sandbox session belongs to one organization and user. Two tenants get distinct scope
 * directories, and a caller without both gets no session (there is no shared `no-org` scope).
 */
import { describe, expect, it } from 'vitest';
import {
  SandboxTenantRequiredError,
  acquireSession,
  liveSessionCount,
  scopeKeyOf,
} from '../sandbox-session-manager';

describe('sandbox session scope', () => {
  it('gives two tenants distinct scopes (positive control)', () => {
    const a = scopeKeyOf({ organizationId: 'org-a', userId: 'user-a' });
    const b = scopeKeyOf({ organizationId: 'org-b', userId: 'user-b' });
    const sameOrgOtherUser = scopeKeyOf({ organizationId: 'org-a', userId: 'user-b' });
    expect(new Set([a, b, sameOrgOtherUser]).size).toBe(3);
  });

  it('refuses a caller without an organization or a user, never falling back to a shared scope', () => {
    for (const key of [
      {},
      { userId: 'user-a' },
      { organizationId: 'org-a' },
      { organizationId: '  ', userId: 'user-a' },
      { organizationId: 'org-a', userId: '' },
    ]) {
      expect(() => scopeKeyOf(key), JSON.stringify(key)).toThrow(SandboxTenantRequiredError);
    }
  });

  it('acquireSession refuses before creating anything', async () => {
    const before = liveSessionCount();
    await expect(acquireSession({ userId: 'user-a' })).rejects.toBeInstanceOf(
      SandboxTenantRequiredError
    );
    expect(liveSessionCount()).toBe(before);
  });
});
