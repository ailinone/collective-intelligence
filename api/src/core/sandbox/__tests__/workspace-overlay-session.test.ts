// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';

import {
  openOverlaySession,
  restoreOverlaySession,
  type WorkspaceSnapshot,
} from '../workspace-overlay-session';

const BASE: WorkspaceSnapshot = new Map([
  ['report.md', 'v1'],
  ['src/main.py', 'print(1)'],
]);

describe('workspace overlay session (OpenSandbox item l)', () => {
  it('reads through to the base when the overlay is empty', () => {
    const s = openOverlaySession(BASE);
    expect(s.read('report.md')).toBe('v1');
    expect(s.read('absent.txt')).toBeNull();
    expect(s.list()).toEqual(['report.md', 'src/main.py']);
  });

  it('overlay writes shadow the base; the base itself is untouched', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v2');
    expect(s.read('report.md')).toBe('v2');
    expect(BASE.get('report.md')).toBe('v1');
  });

  it('a whiteout shadows the base file — never falls through', () => {
    const s = openOverlaySession(BASE);
    s.remove('report.md');
    expect(s.read('report.md')).toBeNull();
    expect(s.list()).toEqual(['src/main.py']);
  });

  it('write after remove resurrects the path in the merged view', () => {
    const s = openOverlaySession(BASE);
    s.remove('report.md');
    s.write('report.md', 'fresh');
    expect(s.read('report.md')).toBe('fresh');
  });

  it('classifies the diff against the base deterministically', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v2'); // modified
    s.write('aaa/new.txt', 'x'); // added
    s.remove('src/main.py'); // removed
    s.write('tmp.log', 'x');
    s.remove('tmp.log'); // write-then-remove of a new path = net no-op
    expect(s.diff()).toEqual({
      added: ['aaa/new.txt'],
      modified: ['report.md'],
      removed: ['src/main.py'],
    });
  });

  it('excludes content-equal overlay writes from the diff', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v1');
    expect(s.diff()).toEqual({ added: [], modified: [], removed: [] });
  });

  it('rollback discards every overlay change; the base is untouched', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v2');
    s.remove('src/main.py');
    s.write('extra.txt', 'x');
    s.rollback();
    expect(s.diff()).toEqual({ added: [], modified: [], removed: [] });
    expect(s.read('report.md')).toBe('v1');
    expect(s.read('src/main.py')).toBe('print(1)');
    expect(s.read('extra.txt')).toBeNull();
  });

  it('commit atomically folds the overlay into a new base and clears it', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v2');
    s.remove('src/main.py');
    const applied = s.commit();
    expect(applied).toEqual({
      added: [],
      modified: ['report.md'],
      removed: ['src/main.py'],
    });
    expect(s.diff()).toEqual({ added: [], modified: [], removed: [] });
    expect(s.read('report.md')).toBe('v2');
    expect(s.read('src/main.py')).toBeNull();
    // The ORIGINAL base snapshot is never mutated in place.
    expect(BASE.get('report.md')).toBe('v1');
    expect(BASE.get('src/main.py')).toBe('print(1)');
  });

  it('snapshot/restore round-trips the full session — crash recovery', () => {
    const s = openOverlaySession(BASE);
    s.write('report.md', 'v2');
    s.remove('src/main.py');
    s.write('draft.md', 'wip');
    const state = s.snapshotSession();

    const restored = restoreOverlaySession(state);
    expect(restored.read('report.md')).toBe('v2');
    expect(restored.read('src/main.py')).toBeNull();
    expect(restored.read('draft.md')).toBe('wip');
    expect(restored.diff()).toEqual(s.diff());

    // The restored session keeps working: rollback and re-edit both apply.
    restored.rollback();
    expect(restored.read('report.md')).toBe('v1');
    restored.write('report.md', 'v3');
    expect(restored.read('report.md')).toBe('v3');
  });

  it('a committed session can keep receiving overlays (successor run)', () => {
    const s = openOverlaySession(BASE);
    s.write('gen/answer.txt', 'a1');
    s.commit();
    s.write('gen/answer.txt', 'a2');
    expect(s.read('gen/answer.txt')).toBe('a2');
    expect(s.diff()).toEqual({
      added: [],
      modified: ['gen/answer.txt'],
      removed: [],
    });
  });
});
