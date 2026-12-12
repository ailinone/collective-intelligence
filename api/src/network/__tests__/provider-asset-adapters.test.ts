// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-36, adapter level: a provider whose response names the cloud metadata address gets nothing
 * fetched from it; the Google key is only attached for Google's own API host.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecraftAdapter } from '@/providers/recraft/recraft-adapter';
import { isGoogleApiHost } from '@/providers/google/google-adapter';
import type { Model } from '@/types';

const BASE = 'https://external.api.recraft.ai/v1';
const model = {
  id: 'recraftv3',
  name: 'recraftv3',
  displayName: 'recraftv3',
  provider: 'recraft',
  contextWindow: 0,
  maxOutputTokens: 0,
  capabilities: ['image_generation'],
} as unknown as Model;

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
});

function providerAnswering(url: string) {
  const calls: string[] = [];
  globalThis.fetch = vi.fn(async (target: string | URL | Request) => {
    calls.push(String(target));
    return {
      ok: true,
      status: 200,
      json: async () => ({ created: 1, data: [{ url, image_id: 'img-1' }] }),
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
    } as Response;
  }) as unknown as typeof fetch;
  return calls;
}

async function generate() {
  return new RecraftAdapter({ apiKey: ['recraft', 'test'].join('-'), baseUrl: BASE }).imageGenerate(
    model,
    {
      prompt: 'logo',
      size: '1024x1024',
      options: { style: 'logo_raster', n: 1, response_format: 'url' },
    }
  );
}

describe('provider-returned asset URL', () => {
  it('is refused when it names the cloud metadata address, and nothing is fetched from it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const calls = providerAnswering(
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/'
    );
    await expect(generate()).rejects.toMatchObject({
      name: 'EgressBlockedError',
      reason: 'ip_blocked',
    });
    expect(calls).toEqual([`${BASE}/images/generations`]);
  });

  it('is refused when it names a private address', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    providerAnswering('http://10.0.0.5/admin');
    await expect(generate()).rejects.toMatchObject({ reason: 'ip_blocked' });
  });

  it('is refused for a non-http scheme', async () => {
    providerAnswering('file:///etc/passwd');
    await expect(generate()).rejects.toMatchObject({ reason: 'scheme_blocked' });
  });
});

describe('Google key destination', () => {
  it('is only Google’s API host over HTTPS', () => {
    expect(
      isGoogleApiHost('https://generativelanguage.googleapis.com/v1beta/files/abc:download')
    ).toBe(true);
    expect(isGoogleApiHost('http://generativelanguage.googleapis.com/x')).toBe(false);
    expect(isGoogleApiHost('https://storage.example.com/video.mp4')).toBe(false);
    expect(isGoogleApiHost('https://generativelanguage.googleapis.com.evil.example/x')).toBe(false);
    expect(isGoogleApiHost('not a url')).toBe(false);
  });
});
