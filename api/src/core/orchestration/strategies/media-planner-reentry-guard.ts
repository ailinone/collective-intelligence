// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

// AsyncLocalStorage guard that prevents the MediaPlanner safety-net from
// re-entering the planner when the planner itself calls the engine (e.g.
// to run a capability via invoker.chat). Without this, each nested execute()
// call routes back through maybeRouteToMediaPlannerSafetyNet, triggering
// another planner turn — unbounded recursion that OOMs the V8 heap.
import { AsyncLocalStorage } from 'async_hooks';

const store = new AsyncLocalStorage<true>();

export function runInsideMediaPlanner<T>(fn: () => Promise<T>): Promise<T> {
  return store.run(true, fn);
}

export function isInsideMediaPlannerRun(): boolean {
  return store.getStore() === true;
}
