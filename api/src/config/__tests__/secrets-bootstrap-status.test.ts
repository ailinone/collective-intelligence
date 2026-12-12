// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, describe, expect, it } from 'vitest';
import {
  getSecretsBootstrapStatus,
  recordSecretsBootstrapOutcome,
  resetSecretsBootstrapStatusForTests,
} from '@/config/secrets-bootstrap-status';

describe('secrets bootstrap status', () => {
  afterEach(() => {
    resetSecretsBootstrapStatusForTests();
  });

  it('starts pending, with no provider and no time', () => {
    expect(getSecretsBootstrapStatus()).toEqual({ state: 'pending', provider: null, at: null });
  });

  it('records ok with the provider type and the transition time', () => {
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' }, new Date('2026-11-13T10:00:00Z'));

    expect(getSecretsBootstrapStatus()).toEqual({
      state: 'ok',
      provider: 'gcp',
      at: '2026-11-13T10:00:00.000Z',
    });
  });

  it('records failed with the provider type', () => {
    recordSecretsBootstrapOutcome({ ok: false, provider: 'gcp' }, new Date('2026-11-13T10:00:05Z'));

    expect(getSecretsBootstrapStatus()).toEqual({
      state: 'failed',
      provider: 'gcp',
      at: '2026-11-13T10:00:05.000Z',
    });
  });

  it('keeps only the three documented keys', () => {
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' });

    expect(Object.keys(getSecretsBootstrapStatus()).sort()).toEqual(['at', 'provider', 'state']);
  });

  it('never lets anything but a short provider type through', () => {
    // A provider id, a project path or an error message passed by mistake must
    // not reach the payload: only the closed "type" vocabulary does.
    for (const leaked of [
      'projects/some-project/secrets/x',
      'gcp-p1 failed: invalid_grant',
      'GCP Secret Manager authentication failed',
      'a'.repeat(64),
      '',
      '   ',
    ]) {
      recordSecretsBootstrapOutcome({ ok: false, provider: leaked });
      const { provider } = getSecretsBootstrapStatus();
      expect(
        provider === null || provider === 'unknown',
        `provider for ${JSON.stringify(leaked)}`
      ).toBe(true);
    }
  });

  it('normalizes the case of a valid provider type', () => {
    recordSecretsBootstrapOutcome({ ok: true, provider: ' GCP ' });

    expect(getSecretsBootstrapStatus().provider).toBe('gcp');
  });

  it('reports a null provider as null, not as a string', () => {
    recordSecretsBootstrapOutcome({ ok: false, provider: undefined });
    expect(getSecretsBootstrapStatus().provider).toBeNull();

    recordSecretsBootstrapOutcome({ ok: false, provider: null });
    expect(getSecretsBootstrapStatus().provider).toBeNull();
  });

  it('the last outcome wins', () => {
    recordSecretsBootstrapOutcome({ ok: false, provider: 'gcp' });
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' });

    expect(getSecretsBootstrapStatus().state).toBe('ok');
  });

  it('hands out a frozen snapshot', () => {
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' });

    expect(Object.isFrozen(getSecretsBootstrapStatus())).toBe(true);
    expect(Object.isFrozen(resetAndRead())).toBe(true);
  });
});

function resetAndRead() {
  resetSecretsBootstrapStatusForTests();
  return getSecretsBootstrapStatus();
}
