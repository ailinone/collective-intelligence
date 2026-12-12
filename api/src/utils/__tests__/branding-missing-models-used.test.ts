// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';

// minimalMetadata=true is the prod-public mode that reaches the crashing
// branch: `_internal` tracking spreads metadata.models_used.
vi.mock('@/config', () => ({
  brandingConfig: {
    hideModels: false,
    brandName: 'Ailin¹',
    minimalMetadata: true,
    logDetailedMetadata: false,
  },
}));

import { applyBranding } from '../branding';

describe('applyBranding — completion metadata without models_used', () => {
  // Seen live 2026-10-20: a consensus stream's final chunk carried
  // ailin_metadata WITHOUT models_used; the `[...undefined]` spread in the
  // _internal-tracking branch threw "metadata.models_used is not iterable"
  // and killed the whole collective SSE stream after the first frame.
  it('does not throw when models_used is absent', () => {
    const response = {
      id: 'chatcmpl-x',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'Ailin1',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Canberra.' },
          finish_reason: 'stop',
        },
      ],
      ailin_metadata: {
        strategy_used: 'consensus',
        aggregation_method: 'synthesis',
        verification: { validation_status: 'validated' },
      },
    } as unknown as ChatResponse;

    expect(() => applyBranding(response)).not.toThrow();
    const branded = applyBranding(response) as {
      ailin_metadata?: { _internal?: { actual_models?: string[] } };
    };
    // CI-CHAT-0016 — the _internal tracking object is computed (for the
    // analytics log) but MUST NOT survive to the branded output.
    expect(branded.ailin_metadata?._internal).toBeUndefined();
  });

  it('still tracks models when models_used is present', () => {
    const response = {
      id: 'chatcmpl-y',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'Ailin1',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Canberra.' },
          finish_reason: 'stop',
        },
      ],
      ailin_metadata: {
        strategy_used: 'consensus',
        models_used: ['model-a', 'model-b'],
      },
    } as unknown as ChatResponse;

    const branded = applyBranding(response) as {
      ailin_metadata?: { _internal?: { actual_models?: string[] } };
    };
    expect(branded.ailin_metadata?._internal).toBeUndefined();
    // hideModels OFF: models_used itself is untouched (only _internal is
    // stripped, unconditionally).
    expect(branded.ailin_metadata?.models_used).toEqual(['model-a', 'model-b']);
  });
});
