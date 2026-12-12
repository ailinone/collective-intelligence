// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Client IP pseudonym (R1-39).
 *
 * request_logs.ip_hash, anonymous_chat_logs.ip_hash and the ip_address field sent to Ailin
 * Systems used to be a plain SHA-256 of the address. The IPv4 space has 2^32 values, so a
 * plain hash is reversed by enumeration in minutes. The pseudonym is now an HMAC-SHA256 under a
 * secret pepper (IP_HASH_PEPPER), which cannot be enumerated without the pepper.
 *
 * Fail closed: in `hmac` mode without a pepper no pseudonym is produced (the column stays
 * NULL) rather than falling back to the reversible hash. `IP_PSEUDONYM_MODE=sha256` is the
 * rollback to the previous value; it exists for an incident, not as a configuration.
 *
 * Rotating the pepper, or switching mode, changes every pseudonym from that moment on: rows
 * written before and after can no longer be correlated by IP. That is intended.
 */

import { createHash, createHmac } from 'node:crypto';

function ipPseudonymMode(env: NodeJS.ProcessEnv): 'hmac' | 'sha256' {
  return env.IP_PSEUDONYM_MODE?.trim().toLowerCase() === 'sha256' ? 'sha256' : 'hmac';
}

/** Pepper read at call time, so rotation and tests take effect without a restart. */
function pepper(env: NodeJS.ProcessEnv): string | null {
  const value = env.IP_HASH_PEPPER?.trim();
  return value && value.length >= 16 ? value : null;
}

let warnedMissingPepper = false;

/** Pseudonym of `ip`, or undefined when none may be produced. Never throws. */
export function ipPseudonym(ip: string | undefined | null, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = typeof ip === 'string' ? ip.trim() : '';
  if (!value) return undefined;
  if (ipPseudonymMode(env) === 'sha256') return createHash('sha256').update(value).digest('hex');
  const key = pepper(env);
  if (!key) {
    if (!warnedMissingPepper) {
      warnedMissingPepper = true;
      // No logger import here: this module is loaded by the request logger itself.
      process.emitWarning('IP_HASH_PEPPER is unset or shorter than 16 characters: client IP pseudonyms are not recorded');
    }
    return undefined;
  }
  return createHmac('sha256', key).update(`ip:${value}`).digest('hex');
}
