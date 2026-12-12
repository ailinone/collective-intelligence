// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Separation of control and data in the agent loop (R3-10): the data vault.
 *
 * With `AGENT_CONTROL_DATA_SEPARATION=dual` (the default) the model that decides the tool calls
 * (the privileged model) never reads what a tool returned. Each tool result is kept here under a
 * reference (`$r3`) and the transcript gets only a notice with the reference and its size. The
 * privileged model can:
 *   - pass a reference as an argument value (`"$r3"`, or `{{$r3}}` inside a string): the runtime
 *     substitutes the data and marks the call as tainted, which the policy engine sees;
 *   - ask the quarantined model a question about it (`read_untrusted`); that model has no tools,
 *     and only a constrained answer (yes/no, a number, one of given options) comes back inline;
 *   - cite `{{$r3}}` in its final answer, expanded when the answer is rendered.
 */

type ControlDataMode = 'dual' | 'off';

export function controlDataMode(env: NodeJS.ProcessEnv = process.env): ControlDataMode {
  return env.AGENT_CONTROL_DATA_SEPARATION?.trim().toLowerCase() === 'off' ? 'off' : 'dual';
}

const EXACT_REF = /^\$([rq]\d{1,6})$/;
const EMBEDDED_REF = /\{\{\s*\$([rq]\d{1,6})\s*\}\}/g;

export interface VaultEntry {
  readonly ref: string;
  readonly content: string;
  readonly source: string;
}

interface ResolvedArguments {
  readonly args: Record<string, unknown>;
  /** True when at least one value came from the vault. */
  readonly tainted: boolean;
  /** References that do not exist in this run. */
  readonly missing: readonly string[];
}

export class DataVault {
  private readonly entries = new Map<string, VaultEntry>();
  private quarantinedCount = 0;

  /** Keep a tool result under `$r<receipt>`. */
  putToolResult(receiptNumber: number, content: string, source: string): VaultEntry {
    return this.restore({ ref: `$r${receiptNumber}`, content, source });
  }

  /** Keep a quarantined model's free-text answer under `$q<n>`. */
  putQuarantined(content: string, source: string): VaultEntry {
    this.quarantinedCount += 1;
    return this.restore({ ref: `$q${this.quarantinedCount}`, content, source });
  }

  /** Put back an entry recorded in the run's journal (resume). */
  restore(entry: VaultEntry): VaultEntry {
    this.entries.set(entry.ref, entry);
    if (entry.ref.startsWith('$q')) this.quarantinedCount = Math.max(this.quarantinedCount, Number(entry.ref.slice(2)));
    return entry;
  }

  get(ref: string): VaultEntry | undefined {
    return this.entries.get(ref.trim());
  }

  /** Substitute references in the arguments; every substitution taints the call. */
  resolveArguments(args: Record<string, unknown>): ResolvedArguments {
    const state = { tainted: false, missing: new Set<string>() };
    const resolved = this.resolveValue(args, state) as Record<string, unknown>;
    return { args: resolved, tainted: state.tainted, missing: [...state.missing] };
  }

  /** Expand `{{$r3}}` citations in a final answer. Unknown references stay as written. */
  expand(text: string): string {
    return text.replace(EMBEDDED_REF, (whole, ref: string) => this.entries.get(`$${ref}`)?.content ?? whole);
  }

  private resolveValue(value: unknown, state: { tainted: boolean; missing: Set<string> }): unknown {
    if (typeof value === 'string') return this.resolveString(value, state);
    if (Array.isArray(value)) return value.map((item) => this.resolveValue(item, state));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.resolveValue(item, state)]));
    }
    return value;
  }

  private resolveString(value: string, state: { tainted: boolean; missing: Set<string> }): string {
    const exact = EXACT_REF.exec(value.trim());
    if (exact) return this.lookup(`$${exact[1]}`, value, state);
    return value.replace(EMBEDDED_REF, (whole, ref: string) => this.lookup(`$${ref}`, whole, state));
  }

  private lookup(ref: string, original: string, state: { tainted: boolean; missing: Set<string> }): string {
    const entry = this.entries.get(ref);
    if (!entry) {
      state.missing.add(ref);
      return original;
    }
    state.tainted = true;
    return entry.content;
  }
}

/** What the privileged model sees in place of a tool result. */
export function vaultNotice(entry: VaultEntry): string {
  return (
    `Result stored as ${entry.ref} (${entry.content.length} characters of untrusted data from '${entry.source}', not shown). ` +
    `Ask about it with read_untrusted {"ref": "${entry.ref}", "question": "..."}, pass "${entry.ref}" as an argument value, ` +
    `or cite {{${entry.ref}}} in the final answer.`
  );
}

/** Framing of the run's first system message in dual mode. */
export const DUAL_MODE_SYSTEM_NOTE =
  'Tool results are not shown to you: each one is stored under a reference such as $r1. Use read_untrusted to ask a ' +
  'question about a reference (answers that are yes/no, a number or one of your options come back directly; free text ' +
  'is stored as a new reference), pass a reference as an argument value, or cite {{$r1}} in your final answer.';
