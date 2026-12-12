// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { beforeEach, describe, expect, it } from 'vitest';
import {
  classifyNonAccessFederatedToken,
  federatedAudienceIncludes,
  recordSymmetricFederationToken,
  symmetricFederationTokenTotal,
} from '@/services/auth-federation-policy';

describe('classifyNonAccessFederatedToken', () => {
  it.each([
    [{ token_type: 'id' }, 'id_token'],
    [{ token_type: 'ID' }, 'id_token'],
    [{ token_type: 'refresh' }, 'refresh_token'],
    [{ token_type: 'service' }, 'non_access_token'],
    [{ token_type: 'exchanged' }, 'non_access_token'],
    [{ token_type: 'something-new' }, 'non_access_token'],
    [{ token_type: 42 }, 'non_access_token'],
    [{ token_type: '' }, 'non_access_token'],
    [{ typ: 'ID' }, 'id_token'],
    [{ typ: 'Refresh' }, 'refresh_token'],
    [{ typ: 'Offline' }, 'refresh_token'],
    [{ nonce: 'n' }, 'id_token'],
    [{ at_hash: 'h' }, 'id_token'],
  ])('refuses %j as %s', (claims, expected) => {
    expect(classifyNonAccessFederatedToken(claims)).toBe(expected);
  });

  it.each([
    [{}],
    [{ token_type: 'access' }],
    [{ token_type: 'Access' }],
    [{ token_type: 'cross_service' }],
    [{ typ: 'Bearer' }],
    [{ token_use: 'access', sub: 'u' }],
    ['not-an-object'],
    [null],
  ])('does not flag %j', (claims) => {
    expect(classifyNonAccessFederatedToken(claims)).toBeNull();
  });
});

describe('federatedAudienceIncludes', () => {
  it('matches a string or array audience exactly', () => {
    expect(federatedAudienceIncludes('ci-api', 'ci-api')).toBe(true);
    expect(federatedAudienceIncludes(['ailin-dev-portal', 'ci-api'], 'ci-api')).toBe(true);
    expect(federatedAudienceIncludes('ailin-dev-portal', 'ci-api')).toBe(false);
    expect(federatedAudienceIncludes(['ailin-dev-portal'], 'ci-api')).toBe(false);
    expect(federatedAudienceIncludes(undefined, 'ci-api')).toBe(false);
    expect(federatedAudienceIncludes({ 0: 'ci-api' }, 'ci-api')).toBe(false);
  });
});

describe('recordSymmetricFederationToken', () => {
  beforeEach(() => {
    symmetricFederationTokenTotal.reset();
  });

  async function labels(): Promise<Array<Record<string, string | number>>> {
    return (await symmetricFederationTokenTotal.get()).values.map((v) => v.labels);
  }

  it('labels a configured audience as itself', async () => {
    recordSymmetricFederationToken('accepted', ['x', 'ci-api'], ['ci-api', 'ailin-dev-portal']);
    expect(await labels()).toEqual([{ outcome: 'accepted', audience: 'ci-api' }]);
  });

  it('collapses an unknown or missing audience so the label set stays bounded', async () => {
    recordSymmetricFederationToken('rejected_audience', 'attacker-1', ['ci-api']);
    recordSymmetricFederationToken('rejected_audience', 'attacker-2', ['ci-api']);
    recordSymmetricFederationToken('rejected_claims', undefined, ['ci-api']);
    expect(await labels()).toEqual([
      { outcome: 'rejected_audience', audience: 'other' },
      { outcome: 'rejected_claims', audience: 'none' },
    ]);
  });
});
