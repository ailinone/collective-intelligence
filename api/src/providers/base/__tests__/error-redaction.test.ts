// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { maskCredentials } from '../error-redaction';

// Assembled at run time: a whole key-shaped literal in the source is flagged by the secret scan,
// and this one is only a fixture ("AIza" + 35 characters, the length of a Google API key).
const GOOGLE_KEY = ['AIza', 'SyA1234567890abcdefghijklmnopqrstuv'].join('');

describe('maskCredentials', () => {
  it.each([
    ['an OpenAI key', 'rejected sk-proj-AbC123_def-456 as invalid', 'rejected sk-*** as invalid'],
    ['an Anthropic key', 'x-api-key sk-ant-api03-Ab12-Cd34', 'x-api-key sk-***'],
    ['a Google API key', `GET ?key=${GOOGLE_KEY} failed`, 'GET ?key=AIza*** failed'],
    ['a bearer token', 'Authorization: Bearer abc.DEF-123_x', 'Authorization: Bearer ***'],
    ['a bearer token in any case', 'authorization: bearer abc.def', 'authorization: Bearer ***'],
    ['a long key- token', 'bad key-abcdefghijklmnopqrstuvwx1234', 'bad key-***'],
    ['an xAI key', 'invalid xai-AbCdEf123456', 'invalid xai-***'],
  ])('masks %s', (_label, input, expected) => {
    expect(maskCredentials(input)).toBe(expected);
  });

  it('masks every occurrence and leaves the rest of the message alone', () => {
    const input = '429 from https://api.example.test/v1 (sk-aaa111 / sk-bbb222), retry in 30s';
    expect(maskCredentials(input)).toBe(
      '429 from https://api.example.test/v1 (sk-*** / sk-***), retry in 30s'
    );
  });

  it('does not touch text that carries no credential', () => {
    const input = 'ECONNREFUSED 10.0.0.1:443 after 3 retries (key-short, Bearer)';
    expect(maskCredentials(input)).toBe(input);
  });
});
