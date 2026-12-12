// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Does the model id a provider reported belong to the model that was asked for?
 *
 * A provider answers a request for `gpt-5.5-pro` with `gpt-5.5-pro-2026-04-23`
 * and one for `claude-fable-5` with `claude-fable-5-20260601`: the family and
 * version are the same, the provider stamped a snapshot on it. Anything else (a
 * different family, a `-mini`, a fork) is another model. Pure; no imports, so
 * the native baseline client and the experiment runner can share it.
 */

export type ModelIdentity = 'exact' | 'snapshot' | 'mismatch' | 'unreported';

// `-2026-04-23`, `-20260423`, `-260423`, `-0613`, `-latest`, `-preview-05-06` style suffixes.
const SNAPSHOT_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4}|latest)$/;

function canonical(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/^(?:openai|anthropic|google|xai|x-ai)\//, '');
}

function stripSnapshot(id: string): { root: string; stamped: boolean } {
  const root = id.replace(SNAPSHOT_SUFFIX, '');
  return { root, stamped: root !== id };
}

export function classifyModelIdentity(
  requested: string,
  reported: string | null | undefined
): ModelIdentity {
  if (typeof reported !== 'string' || reported.trim().length === 0) return 'unreported';
  const wanted = canonical(requested);
  const got = canonical(reported);
  if (wanted === got) return 'exact';
  const a = stripSnapshot(wanted);
  const b = stripSnapshot(got);
  // One side carries the snapshot stamp, the other is the family alias. Two different
  // stamps are two different snapshots, hence two different models.
  if (a.root === b.root && a.stamped !== b.stamped) return 'snapshot';
  return 'mismatch';
}

/** True only when the provider reported the requested model (or a snapshot of it). */
export function providerConfirmsModel(
  requested: string,
  reported: string | null | undefined
): boolean {
  const identity = classifyModelIdentity(requested, reported);
  return identity === 'exact' || identity === 'snapshot';
}
