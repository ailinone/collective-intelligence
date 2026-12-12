// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Constructors for the registry tables. They exist so a table row reads as one declaration and the
 * variable name keeps its literal type (the typed readers in index.ts are keyed by it).
 */

import type { EnvOwner, EnvSpec } from './types';

interface Common {
  readonly owner: EnvOwner;
  readonly description: string;
  readonly rollback: string | null;
  readonly production?: EnvSpec['production'];
}

export const bool = <const N extends string>(name: N, defaultValue: 'true' | 'false', common: Common): EnvSpec<N> & { readonly kind: 'boolean' } => ({
  name,
  kind: 'boolean',
  defaultValue,
  ...common,
});

export const mode = <const N extends string>(
  name: N,
  values: readonly string[],
  defaultValue: string | null,
  common: Common
): EnvSpec<N> & { readonly kind: 'enum' } => ({ name, kind: 'enum', defaultValue, values, ...common });

export const int = <const N extends string>(
  name: N,
  defaultValue: number | null,
  bounds: { readonly min?: number; readonly max?: number; readonly positive?: boolean },
  common: Common
): EnvSpec<N> & { readonly kind: 'integer' } => ({
  name,
  kind: 'integer',
  defaultValue: defaultValue === null ? null : String(defaultValue),
  ...bounds,
  ...common,
});

export const num = <const N extends string>(
  name: N,
  defaultValue: number | null,
  bounds: { readonly min?: number; readonly max?: number; readonly positive?: boolean },
  common: Common
): EnvSpec<N> & { readonly kind: 'number' } => ({
  name,
  kind: 'number',
  defaultValue: defaultValue === null ? null : String(defaultValue),
  ...bounds,
  ...common,
});

export const text = <const N extends string>(name: N, defaultValue: string | null, common: Common): EnvSpec<N> & { readonly kind: 'string' } => ({
  name,
  kind: 'string',
  defaultValue,
  ...common,
});

export const list = <const N extends string>(name: N, defaultValue: string | null, common: Common): EnvSpec<N> & { readonly kind: 'list' } => ({
  name,
  kind: 'list',
  defaultValue,
  ...common,
});

export const secret = <const N extends string>(name: N, common: Omit<Common, 'rollback'> & { readonly rollback?: string | null }): EnvSpec<N> & { readonly kind: 'secret' } => ({
  name,
  kind: 'secret',
  defaultValue: null,
  secret: true,
  rollback: null,
  ...common,
});
