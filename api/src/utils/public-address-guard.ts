// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SECURITY: the address ranges a server-side fetch of a client-supplied URL must never reach
 * (SSRF guard of `analyze_image` and `compare_images`, see advanced-tool-execution-service.ts).
 *
 * A hostname check alone is not enough, because an attacker-controlled DNS name can resolve to an
 * internal address (DNS rebinding), so the caller resolves the host and refuses the request when ANY
 * resolved address is non-public.
 *
 * IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) are deliberately NOT blocked as a whole range. Node's
 * `net.BlockList` checks a mapped address against the IPv4 rules, so `::ffff:10.0.0.1` and
 * `::ffff:169.254.169.254` stay blocked, and a rule for the whole `::ffff:0:0/96` block would also
 * match every plain public IPv4 address (`8.8.8.8` included) and make the tools refuse every public
 * URL. That was the behaviour before this module.
 */
import net from 'net';

const NON_PUBLIC = new net.BlockList();

// IPv4: this-network, private (RFC1918), CGNAT, loopback, link-local, benchmark, multicast,
// reserved, broadcast.
NON_PUBLIC.addSubnet('0.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('10.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('100.64.0.0', 10, 'ipv4');
NON_PUBLIC.addSubnet('127.0.0.0', 8, 'ipv4');
NON_PUBLIC.addSubnet('169.254.0.0', 16, 'ipv4');
NON_PUBLIC.addSubnet('172.16.0.0', 12, 'ipv4');
NON_PUBLIC.addSubnet('192.168.0.0', 16, 'ipv4');
NON_PUBLIC.addSubnet('198.18.0.0', 15, 'ipv4');
NON_PUBLIC.addSubnet('224.0.0.0', 4, 'ipv4');
NON_PUBLIC.addSubnet('240.0.0.0', 4, 'ipv4');
NON_PUBLIC.addSubnet('255.255.255.255', 32, 'ipv4');
// IPv6: unspecified, loopback, unique-local, link-local. IPv4-mapped addresses are covered by the
// IPv4 rules above (see the note at the top of the file).
NON_PUBLIC.addSubnet('::', 128, 'ipv6');
NON_PUBLIC.addSubnet('::1', 128, 'ipv6');
NON_PUBLIC.addSubnet('fc00::', 7, 'ipv6');
NON_PUBLIC.addSubnet('fe80::', 10, 'ipv6');

/** True when `address` (as returned by a DNS lookup; `family` 4 or 6) is not a public address. */
export function isNonPublicAddress(address: string, family: number): boolean {
  return NON_PUBLIC.check(address, family === 6 ? 'ipv6' : 'ipv4');
}
