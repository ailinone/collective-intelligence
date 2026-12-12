// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Masks the credential shapes that provider SDK errors are known to echo back (a request URL,
 * an Authorization header, a rejected key). Only those shapes are touched: the rest of the
 * message is what an operator needs to diagnose the failure.
 *
 * `sk-` is matched without a word boundary on purpose: for a credential mask, taking a little
 * too much of the message is the safe direction. It also covers `sk-ant-` keys.
 */

const CREDENTIAL_MASKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/sk-[a-zA-Z0-9-_]+/g, 'sk-***'],
  [/AIza[a-zA-Z0-9-_]{35}/g, 'AIza***'],
  [/Bearer\s+[a-zA-Z0-9._-]+/gi, 'Bearer ***'],
  [/key-[a-zA-Z0-9]{24,}/g, 'key-***'],
  [/xai-[a-zA-Z0-9]+/g, 'xai-***'],
];

export function maskCredentials(text: string): string {
  return CREDENTIAL_MASKS.reduce((masked, [pattern, mask]) => masked.replace(pattern, mask), text);
}
