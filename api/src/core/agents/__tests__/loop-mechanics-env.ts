// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, beforeEach } from 'vitest';

const KEYS = ['AGENT_TOOL_RECEIPTS', 'AGENT_CONTROL_DATA_SEPARATION'] as const;

/**
 * The suites that pin the loop's own mechanics (bounds, transcript, compaction, citations) run
 * with the tool-call receipts and the dual-model separation of R3-10 turned off: those two have
 * their own suites (policy/__tests__, dual/__tests__), and with them on every tool result would
 * be a vault notice and every call would need a receipt key and store.
 */
export function useLoopMechanicsEnv(): void {
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
  beforeEach(() => {
    for (const key of KEYS) saved[key] = process.env[key];
    process.env.AGENT_TOOL_RECEIPTS = 'off';
    process.env.AGENT_CONTROL_DATA_SEPARATION = 'off';
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}
