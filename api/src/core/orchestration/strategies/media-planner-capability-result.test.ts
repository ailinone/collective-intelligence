// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OP036-F02: a capability_call's result reaches the planner's transcript as a
 * bounded, sanitized excerpt (it used to be only "dispatched via <path>").
 */
import { describe, it, expect, afterEach } from 'vitest';
import { summarizeCapabilityResultData } from './media-planner-strategy';

afterEach(() => {
  delete process.env.MEDIA_PLANNER_CAPABILITY_RESULT_MAX_TOKENS;
});

describe('summarizeCapabilityResultData', () => {
  it('keeps the text of a result', () => {
    const out = summarizeCapabilityResultData({ results: [{ title: 'Paris', snippet: 'Capital of France' }] });
    expect(out.resultExcerpt).toContain('Capital of France');
    expect(out.resultTruncated).toBeUndefined();
  });

  it('names binary payloads instead of inlining them', () => {
    const b64 = 'A'.repeat(5000);
    const out = summarizeCapabilityResultData({ audio: `data:audio/mp3;base64,${b64}`, transcript: 'hello world' });
    expect(out.resultExcerpt).toContain('hello world');
    expect(out.resultExcerpt).toMatch(/\[binary payload, \d+ chars omitted\]/);
    expect(out.resultExcerpt).not.toContain(b64);
  });

  it('truncates by token budget and states it', () => {
    process.env.MEDIA_PLANNER_CAPABILITY_RESULT_MAX_TOKENS = '100';
    const out = summarizeCapabilityResultData({ text: 'word '.repeat(5000) });
    expect(out.resultTruncated).toBe(true);
    expect(out.resultExcerpt).toMatch(/result truncated: about \d+ more tokens not shown/);
    expect(out.resultExcerpt!.length).toBeLessThan(600);
  });

  it('returns nothing for empty data', () => {
    expect(summarizeCapabilityResultData(undefined)).toEqual({});
    expect(summarizeCapabilityResultData('')).toEqual({});
  });
});
