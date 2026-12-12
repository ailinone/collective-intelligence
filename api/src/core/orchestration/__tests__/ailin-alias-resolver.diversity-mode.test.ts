// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * ailin-alias-resolver.diversity-mode.test.ts — I3
 *
 * Audit A08b 2.6: `diversity_mode` was dead config — declared by ~10 aliases
 * ('ailin-max', 'ailin-creative', 'ailin-swarm', 'ailin-consensus-large', ...)
 * but `applyAliasToRequest` never propagated it and no runtime consumer
 * existed. The mode is now mapped to concrete axis weights
 * (selection/diversity-scorer) and written to
 * `request.metadata.ailin_diversity`, which the collective strategies read
 * when selecting executors.
 */

import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '@/types';
import { applyAliasToRequest, resolveAilinAlias } from '../ailin-alias-resolver';
import {
  DIVERSITY_MODE_AXIS_WEIGHTS,
  DIVERSITY_REQUEST_METADATA_KEY,
  resolveDiversityAxisWeightsFromRequest,
  type DiversityRequestPrefs,
} from '@/core/selection/diversity-scorer';

function baseRequest(): ChatRequest {
  return { model: 'auto', messages: [{ role: 'user', content: 'hi' }] } as ChatRequest;
}

describe('applyAliasToRequest — diversity_mode propagation (A08b 2.6 fix)', () => {
  it('ailin-max (max-architecture) propagates mode + mapped axis weights', () => {
    const profile = resolveAilinAlias('ailin-max');
    expect(profile?.diversity_mode).toBe('max-architecture');

    const out = applyAliasToRequest(baseRequest(), profile!);
    const prefs = out.metadata?.[DIVERSITY_REQUEST_METADATA_KEY] as DiversityRequestPrefs;
    expect(prefs.mode).toBe('max-architecture');
    expect(prefs.axis_weights).toEqual(DIVERSITY_MODE_AXIS_WEIGHTS['max-architecture']);
    // Round-trip: the strategies' reader resolves the same weights.
    expect(resolveDiversityAxisWeightsFromRequest(out)).toEqual(
      DIVERSITY_MODE_AXIS_WEIGHTS['max-architecture']
    );
  });

  it('max-provider aliases map to provider-dominant weights', () => {
    const profile = resolveAilinAlias('ailin-quality');
    expect(profile?.diversity_mode).toBe('max-provider');
    const out = applyAliasToRequest(baseRequest(), profile!);
    expect(resolveDiversityAxisWeightsFromRequest(out)).toEqual(
      DIVERSITY_MODE_AXIS_WEIGHTS['max-provider']
    );
  });

  it('does not invent prefs when the alias has no diversity_mode', () => {
    const profile = resolveAilinAlias('ailin-collective');
    expect(profile?.diversity_mode).toBeUndefined();
    const out = applyAliasToRequest(baseRequest(), profile!);
    expect(out.metadata?.[DIVERSITY_REQUEST_METADATA_KEY]).toBeUndefined();
  });

  it('never overwrites an explicit user-set ailin_diversity entry', () => {
    const request = baseRequest();
    const userPrefs: DiversityRequestPrefs = {
      mode: 'max-provider',
      axis_weights: DIVERSITY_MODE_AXIS_WEIGHTS['max-provider'],
    };
    request.metadata = { [DIVERSITY_REQUEST_METADATA_KEY]: userPrefs };
    const out = applyAliasToRequest(request, resolveAilinAlias('ailin-max')!);
    expect(out.metadata?.[DIVERSITY_REQUEST_METADATA_KEY]).toEqual(userPrefs);
  });

  it('preserves the other request metadata keys alongside the prefs', () => {
    const request = baseRequest();
    request.metadata = { unrelated: 'keep-me' };
    const out = applyAliasToRequest(request, resolveAilinAlias('ailin-max')!);
    expect(out.metadata?.unrelated).toBe('keep-me');
    expect(out.metadata?.[DIVERSITY_REQUEST_METADATA_KEY]).toBeDefined();
  });
});
