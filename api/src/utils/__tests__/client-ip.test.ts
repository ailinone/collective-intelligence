// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Client IP resolution (S0-02).
 *
 * The edge APPENDS to X-Forwarded-For instead of replacing it, so every entry
 * to the left of what our own proxies wrote is chosen by the caller. These
 * tests pin the properties the rate limiters and the API-key ipWhitelist rely
 * on: the resolved IP is the first non-proxy address read from the RIGHT, and
 * nothing a caller sends can select a different one.
 *
 * Topology used below (matches the production edge):
 *   client -> nginx (10.0.0.4) -> WAF (10.0.0.5) -> ci-api
 *   XFF at ci-api = [<caller-supplied...>, <client as seen by nginx>, <nginx as seen by WAF>]
 *   TCP peer      = WAF
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import {
  getClientIp,
  getTrustedProxyConfig,
  hasForwardingHeaders,
  isLoopbackSocketRequest,
  normalizeIp,
  resolveTrustProxyOption,
  resolveTrustedClientIp,
} from '../client-ip';

const WAF = '10.0.0.5';
const NGINX = '10.0.0.4';
const REAL_CLIENT = '203.0.113.7';

function req(headers: Record<string, string>, remoteAddress: string | undefined = WAF) {
  return { headers, socket: { remoteAddress } };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('resolveTrustedClientIp: reads the forwarding chain from the right', () => {
  it('returns the client the edge observed', () => {
    expect(getClientIp(req({ 'x-forwarded-for': `${REAL_CLIENT}, ${NGINX}` }))).toBe(REAL_CLIENT);
  });

  it('ignores entries the caller prepended to X-Forwarded-For', () => {
    const forged = `6.6.6.6, 1.2.3.4, ${REAL_CLIENT}, ${NGINX}`;
    expect(getClientIp(req({ 'x-forwarded-for': forged }))).toBe(REAL_CLIENT);
  });

  it('does not let X-Forwarded-For: 127.0.0.1 make a remote caller look local', () => {
    const forged = `127.0.0.1, ${REAL_CLIENT}, ${NGINX}`;
    const headers = { 'x-forwarded-for': forged };
    expect(getClientIp(req(headers))).toBe(REAL_CLIENT);
    expect(isLoopbackSocketRequest(req(headers))).toBe(false);
  });

  it('does not let a caller-supplied private address select an "internal" identity', () => {
    const forged = `10.1.2.3, 192.168.0.9, ${REAL_CLIENT}, ${NGINX}`;
    expect(getClientIp(req({ 'x-forwarded-for': forged }))).toBe(REAL_CLIENT);
  });

  it('works on the shorter /v1/realtime path (nginx -> ci-api, one proxy hop fewer)', () => {
    // A fixed "N hops from the right" rule would pick the forged entry here.
    const forged = `6.6.6.6, ${REAL_CLIENT}`;
    expect(getClientIp(req({ 'x-forwarded-for': forged }, NGINX))).toBe(REAL_CLIENT);
    expect(getClientIp(req({ 'x-forwarded-for': REAL_CLIENT }, NGINX))).toBe(REAL_CLIENT);
  });

  it('ignores forwarding headers entirely when the TCP peer is not a trusted proxy', () => {
    const headers = { 'x-forwarded-for': '10.0.0.1, 127.0.0.1', 'x-real-ip': '10.0.0.1' };
    expect(getClientIp(req(headers, '198.51.100.20'))).toBe('198.51.100.20');
  });

  it('never trusts X-Real-IP (nothing at the edge overwrites it)', () => {
    expect(getClientIp(req({ 'x-real-ip': '9.9.9.9' }, NGINX))).toBe(NGINX);
    expect(
      getClientIp(req({ 'x-forwarded-for': `${REAL_CLIENT}, ${NGINX}`, 'x-real-ip': '9.9.9.9' }))
    ).toBe(REAL_CLIENT);
  });

  it('falls back to the TCP peer on malformed entries instead of using them as a key', () => {
    expect(getClientIp(req({ 'x-forwarded-for': `<script>, ${NGINX}` }))).toBe(WAF);
    expect(getClientIp(req({ 'x-forwarded-for': 'not-an-ip' }))).toBe(WAF);
  });

  it('uses the TCP peer when there is no forwarding header (direct internal caller)', () => {
    expect(getClientIp(req({}, '172.18.0.9'))).toBe('172.18.0.9');
  });

  it('normalizes IPv4-mapped IPv6 so one host maps to one key', () => {
    expect(getClientIp(req({}, '::ffff:172.18.0.9'))).toBe('172.18.0.9');
    expect(
      getClientIp(req({ 'x-forwarded-for': `::ffff:${REAL_CLIENT}, ${NGINX}` }, '::ffff:10.0.0.5'))
    ).toBe(REAL_CLIENT);
    expect(normalizeIp('[2001:db8::1]')).toBe('2001:db8::1');
    expect(normalizeIp('garbage')).toBeUndefined();
  });

  it('resolves IPv6 clients', () => {
    expect(getClientIp(req({ 'x-forwarded-for': `2001:db8::7, ${NGINX}` }))).toBe('2001:db8::7');
  });

  it('returns "unknown" rather than throwing when no address is available', () => {
    expect(getClientIp({ headers: {}, socket: undefined })).toBe('unknown');
  });
});

describe('CF-Connecting-IP', () => {
  const CF_EDGE = '104.16.0.1';

  it('is honoured only when the resolved hop really is a Cloudflare edge address', () => {
    const headers = {
      'x-forwarded-for': `${CF_EDGE}, ${NGINX}`,
      'cf-connecting-ip': REAL_CLIENT,
    };
    expect(getClientIp(req(headers))).toBe(REAL_CLIENT);
  });

  it('is ignored when the hop in front of the edge is not Cloudflare (forged header)', () => {
    const headers = {
      'x-forwarded-for': `${REAL_CLIENT}, ${NGINX}`,
      'cf-connecting-ip': '1.1.1.1',
    };
    expect(getClientIp(req(headers))).toBe(REAL_CLIENT);
  });

  it('rejects a malformed CF-Connecting-IP value', () => {
    const headers = {
      'x-forwarded-for': `${CF_EDGE}, ${NGINX}`,
      'cf-connecting-ip': 'evil, 1.1.1.1',
    };
    expect(getClientIp(req(headers))).toBe(CF_EDGE);
  });
});

describe('TRUSTED_PROXY_CIDRS', () => {
  it('defaults to loopback + private ranges', () => {
    const config = getTrustedProxyConfig({} as NodeJS.ProcessEnv);
    expect(config.ranges).toContain('10.0.0.0/8');
    expect(config.ranges).toContain('127.0.0.0/8');
  });

  it('narrows trust to the configured proxies', () => {
    vi.stubEnv('TRUSTED_PROXY_CIDRS', '172.18.0.0/16');
    // 10.0.0.5 is no longer a trusted proxy: its forwarding headers are ignored.
    const headers = { 'x-forwarded-for': `${REAL_CLIENT}, ${NGINX}` };
    expect(getClientIp(req(headers, WAF))).toBe(WAF);
    expect(getClientIp(req(headers, '172.18.0.3'))).toBe(NGINX);
  });

  it('"none" trusts no proxy at all', () => {
    vi.stubEnv('TRUSTED_PROXY_CIDRS', 'none');
    expect(getClientIp(req({ 'x-forwarded-for': `${REAL_CLIENT}, ${NGINX}` }))).toBe(WAF);
    expect(resolveTrustProxyOption()).toBe(false);
  });

  it('trusting every address restores the legacy "leftmost entry" behaviour (emergency rollback only)', () => {
    vi.stubEnv('TRUSTED_PROXY_CIDRS', '0.0.0.0/0,::/0');
    const forged = `6.6.6.6, ${REAL_CLIENT}, ${NGINX}`;
    expect(getClientIp(req({ 'x-forwarded-for': forged }, '198.51.100.20'))).toBe('6.6.6.6');
  });

  it('fails fast on an invalid entry instead of silently widening trust', () => {
    expect(() => getTrustedProxyConfig({ TRUSTED_PROXY_CIDRS: '10.0.0.0/8, nonsense' })).toThrow(
      /TRUSTED_PROXY_CIDRS/
    );
    expect(() => getTrustedProxyConfig({ TRUSTED_PROXY_CIDRS: '10.0.0.0/99' })).toThrow(
      /prefix length/
    );
  });

  it('supports single addresses and IPv6 ranges', () => {
    const config = getTrustedProxyConfig({ TRUSTED_PROXY_CIDRS: '10.0.0.5, fd00::/8' });
    expect(resolveTrustedClientIp({ 'x-forwarded-for': REAL_CLIENT }, '10.0.0.5', config)).toBe(
      REAL_CLIENT
    );
    expect(resolveTrustedClientIp({ 'x-forwarded-for': REAL_CLIENT }, '10.0.0.6', config)).toBe(
      '10.0.0.6'
    );
    expect(resolveTrustedClientIp({ 'x-forwarded-for': REAL_CLIENT }, 'fd00::9', config)).toBe(
      REAL_CLIENT
    );
  });
});

describe('local-call detection', () => {
  it('is true only for a loopback TCP peer without forwarding headers', () => {
    expect(isLoopbackSocketRequest(req({}, '127.0.0.1'))).toBe(true);
    expect(isLoopbackSocketRequest(req({}, '::1'))).toBe(true);
    expect(isLoopbackSocketRequest(req({}, '::ffff:127.0.0.1'))).toBe(true);
    expect(isLoopbackSocketRequest(req({}, WAF))).toBe(false);
  });

  it('is false when a proxy header is present, even from a loopback peer', () => {
    expect(isLoopbackSocketRequest(req({ 'x-forwarded-for': REAL_CLIENT }, '127.0.0.1'))).toBe(
      false
    );
    expect(hasForwardingHeaders({ 'cf-connecting-ip': REAL_CLIENT })).toBe(true);
    expect(hasForwardingHeaders({})).toBe(false);
  });
});

describe('Fastify integration (real request.ip / request.ips)', () => {
  async function build(trustProxy: boolean | string[]) {
    const app = Fastify({ trustProxy });
    app.get('/ip', async (request) => ({ clientIp: getClientIp(request), fastifyIp: request.ip }));
    await app.ready();
    return app;
  }

  it('the configured trustProxy list resolves the same client as getClientIp', async () => {
    const trustProxy = resolveTrustProxyOption();
    expect(Array.isArray(trustProxy)).toBe(true);
    const app = await build(trustProxy as string[]);
    try {
      for (const [xff, peer, expected] of [
        [`6.6.6.6, ${REAL_CLIENT}, ${NGINX}`, WAF, REAL_CLIENT],
        [`127.0.0.1, ${REAL_CLIENT}, ${NGINX}`, WAF, REAL_CLIENT],
        [`6.6.6.6, ${REAL_CLIENT}`, NGINX, REAL_CLIENT],
      ] as const) {
        const res = await app.inject({
          method: 'GET',
          url: '/ip',
          remoteAddress: peer,
          headers: { 'x-forwarded-for': xff },
        });
        expect(res.json()).toEqual({ clientIp: expected, fastifyIp: expected });
      }
    } finally {
      await app.close();
    }
  });

  it('resolves correctly even if Fastify were (mis)configured with trustProxy: true', async () => {
    // Under the old `trustProxy: true`, request.ip is the forged leftmost entry;
    // getClientIp must not depend on it.
    const app = await build(true);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/ip',
        remoteAddress: WAF,
        headers: { 'x-forwarded-for': `127.0.0.1, ${REAL_CLIENT}, ${NGINX}` },
      });
      const body = res.json<{ clientIp: string; fastifyIp: string }>();
      expect(body.fastifyIp).toBe('127.0.0.1');
      expect(body.clientIp).toBe(REAL_CLIENT);
    } finally {
      await app.close();
    }
  });
});
