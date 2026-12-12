// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-29: closing a Palabra session reports what happened. A refused or
 * unreachable deletion used to be swallowed, so the route answered "deleted"
 * for a session that kept running (and billing) at the provider.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PalabraAIAdapter } from '../palabraai-adapter';

function adapter(): PalabraAIAdapter {
  return new PalabraAIAdapter({
    clientId: 'client-id-test',
    clientSecret: 'client-secret-test',
  } as never);
}

describe('PalabraAIAdapter.deleteSession', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves when the provider confirms the deletion', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(adapter().deleteSession('sess_abc-1')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.palabra.ai/session-storage/sessions/sess_abc-1',
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('treats 404 as already deleted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    await expect(adapter().deleteSession('sess_abc-1')).resolves.toBeUndefined();
  });

  it('rejects when the provider refuses the deletion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 }))
    );
    await expect(adapter().deleteSession('sess_abc-1')).rejects.toThrow(/HTTP 500/);
  });

  it('rejects when the provider is unreachable, without leaking the transport message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('getaddrinfo ENOTFOUND api.palabra.ai');
      })
    );
    const error = await adapter()
      .deleteSession('sess_abc-1')
      .then(
        () => null,
        (e: Error) => e
      );
    expect(error?.message).toMatch(/unreachable/);
    expect(error?.message).not.toContain('ENOTFOUND');
  });

  it('rejects a malformed session id without calling the provider', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(adapter().deleteSession('../x')).rejects.toThrow('Invalid session id');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
