// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Raised by a repository when a row it is about to change no longer has the state the aggregate
 * was loaded with: another writer committed in between. The save is aborted as a whole so that
 * write is never silently undone.
 */
export class ConcurrentAggregateModificationError extends Error {
  constructor(
    readonly entity: string,
    readonly entityId: string
  ) {
    super(`${entity} ${entityId} was modified concurrently; the change was not applied`);
    this.name = 'ConcurrentAggregateModificationError';
  }
}
