// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28: a search result is a source the provider cited. These tests read a
 * Responses-API payload recorded by hand (the shape of `output[].content[].annotations`)
 * and check that nothing else is ever listed as a source.
 */
import { describe, expect, it } from 'vitest';
import { extractCitedSearchOutput, WebSearchUnavailableError } from '../web-search-citations';

const ANSWER = 'Lisbon is the capital of Portugal. It has about 550 thousand inhabitants.';

const PAYLOAD = {
  id: 'resp-recorded',
  output_text: ANSWER,
  output: [
    { type: 'web_search_call', id: 'ws_1', status: 'completed' },
    {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: ANSWER,
          annotations: [
            {
              type: 'url_citation',
              url: 'https://example.org/lisbon',
              title: 'Lisbon',
              start_index: 0,
              end_index: 34,
            },
            {
              type: 'url_citation',
              url: 'https://example.org/lisbon',
              title: 'Lisbon (again)',
              start_index: 35,
              end_index: 73,
            },
            {
              type: 'url_citation',
              url: 'https://stats.example.org/pop',
              title: '',
              start_index: 35,
              end_index: 73,
            },
            { type: 'file_citation', file_id: 'file_1' },
            {
              type: 'url_citation',
              url: 'javascript:alert(1)',
              title: 'bad',
              start_index: 0,
              end_index: 3,
            },
            { type: 'url_citation', url: '', title: 'empty' },
            { type: 'url_citation', url: '/relative/path', title: 'relative' },
          ],
        },
      ],
    },
  ],
};

describe('extractCitedSearchOutput', () => {
  it('lists each cited page once, in order, with the cited passage', () => {
    const { text, results } = extractCitedSearchOutput(PAYLOAD);
    expect(text).toBe(ANSWER);
    expect(results.map((r) => r.url)).toEqual([
      'https://example.org/lisbon',
      'https://stats.example.org/pop',
    ]);
    expect(results[0]).toMatchObject({
      title: 'Lisbon',
      content: 'Lisbon is the capital of Portugal.',
    });
    expect(results[1].content).toBe('It has about 550 thousand inhabitants.');
    // A citation without a title is listed under its url.
    expect(results[1].title).toBe('https://stats.example.org/pop');
  });

  it('never lists an annotation that is not an http(s) url', () => {
    const urls = extractCitedSearchOutput(PAYLOAD).results.map((r) => r.url);
    expect(urls.some((u) => u.startsWith('javascript:') || u === '' || u.startsWith('/'))).toBe(
      false
    );
  });

  it('an answer with no citations has no sources: nothing is made up to stand for them', () => {
    const out = extractCitedSearchOutput({
      output_text: 'Probably 550 thousand.',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Probably 550 thousand.' }] },
      ],
    });
    expect(out.results).toEqual([]);
    expect(out.text).toBe('Probably 550 thousand.');
  });

  it('reads the text from the output items when there is no output_text', () => {
    const out = extractCitedSearchOutput({
      output: [
        {
          content: [
            { type: 'output_text', text: 'part one' },
            { type: 'output_text', text: 'part two' },
          ],
        },
      ],
    });
    expect(out.text).toBe('part one\npart two');
  });

  it('survives payloads of the wrong shape', () => {
    for (const bad of [
      null,
      undefined,
      'text',
      42,
      [],
      { output: 'x' },
      { output: [null, 3, {}] },
    ]) {
      expect(extractCitedSearchOutput(bad).results).toEqual([]);
    }
  });
});

describe('WebSearchUnavailableError', () => {
  it('carries a stable code and the provider cause', () => {
    const cause = new Error('502');
    const error = new WebSearchUnavailableError('down', cause);
    expect(error.code).toBe('web_search_unavailable');
    expect(error.providerCause).toBe(cause);
  });
});
