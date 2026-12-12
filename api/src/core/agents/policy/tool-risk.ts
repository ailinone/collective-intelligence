// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Risk classes of a tool call (R3-10).
 *
 * Every tool an agent can call gets a risk profile: the set of effects a call can have. The
 * profile is derived from what the registry knows about the tool (category, explicit override)
 * and from its name, never from what the model or the tool's own output says. A tool the
 * registry does not know gets the most restrictive profile.
 *
 *   read_only         reads and nothing else (the profile is exactly this class)
 *   reversible        changes state that can be undone (sandboxed execution, scratch files)
 *   irreversible      an effect that cannot be taken back (send, delete, pay, publish, commit)
 *   external_network  reaches a host outside the platform
 *   file_write        writes a file (in the sandbox or a workspace)
 *   spend             costs money beyond the model call (media generation, purchases)
 */

export const TOOL_RISK_CLASSES = [
  'read_only',
  'reversible',
  'irreversible',
  'external_network',
  'file_write',
  'spend',
] as const;

export type ToolRiskClass = (typeof TOOL_RISK_CLASSES)[number];

export interface ToolRiskProfile {
  readonly classes: ReadonlySet<ToolRiskClass>;
  /** Declared cost of one call, counted against the run's spend limit (0 when unknown). */
  readonly spendUsdPerCall: number;
  /** Where the profile came from, recorded on the receipt. */
  readonly source: 'override' | 'declared' | 'derived' | 'unknown_tool';
}

/** What the policy needs to know about a tool; a subset of the registry entry. */
export interface ToolRiskFacts {
  readonly category?: string;
  readonly riskClasses?: readonly ToolRiskClass[];
  readonly spendUsdPerCall?: number;
}

const IRREVERSIBLE_NAME =
  /(^|_|-)(send|email|mail|post|publish|delete|remove|drop|destroy|transfer|pay|payment|purchase|buy|order|commit|push|merge|deploy|revoke|cancel|refund|invite|share|grant|wire)(_|-|$)/i;
const WRITE_NAME = /(^|_|-)(write|create|update|upload|save|edit|patch|put|append|rename|move|mkdir)(_|-|$)/i;

/** Fixed profiles for the tools the platform ships with, by name. */
const OVERRIDES: Readonly<Record<string, readonly ToolRiskClass[]>> = {
  web_search: ['read_only', 'external_network'],
  fetch_url: ['read_only', 'external_network'],
  code_execute: ['reversible'],
  computer_shell: ['reversible'],
  computer_write_file: ['reversible', 'file_write'],
  computer_read_file: ['read_only'],
  computer_list_files: ['read_only'],
  generate_image: ['spend', 'external_network'],
  generate_video: ['spend', 'external_network'],
  generate_media: ['spend', 'external_network'],
};

const CATEGORY_DEFAULTS: Readonly<Record<string, readonly ToolRiskClass[]>> = {
  web: ['read_only', 'external_network'],
  search: ['read_only'],
  analysis: ['read_only'],
  image: ['spend', 'external_network'],
  video: ['spend', 'external_network'],
  audio: ['spend', 'external_network'],
  code: ['reversible'],
  file: ['file_write'],
  git: ['irreversible', 'file_write'],
  refactoring: ['file_write'],
  testing: ['reversible'],
};

const MOST_RESTRICTIVE: readonly ToolRiskClass[] = ['irreversible', 'external_network', 'file_write', 'spend'];

function profile(classes: readonly ToolRiskClass[], source: ToolRiskProfile['source'], spend = 0): ToolRiskProfile {
  const set = new Set(classes);
  // read_only is a claim about the WHOLE profile: it never survives next to an effect.
  if (set.size > 1 && [...set].some((c) => c !== 'read_only' && c !== 'external_network')) set.delete('read_only');
  return { classes: set, spendUsdPerCall: Number.isFinite(spend) && spend > 0 ? spend : 0, source };
}

/** Name rules only ever add classes: a tool called `send_*` is irreversible whatever its category says. */
function withNameRules(name: string, classes: readonly ToolRiskClass[]): ToolRiskClass[] {
  const out = [...classes];
  if (IRREVERSIBLE_NAME.test(name)) out.push('irreversible');
  if (WRITE_NAME.test(name) && !out.includes('file_write') && !out.includes('reversible')) out.push('irreversible');
  return out;
}

/**
 * The risk profile of `name`. `facts` is undefined for a tool the registry does not know, which
 * gets every effect class.
 */
export function riskProfileFor(name: string, facts: ToolRiskFacts | undefined): ToolRiskProfile {
  if (!facts) return profile(MOST_RESTRICTIVE, 'unknown_tool');
  const spend = facts.spendUsdPerCall ?? 0;
  if (facts.riskClasses && facts.riskClasses.length > 0) {
    return profile(withNameRules(name, facts.riskClasses), 'declared', spend);
  }
  const fixed = OVERRIDES[name];
  if (fixed) return profile(fixed, 'override', spend);
  const byCategory = facts.category ? CATEGORY_DEFAULTS[facts.category] : undefined;
  if (!byCategory) return profile(withNameRules(name, MOST_RESTRICTIVE), 'derived', spend);
  return profile(withNameRules(name, byCategory), 'derived', spend);
}

/** Classes that make a call's effect leave the run: data flowing into them needs a human. */
export const SIDE_EFFECT_CLASSES: ReadonlySet<ToolRiskClass> = new Set(['irreversible', 'external_network', 'spend', 'file_write']);

export function isRiskClass(value: unknown): value is ToolRiskClass {
  return typeof value === 'string' && (TOOL_RISK_CLASSES as readonly string[]).includes(value);
}
