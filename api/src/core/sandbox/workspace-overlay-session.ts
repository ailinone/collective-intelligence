// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Workspace overlay session (OpenSandbox transfer, CFM v3 item l).
 *
 * Port of the OpenSandbox isolated-session semantics (OSEP-0013:
 * `components/execd/pkg/isolation/upper.go` + `merged_view.go`, routes
 * create/diff/commit/delete on `router.go:128-139`) onto a pure, fs-agnostic
 * model the ci can reason about without CAP_SYS_ADMIN or a sidecar.
 *
 * A session layers a mutable OVERLAY on top of a read-only BASE snapshot:
 *
 *   - `read(path)` consults the overlay first; a whiteout (removal) shadows
 *     the base file and reads as absent — never falls through.
 *   - `write(path, content)` lands in the overlay; the base is never touched.
 *   - `diff()` classifies the merged view against the base (added / modified
 *     / removed), content-equal files excluded, deterministic order.
 *   - `rollback()` discards the overlay — the base is untouched. This is the
 *     per-execution workspace rollback: a scoring/checker run that trashed
 *     the workspace cannot contaminate the next one.
 *   - `commit()` atomically folds the overlay into a NEW base snapshot and
 *     clears the overlay; the previous base is never mutated in place.
 *   - `snapshotSession()` / `restoreOverlaySession()` serialize the full
 *     session so artifacts of a crashed run are recoverable and a successor
 *     run can resume from the exact pre-crash state.
 *
 * Deliberately out of scope (matching the reference implementation's own
 * caveat): this is state bookkeeping, not a security boundary — enforcement
 * belongs to the executor that routes reads/writes through a session.
 */

export type WorkspaceSnapshot = ReadonlyMap<string, string>;

export type OverlayChange =
  | { type: 'write'; content: string }
  | { type: 'whiteout' };

export interface OverlayDiff {
  added: string[];
  modified: string[];
  removed: string[];
}

export interface OverlaySessionState {
  base: [string, string][];
  overlay: [string, OverlayChange][];
}

export class WorkspaceOverlaySession {
  // Private (not `readonly`): `commit()` swaps it for a NEW snapshot — the
  // base is immutable to consumers and never mutated in place.
  private base: WorkspaceSnapshot;
  private readonly overlay: Map<string, OverlayChange>;

  constructor(base: WorkspaceSnapshot, overlay?: Map<string, OverlayChange>) {
    this.base = base;
    this.overlay = overlay ?? new Map<string, OverlayChange>();
  }

  /** Merged-view read: overlay write wins, whiteout shadows the base. */
  read(path: string): string | null {
    const change = this.overlay.get(path);
    if (change) {
      return change.type === 'write' ? change.content : null;
    }
    return this.base.get(path) ?? null;
  }

  /** All paths visible in the merged view, sorted. */
  list(): string[] {
    const merged = new Set(this.base.keys());
    for (const [path, change] of this.overlay) {
      if (change.type === 'write') merged.add(path);
      else merged.delete(path);
    }
    return [...merged].sort();
  }

  write(path: string, content: string): void {
    this.overlay.set(path, { type: 'write', content });
  }

  /** Record a whiteout. Removing an absent path is a harmless no-op diff-wise. */
  remove(path: string): void {
    this.overlay.set(path, { type: 'whiteout' });
  }

  /** Merged view vs base. Deterministic: each list sorted lexicographically. */
  diff(): OverlayDiff {
    const added: string[] = [];
    const modified: string[] = [];
    const removed: string[] = [];
    for (const path of this.list()) {
      const baseContent = this.base.get(path);
      const mergedContent = this.read(path);
      if (baseContent === undefined) added.push(path);
      else if (baseContent !== mergedContent) modified.push(path);
    }
    for (const path of this.base.keys()) {
      if (this.read(path) === null) removed.push(path);
    }
    return {
      added: added.sort(),
      modified: modified.sort(),
      removed: removed.sort(),
    };
  }

  /** Discard the overlay. The base is immutable and stays untouched. */
  rollback(): void {
    this.overlay.clear();
  }

  /**
   * Atomically fold the overlay into a NEW base snapshot and clear the
   * overlay. Returns the applied diff; the resulting session's diff is empty.
   */
  commit(): OverlayDiff {
    const applied = this.diff();
    const next = new Map(this.base);
    for (const [path, change] of this.overlay) {
      if (change.type === 'write') next.set(path, change.content);
      else next.delete(path);
    }
    // `base` is private to consumers; commit swaps it for the new snapshot.
    this.base = next;
    this.overlay.clear();
    return applied;
  }

  /** Full serializable state — crash recovery / handoff between runs. */
  snapshotSession(): OverlaySessionState {
    return {
      base: [...this.base],
      overlay: [...this.overlay],
    };
  }
}

export function openOverlaySession(base: WorkspaceSnapshot): WorkspaceOverlaySession {
  return new WorkspaceOverlaySession(new Map(base));
}

export function restoreOverlaySession(state: OverlaySessionState): WorkspaceOverlaySession {
  return new WorkspaceOverlaySession(new Map(state.base), new Map(state.overlay));
}
