// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { isNonPublicAddress } from '../public-address-guard';

describe('isNonPublicAddress (SSRF guard of the image tools)', () => {
  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '151.101.1.69', '172.32.0.1', '100.63.255.255'])(
    'lets the public IPv4 address %s through',
    (address) => {
      expect(isNonPublicAddress(address, 4)).toBe(false);
    },
  );

  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
  ])('refuses the non-public IPv4 address %s', (address) => {
    expect(isNonPublicAddress(address, 4)).toBe(true);
  });

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888'])('lets the public IPv6 address %s through', (address) => {
    expect(isNonPublicAddress(address, 6)).toBe(false);
  });

  it.each(['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1'])('refuses the non-public IPv6 address %s', (address) => {
    expect(isNonPublicAddress(address, 6)).toBe(true);
  });

  it('refuses IPv4-mapped IPv6 addresses that point at a non-public IPv4 address', () => {
    for (const address of ['::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:101']) {
      expect(isNonPublicAddress(address, 6), address).toBe(true);
    }
  });

  it('lets an IPv4-mapped IPv6 address that points at a public IPv4 address through', () => {
    expect(isNonPublicAddress('::ffff:8.8.8.8', 6)).toBe(false);
    expect(isNonPublicAddress('::ffff:808:808', 6)).toBe(false);
  });

  // The defect this test pins: a rule for the whole ::ffff:0:0/96 block made Node refuse every public IPv4.
  it('does not refuse every IPv4 address (regression of the ::ffff:0:0/96 rule)', () => {
    const verdicts = ['8.8.8.8', '1.1.1.1', '93.184.216.34'].map((address) => isNonPublicAddress(address, 4));
    expect(verdicts).toEqual([false, false, false]);
  });
});
