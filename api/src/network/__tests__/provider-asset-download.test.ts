// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-36: provider-returned asset URLs go through the guarded egress client. A metadata or private
 * address is refused, an endless body is cut at the modality cap, a slow body hits the total
 * deadline, and credentials do not follow a redirect to another origin.
 *
 * The positive cases talk to a loopback server, which needs the private-network escape hatch;
 * that hatch is honoured only in a development/test runtime, and the last case shows that a
 * production runtime ignores it.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EgressBlockedError,
  safeFetch,
  stripCredentialHeaders,
} from '@/broadcast/infrastructure/destinations/safe-http';
import {
  ProviderAssetDownloadError,
  downloadProviderAsset,
  providerAssetLimits,
} from '@/network/provider-asset-download';

let server: Server;
let other: Server;
let base: string;
let otherBase: string;
const seenHeaders: Record<string, IncomingHttpHeaders> = {};

function listen(s: Server): Promise<string> {
  return new Promise((resolve) => {
    s.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    );
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    seenHeaders[req.url ?? ''] = req.headers;
    if (req.url === '/image.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    } else if (req.url === '/endless') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      const chunk = Buffer.alloc(64 * 1024, 1);
      let sent = 0;
      const pump = (): void => {
        while (sent < 1024 * 1024 * 1024) {
          sent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      res.on('close', () => {
        sent = Number.POSITIVE_INFINITY;
      });
      pump();
    } else if (req.url === '/slow') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write('x');
      // Never ends: only the deadline can finish this request.
    } else if (req.url === '/redirect-same') {
      res.writeHead(302, { location: '/image.png' });
      res.end();
    } else if (req.url === '/redirect-other') {
      res.writeHead(302, { location: `${otherBase}/image.png` });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  other = createServer((req, res) => {
    seenHeaders[`other${req.url ?? ''}`] = req.headers;
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('ok');
  });
  base = await listen(server);
  otherBase = await listen(other);
});

afterAll(async () => {
  server.closeAllConnections();
  other.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => other.close(resolve));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function allowLoopback(): void {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('BROADCAST_EGRESS_ALLOW_PRIVATE', 'true');
}

describe('downloadProviderAsset', () => {
  it('downloads an asset (positive control)', async () => {
    allowLoopback();
    const asset = await downloadProviderAsset(`${base}/image.png`, 'image');
    expect(asset.body.length).toBe(4);
    expect(asset.contentType).toBe('image/png');
  });

  it('refuses the cloud metadata address a provider response could name', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    await expect(
      downloadProviderAsset('http://169.254.169.254/latest/meta-data/', 'image')
    ).rejects.toMatchObject({ name: 'EgressBlockedError', reason: 'ip_blocked' });
  });

  it('refuses loopback without the escape hatch', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    await expect(downloadProviderAsset(`${base}/image.png`, 'image')).rejects.toMatchObject({
      reason: 'ip_blocked',
    });
  });

  it('cuts a 1 GB body at the modality cap', async () => {
    allowLoopback();
    vi.stubEnv('PROVIDER_ASSET_MAX_BYTES_VIDEO', String(2 * 1024 * 1024));
    await expect(downloadProviderAsset(`${base}/endless`, 'video')).rejects.toMatchObject({
      reason: 'body_too_large',
    });
  });

  it('ends a body that never finishes at the total deadline', async () => {
    allowLoopback();
    vi.stubEnv('PROVIDER_ASSET_TIMEOUT_MS', '300');
    const started = Date.now();
    await expect(downloadProviderAsset(`${base}/slow`, 'image')).rejects.toMatchObject({
      reason: 'deadline_exceeded',
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports a non-2xx answer with its status', async () => {
    allowLoopback();
    const error = await downloadProviderAsset(`${base}/missing`, 'image').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderAssetDownloadError);
    expect((error as ProviderAssetDownloadError).status).toBe(404);
  });

  it('uses the modality defaults and the overrides', () => {
    expect(providerAssetLimits('image', {})).toEqual({
      maxBytes: 50 * 1024 * 1024,
      timeoutMs: 120_000,
    });
    expect(providerAssetLimits('video', {}).timeoutMs).toBe(300_000);
    expect(providerAssetLimits('audio', { PROVIDER_ASSET_MAX_BYTES_AUDIO: '10' }).maxBytes).toBe(
      10
    );
    expect(providerAssetLimits('audio', { PROVIDER_ASSET_MAX_BYTES_AUDIO: '-1' }).maxBytes).toBe(
      100 * 1024 * 1024
    );
  });
});

describe('safeFetch redirects and credentials', () => {
  const credentials = {
    authorization: 'Bearer placeholder',
    'x-goog-api-key': 'placeholder',
    accept: 'image/png',
  };

  it('keeps credentials on a same-origin redirect', async () => {
    allowLoopback();
    const res = await safeFetch(`${base}/redirect-same`, { method: 'GET', headers: credentials });
    expect(res.status).toBe(200);
    expect(seenHeaders['/image.png']?.authorization).toBe('Bearer placeholder');
  });

  it('drops credentials when a redirect leaves the origin', async () => {
    allowLoopback();
    const res = await safeFetch(`${base}/redirect-other`, { method: 'GET', headers: credentials });
    expect(res.status).toBe(200);
    const received = seenHeaders['other/image.png'];
    expect(received?.authorization).toBeUndefined();
    expect(received?.['x-goog-api-key']).toBeUndefined();
    expect(received?.accept).toBe('image/png');
  });

  it('classifies credential headers', () => {
    expect(
      stripCredentialHeaders({
        Authorization: 'a',
        Cookie: 'b',
        'X-Api-Key': 'c',
        'x-goog-api-key': 'd',
        'X-Auth-Token': 'e',
        'X-Amz-Security-Token': 'f',
        'Content-Type': 'g',
        Accept: 'h',
      })
    ).toEqual({ 'Content-Type': 'g', Accept: 'h' });
  });

  it('ignores the private-network escape hatch in a production runtime', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('BROADCAST_EGRESS_ALLOW_PRIVATE', 'true');
    await expect(safeFetch(`${base}/image.png`, { method: 'GET' })).rejects.toBeInstanceOf(
      EgressBlockedError
    );
  });
});
