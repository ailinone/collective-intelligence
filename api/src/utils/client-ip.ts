// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Client IP resolution — the single place that decides "who is the caller".
 *
 * Every consumer that needs the caller's address (rate limiters, /metrics
 * scrape limiter, API-key ipWhitelist, request logs, gateway-origin check)
 * goes through `getClientIp()`. Reading `request.ip`, `X-Forwarded-For`,
 * `X-Real-IP` or `CF-Connecting-IP` anywhere else re-opens the spoofing hole
 * this module closes (a ratchet test enforces it).
 *
 * Trust model
 * -----------
 * The edge appends (never replaces) `X-Forwarded-For`, so every entry LEFT of
 * the ones our own proxies appended is chosen by the caller. The resolver
 * therefore reads the chain from the RIGHT:
 *
 *   chain = [...X-Forwarded-For entries, TCP peer]
 *
 * and walks from the TCP peer towards the left, skipping addresses that belong
 * to a trusted proxy range. The first address that is NOT a trusted proxy is
 * the client; everything to its left is attacker-controlled and never read.
 *
 *  - If the TCP peer itself is not a trusted proxy, headers are ignored
 *    entirely (a direct caller cannot vouch for itself).
 *  - Malformed entries are never used as a key: the resolver falls back to
 *    the TCP peer.
 *  - `CF-Connecting-IP` is honoured only when the address resolved above is a
 *    real Cloudflare edge address.
 *  - `X-Real-IP` is never read: nothing in the edge overwrites it on the API
 *    vhost, so it is caller-controlled.
 *
 * Configuration
 * -------------
 * `TRUSTED_PROXY_CIDRS` — comma-separated IPs/CIDRs of the proxies in front
 * of this service (nginx edge, WAF), e.g. `172.18.0.0/16,10.0.0.0/24`.
 * Unset: loopback + RFC1918 + IPv6 ULA/link-local (the container network the
 * edge lives in). `none`: trust no proxy (service exposed directly).
 * An invalid entry fails fast at boot rather than silently widening trust.
 * Tighten this to the real proxy subnets in production.
 *
 * The same list is handed to Fastify's `trustProxy` so `request.ip`,
 * `request.protocol` and `request.hostname` agree with this resolver.
 */

import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import { getHeaderString } from '@/utils/type-guards';

type IpType = 'ipv4' | 'ipv6';

const DEFAULT_TRUSTED_PROXY_RANGES: readonly string[] = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
];

/**
 * Cloudflare's published edge ranges (https://www.cloudflare.com/ips-v4,
 * ips-v6; verify against the live list periodically). Used ONLY to decide
 * whether the hop in front of our edge was really Cloudflare, i.e. whether
 * `CF-Connecting-IP` can be believed.
 */
const CLOUDFLARE_RANGES: readonly string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

const UNKNOWN_IP = 'unknown';

function ipType(address: string): IpType | undefined {
  const family = isIP(address);
  if (family === 4) return 'ipv4';
  if (family === 6) return 'ipv6';
  return undefined;
}

/**
 * Canonical textual form of a single address, or undefined when `raw` is not
 * an IP literal. Strips IPv6 brackets and zone ids and unwraps IPv4-mapped
 * IPv6 (`::ffff:1.2.3.4` -> `1.2.3.4`) so the same host compares equal.
 */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let value = raw.trim();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (value.toLowerCase().startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return mapped;
  }
  return isIP(value) === 0 ? undefined : value;
}

function buildBlockList(entries: readonly string[], source: string): BlockList {
  const list = new BlockList();
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const [address, prefixText, ...extra] = entry.split('/');
    const type = ipType(address);
    if (type === undefined || extra.length > 0) {
      throw new Error(`${source}: "${entry}" is not an IP address or CIDR range`);
    }
    if (prefixText === undefined) {
      list.addAddress(address, type);
      continue;
    }
    const maxPrefix = type === 'ipv4' ? 32 : 128;
    const prefix = Number(prefixText);
    if (!/^\d+$/.test(prefixText) || prefix > maxPrefix) {
      throw new Error(`${source}: "${entry}" has an invalid prefix length`);
    }
    list.addSubnet(address, prefix, type);
  }
  return list;
}

function listContains(list: BlockList, address: string): boolean {
  const type = ipType(address);
  if (type === undefined) return false;
  try {
    return list.check(address, type);
  } catch {
    return false;
  }
}

const cloudflareList = buildBlockList(CLOUDFLARE_RANGES, 'CLOUDFLARE_RANGES');

