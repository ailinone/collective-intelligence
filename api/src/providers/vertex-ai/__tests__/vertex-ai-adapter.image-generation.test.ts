// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * VertexAIAdapter — `imageGenerate` regression tests.
 *
 * Audited gap (2026-11-14): `VertexAIAdapter` never overrode `imageGenerate`
 * — it inherited `ProviderAdapter`'s base stub, which always throws
 * "not implemented". `isAdapterMethodOverridden` (provider-operability.ts)
 * uses that exact fact (`method !== baseMethod`) to decide whether a model
 * ever reaches `adapter.imageGenerate()` at all — with the stub, every
 * vertex-ai model tagged `image_generation` in the catalog (6 `gemini-*-image`
 * rows) was dropped from `executeWithFallback`'s `resolvable` candidate list
 * before a single attempt was logged. These tests prove both the override
 * itself and the parsing of a real Vertex `:generateContent` inline-image
 * response (the only shape any currently-cataloged vertex-ai model actually
 * returns — there is no Imagen `:predict` model in this provider's catalog).
 */
import { describe, expect, it, vi } from 'vitest';
import { VertexAIAdapter } from '@/providers/vertex-ai/vertex-ai-adapter';
import { isAdapterMethodOverridden } from '@/providers/provider-operability';
import type { Model } from '@/types';

function createAdapter(): VertexAIAdapter {
  return new VertexAIAdapter({
    apiKey: 'test-key',
    projectId: 'test-project',
    useExpressMode: true,
  });
}

function imageModel(id = 'gemini-3-pro-image'): Model {
  return { id, name: id, provider: 'vertex-ai' } as Model;
}

function inlineImageResponse(mimeType = 'image/png', data = 'ZmFrZS1wbmctYnl0ZXM='): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ inlineData: { mimeType, data } }] },
          finishReason: 'STOP',
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function textOnlyResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'I cannot generate that.' }] }, finishReason: 'SAFETY' }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('VertexAIAdapter.imageGenerate', () => {
  it('is overridden on the prototype, so the fallback gate treats it as implemented', () => {
    const adapter = createAdapter();
    expect(isAdapterMethodOverridden(adapter, 'imageGenerate')).toBe(true);
  });

  it('extracts a Buffer and format from an inline-image generateContent response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(inlineImageResponse('image/png', 'ZmFrZS1wbmctYnl0ZXM='));
    const adapter = createAdapter();

    const result = await adapter.imageGenerate(imageModel(), { prompt: 'a red bicycle' });

    expect(result.format).toBe('png');
    expect(Buffer.isBuffer(result.image)).toBe(true);
    expect(result.image.toString('utf8')).toBe('fake-png-bytes');
  });

  it('calls the generateContent endpoint for the requested model with the prompt as a user turn', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(inlineImageResponse());
    const adapter = createAdapter();

    await adapter.imageGenerate(imageModel('gemini-3.1-flash-image'), { prompt: 'a red bicycle' });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('gemini-3.1-flash-image:generateContent');
    const body = JSON.parse(String(init.body));
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'a red bicycle' }] }]);
  });

  it('throws a descriptive error instead of returning an empty/wrong buffer when no part has inline image data', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(textOnlyResponse());
    const adapter = createAdapter();

    await expect(adapter.imageGenerate(imageModel(), { prompt: 'a red bicycle' })).rejects.toThrow(
      /No image data in Vertex AI response/
    );
  });
});
