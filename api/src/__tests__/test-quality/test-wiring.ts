// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Which test files does CI actually run? (R1-22)
 *
 * A test no pipeline step runs is not a test: it passes by being absent. The repository has several
 * vitest configurations (unit, orchestration, integration, evals, ...), and a file is run only when some
 * step of the workflows invokes a configuration whose `include` matches it and whose `exclude` does not,
 * narrowed by the file filters on the command line. This module answers that question from the
 * configurations themselves and from the commands of the workflows and of package.json, without running
 * anything.
 *
 * Pure functions over text and plain objects: no file system, no clock, no environment.
 */

export interface ConfigSpec {
  /** File name of the configuration, relative to the api directory (`vitest.ci.config.ts`). */
  readonly name: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

export interface Invocation {
  /** The configuration the command names, or the default one. */
  readonly config: string;
  /** File filters on the command line: vitest keeps a file whose path contains one of them. */
  readonly filters: readonly string[];
}

export const DEFAULT_CONFIG = 'vitest.config.ts';

/** vitest's own default when a configuration sets no `include` / `exclude`. */
const DEFAULT_INCLUDE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const DEFAULT_EXCLUDE = ['**/node_modules/**', '**/dist/**'];

const regexCache = new Map<string, RegExp>();

/** The glob dialect the configurations use: `**`, `*`, `?` and `{a,b}`. */
export function globToRegExp(glob: string): RegExp {
  const cached = regexCache.get(glob);
  if (cached) return cached;
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*') {
      if (glob[i + 1] === '*') {
        const slashAfter = glob[i + 2] === '/';
        out += slashAfter ? '(?:.*/)?' : '.*';
        i += slashAfter ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if (char === '{') {
      out += '(?:';
      depth += 1;
    } else if (char === '}' && depth > 0) {
      out += ')';
      depth -= 1;
    } else if (char === ',' && depth > 0) {
      out += '|';
    } else if ('\\^$.|+()[]'.includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  const compiled = new RegExp(`^${out}$`);
  regexCache.set(glob, compiled);
  return compiled;
}

const matchesAny = (patterns: readonly string[], file: string): boolean => patterns.some((pattern) => globToRegExp(pattern).test(file));

/** Does this configuration collect the file (path relative to the api directory)? */
export function configRuns(config: ConfigSpec, file: string): boolean {
  const included = config.include ? matchesAny(config.include, file) : DEFAULT_INCLUDE.test(file);
  if (!included) return false;
  return !matchesAny(config.exclude ?? DEFAULT_EXCLUDE, file);
}

// --------------------------------------------------------------------------------------------
// the commands
// --------------------------------------------------------------------------------------------

/** Splits a script into the commands joined by `&&`, `;` or `|`. */
const splitCommands = (script: string): string[] => script.split(/&&|;|\|(?!\|)|\|\|/).map((part) => part.trim()).filter(Boolean);

function tokens(command: string): string[] {
  return command.match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^["']|["']$/g, '')) ?? [];
}

/** The vitest invocations inside one shell command line, expanding `pnpm run <script>` through package.json. */
export function parseInvocations(commandLine: string, scripts: Readonly<Record<string, string>> = {}, depth = 0): Invocation[] {
  const found: Invocation[] = [];
  for (const command of splitCommands(commandLine)) {
    const words = tokens(command);
    const vitestAt = words.findIndex((word) => word === 'vitest' || word.endsWith('/vitest'));
    if (vitestAt >= 0) {
      let config = DEFAULT_CONFIG;
      const filters: string[] = [];
      const rest = words.slice(vitestAt + 1);
      for (let i = 0; i < rest.length; i += 1) {
        const word = rest[i];
        if (word === '--config' || word === '-c') {
          config = rest[i + 1] ?? config;
          i += 1;
        } else if (word.startsWith('--config=')) {
          config = word.slice('--config='.length);
        } else if (word.startsWith('-')) {
          // other flags take their value in the same token in every command of this repository
        } else if (word !== 'run' && word !== 'watch' && word !== 'dev' && word !== 'related') {
          filters.push(word.replace(/^\.\//, ''));
        }
      }
      found.push({ config: config.replace(/^\.\//, ''), filters });
      continue;
    }
    const runAt = words.findIndex((word) => word === 'pnpm' || word === 'npm' || word === 'yarn');
    if (runAt >= 0 && depth < 4) {
      const after = words.slice(runAt + 1).filter((word) => word !== 'run' && word !== '--');
      const script = after[0];
      if (script && scripts[script]) found.push(...parseInvocations(scripts[script], scripts, depth + 1));
    }
  }
  return found;
}

/** The `run:` command lines of a workflow, as the shell would see them (continuations joined). */
export function workflowCommands(workflowText: string): string[] {
  const lines: string[] = [];
  let buffer = '';
  for (const raw of workflowText.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#')) continue;
    if (raw.trimEnd().endsWith('\\')) {
      buffer += `${raw.trimEnd().slice(0, -1)} `;
      continue;
    }
    lines.push(buffer + raw);
    buffer = '';
  }
  return lines
    .map((line) => line.replace(/^\s*(?:-\s+)?(?:run:\s*)?/, '').trim())
    .filter((line) => /\bvitest\b|\bpnpm\b/.test(line));
}

// --------------------------------------------------------------------------------------------
// the answer
// --------------------------------------------------------------------------------------------

/** Is the file collected by some invocation, through its configuration and its filters? */
export function isWired(file: string, configs: ReadonlyMap<string, ConfigSpec>, invocations: readonly Invocation[]): boolean {
  return invocations.some((invocation) => {
    const config = configs.get(invocation.config);
    if (!config || !configRuns(config, file)) return false;
    return invocation.filters.length === 0 || invocation.filters.some((filter) => file.includes(filter));
  });
}

export function orphans(files: readonly string[], configs: ReadonlyMap<string, ConfigSpec>, invocations: readonly Invocation[]): string[] {
  return files.filter((file) => !isWired(file, configs, invocations)).sort();
}