export interface TrustedProxyConfig {
  /** CIDR/IP strings in the form Fastify's `trustProxy` accepts. Empty = trust nothing. */
  readonly ranges: readonly string[];
  readonly list: BlockList;
}

let cachedConfig: { key: string; value: TrustedProxyConfig } | undefined;

/**
 * Parse `TRUSTED_PROXY_CIDRS`. Cached per raw value so the hot path does not
 * re-parse; throws on an invalid entry (called at boot via
 * `resolveTrustProxyOption`, so a typo stops the deploy instead of silently
 * changing who is trusted).
 */
export function getTrustedProxyConfig(env: NodeJS.ProcessEnv = process.env): TrustedProxyConfig {
  const raw = env.TRUSTED_PROXY_CIDRS?.trim() ?? '';
  if (cachedConfig?.key === raw) return cachedConfig.value;

  let ranges: readonly string[];
  if (raw === '') {
    ranges = DEFAULT_TRUSTED_PROXY_RANGES;
  } else if (raw.toLowerCase() === 'none') {
    ranges = [];
  } else {
    ranges = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  const value: TrustedProxyConfig = {
    ranges,
    list: buildBlockList(ranges, 'TRUSTED_PROXY_CIDRS'),
  };
  cachedConfig = { key: raw, value };
  return value;
}

/** Value for Fastify's `trustProxy` option, derived from the same list as the resolver. */
export function resolveTrustProxyOption(env: NodeJS.ProcessEnv = process.env): string[] | false {
  const { ranges } = getTrustedProxyConfig(env);
  return ranges.length > 0 ? [...ranges] : false;
}

/** Minimal request shape the resolver needs (satisfied by FastifyRequest and by test doubles). */
export interface ClientIpRequest {
  headers: FastifyRequest['headers'];
  ip?: string;
  socket?: { remoteAddress?: string | undefined } | undefined;
}

/**
 * Address of the TCP peer (normalized), or 'unknown'. This is the only value
 * a remote caller cannot choose. `request.ip` is consulted only when no
 * socket exists (hand-built request doubles).
 */
export function getSocketAddress(request: ClientIpRequest): string {
  return normalizeIp(request.socket?.remoteAddress ?? request.ip) ?? UNKNOWN_IP;
}

/**
 * Pure resolver: see the module header for the algorithm. `socketAddress` is
 * the TCP peer; `headers` are the request headers.
 */
export function resolveTrustedClientIp(
  headers: FastifyRequest['headers'],
  socketAddress: string | undefined,
  config: TrustedProxyConfig = getTrustedProxyConfig()
): string {
  const peer = normalizeIp(socketAddress) ?? UNKNOWN_IP;
  let client = peer;

  if (peer !== UNKNOWN_IP && listContains(config.list, peer)) {
    const forwarded = getHeaderString(headers, 'x-forwarded-for');
    const entries =
      forwarded
        ?.split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0) ?? [];

    // Walk right-to-left over the entries; the peer was already vetted above.
    client = normalizeIp(entries[0]) ?? peer;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = normalizeIp(entries[i]);
      if (entry === undefined) {
        client = peer;
        break;
      }
      if (!listContains(config.list, entry)) {
        client = entry;
        break;
      }
    }
  }

  const cloudflareClient = normalizeIp(getHeaderString(headers, 'cf-connecting-ip'));
  if (cloudflareClient !== undefined && listContains(cloudflareList, client)) {
    return cloudflareClient;
  }
  return client;
}

/** The caller's IP, safe to use as a rate-limit key, audit value or allowlist input. */
export function getClientIp(request: ClientIpRequest): string {
  return resolveTrustedClientIp(request.headers, getSocketAddress(request));
}

/** True when the request carries any header a proxy would have added. */
export function hasForwardingHeaders(headers: FastifyRequest['headers']): boolean {
  return (
    headers['x-forwarded-for'] !== undefined ||
    headers['x-real-ip'] !== undefined ||
    headers['forwarded'] !== undefined ||
    headers['cf-connecting-ip'] !== undefined
  );
}

/**
 * Genuinely local call: loopback TCP peer AND no forwarding headers. Decided
 * on the socket address only, so a remote caller cannot claim it by sending
 * `X-Forwarded-For: 127.0.0.1`.
 */
export function isLoopbackSocketRequest(request: ClientIpRequest): boolean {
  if (hasForwardingHeaders(request.headers)) return false;
  const peer = getSocketAddress(request);
  return peer === '::1' || peer.startsWith('127.');
}
