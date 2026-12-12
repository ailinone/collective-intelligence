// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Integrity rules of the quality scorer's learning judge (R1-18), behind `JUDGE_INTEGRITY_MODE`.
 *
 * The authors of a response are the models that produced it: the response's own model and the
 * `models_used` it reports (a collective answer is written by all of them, so a judge of any of
 * their families is excluded). The orchestration context's model list is NOT an author list: it is
 * the whole candidate pool. When no author is known the judge does not run (the caller keeps its
 * fallback and marks the verdict failed): a judge that cannot be shown to be independent gives no
 * verdict.
 */

import { readMode } from '@/config/env-registry';
import type { ModelRef } from './judge-family';

export function judgeIntegrityEnforced(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return readMode('JUDGE_INTEGRITY_MODE', env) !== 'off';
}

interface AuthorSources {
  response?: { model?: unknown; ailin_metadata?: object | null } | null;
}

/** Names the platform uses for a routed or collective answer, which identify no author. */
const VIRTUAL_MODEL_IDS = /^(?:auto|ailin[-\w]*|collective[-\w]*)$/i;

function push(into: Map<string, ModelRef>, id: unknown): void {
  if (typeof id !== 'string' || !id.trim() || VIRTUAL_MODEL_IDS.test(id.trim())) return;
  into.set(id.trim().toLowerCase(), { id: id.trim() });
}

export function responseAuthors(sources: AuthorSources): ModelRef[] {
  const authors = new Map<string, ModelRef>();
  push(authors, sources.response?.model);
  const used = (sources.response?.ailin_metadata as { models_used?: unknown } | null | undefined)?.models_used;
  for (const id of Array.isArray(used) ? used : []) push(authors, id);
  return [...authors.values()];
}
