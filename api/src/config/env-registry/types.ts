// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Declaration of one environment variable (R4-06).
 *
 * The registry answers, for every variable it lists: what it is, what value is in force when it is
 * unset, who answers for it, what it does and how to roll it back. It is data, with no import of
 * the configuration, the logger or the database, so the boot check and the documentation generator
 * can use it without loading the application.
 */

export type EnvKind = 'boolean' | 'enum' | 'integer' | 'number' | 'string' | 'list' | 'secret';

/** The area that answers for the variable; the person is named in CODEOWNERS for that area. */
export type EnvOwner =
  | 'billing'
  | 'identity'
  | 'safety'
  | 'memory'
  | 'orchestration'
  | 'resilience'
  | 'platform'
  | 'data';

export interface EnvSpec<N extends string = string> {
  readonly name: N;
  readonly kind: EnvKind;
  /**
   * The value in force when the variable is unset or empty, written the way an operator would
   * write it. `null` when the variable has no default: the feature stays off, or the value must
   * be provided.
   */
  readonly defaultValue: string | null;
  readonly owner: EnvOwner;
  readonly description: string;
  /** What to set to roll the behaviour back, or why there is no rollback. `null` when not applicable. */
  readonly rollback: string | null;
  /** Accepted values, for `enum` (compared in lower case after trimming). */
  readonly values?: readonly string[];
  /** Bounds, for `integer` and `number`. */
  readonly min?: number;
  readonly max?: number;
  /** The value must be greater than zero. */
  readonly positive?: boolean;
  /** A secret: its value is never written to a log or a message. Implied by kind `secret`. */
  readonly secret?: boolean;
  /** What production is expected to have; a difference is a warning at boot, never a failure. */
  readonly production?: { readonly expect?: string; readonly required?: boolean; readonly note?: string };
}

type EnvIssueSeverity = 'error' | 'warning';

export interface EnvIssue {
  readonly name: string;
  readonly severity: EnvIssueSeverity;
  readonly message: string;
}
