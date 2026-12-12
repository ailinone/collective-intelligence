// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-39: the content plane is captured only for an organization that opted in, never for a
 * zero-data-retention key, and never when the policy cannot be read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  orgOn: new Set<string>(),
  zdrKeys: new Map<string, string>(), // key id -> organization id
  fail: false,
  queries: 0,
}));

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ids: string[]) => {
      db.queries += 1;
      if (db.fail) throw new Error('connection refused');
      const sql = strings.join('?');
      if (sql.includes('FROM "content_capture_policy"')) {
        return ids.map((id) => ({ organization_id: id, capture: db.orgOn.has(id) ? 'on' : 'off' }));
      }
      if (sql.includes('JOIN "api_keys"')) {
        return [...db.zdrKeys.values()].filter((org) => ids.includes(org)).map((org) => ({ organization_id: org }));
      }
      if (sql.includes('FROM "api_key_content_policy"')) {
        return ids.filter((id) => db.zdrKeys.has(id)).map((id) => ({ api_key_id: id, zero_data_retention: true }));
      }
      throw new Error(`unexpected query ${sql}`);
    }),
  },
}));

import {
  contentCaptureDecisions,
  resetContentCapturePolicyCache,
} from '../content-capture-policy';

const ORG_ON = '11111111-1111-4111-8111-111111111111';
const ORG_OFF = '22222222-2222-4222-8222-222222222222';
const KEY_ZDR = '33333333-3333-4333-8333-333333333333';
const KEY_PLAIN = '44444444-4444-4444-8444-444444444444';
const env = {} as NodeJS.ProcessEnv;

describe('contentCaptureDecisions', () => {
  beforeEach(() => {
    resetContentCapturePolicyCache();
    db.orgOn = new Set([ORG_ON]);
    db.zdrKeys = new Map([[KEY_ZDR, ORG_ON]]);
    db.fail = false;
    db.queries = 0;
  });

  it('captures only for an organization that opted in, with a key that is not ZDR', async () => {
    const decisions = await contentCaptureDecisions(
      [
        { organizationId: ORG_ON, apiKeyId: KEY_PLAIN },
        { organizationId: ORG_ON, apiKeyId: KEY_ZDR },
        { organizationId: ORG_OFF, apiKeyId: KEY_PLAIN },
        { organizationId: 'org-1' },
        {},
      ],
      env
    );
    expect(decisions).toEqual([true, false, false, false, false]);
  });

  it('an unknown key is captured only when the organization has no ZDR key', async () => {
    expect(await contentCaptureDecisions([{ organizationId: ORG_ON, apiKeyUnknown: true }], env)).toEqual([false]);
    resetContentCapturePolicyCache();
    db.zdrKeys = new Map();
    expect(await contentCaptureDecisions([{ organizationId: ORG_ON, apiKeyUnknown: true }], env)).toEqual([true]);
  });

  it('fails closed when the policy cannot be read', async () => {
    db.fail = true;
    expect(await contentCaptureDecisions([{ organizationId: ORG_ON, apiKeyId: KEY_PLAIN }], env)).toEqual([false]);
  });

  it('the global kill switch wins, and CONTENT_CAPTURE_POLICY=global is the legacy behaviour', async () => {
    expect(
      await contentCaptureDecisions([{ organizationId: ORG_ON, apiKeyId: KEY_PLAIN }], {
        SYSTEMS_TRACE_CONTENT: 'false',
      } as NodeJS.ProcessEnv)
    ).toEqual([false]);
    expect(
      await contentCaptureDecisions([{ organizationId: ORG_OFF }], { CONTENT_CAPTURE_POLICY: 'global' } as NodeJS.ProcessEnv)
    ).toEqual([true]);
    expect(db.queries).toBe(0);
  });

  it('caches decisions: a batch of many entries costs a bounded number of queries', async () => {
    const batch = Array.from({ length: 500 }, (_, i) => ({ organizationId: i % 2 ? ORG_ON : ORG_OFF, apiKeyId: KEY_PLAIN }));
    await contentCaptureDecisions(batch, env, 1_000);
    expect(db.queries).toBe(3);
    await contentCaptureDecisions(batch, env, 2_000);
    expect(db.queries).toBe(3);
  });
});
