<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Architecture and dead-code ratchet (R1-04)

`architecture-ratchet.test.ts` measures the production code of `api/src` with the TypeScript compiler
and fails when anything is worse than `architecture-baseline.json`, or when the baseline still allows
something that is already better (improvements are locked in by the same pull request).

It runs in its own CI step, `pnpm run lint:architecture` (about 15 s). The unit-test step excludes it (`--exclude=src/__tests__/architecture/**`): that step runs with v8 coverage, which slows the TypeScript compiler enough to time out the analysis on a loaded runner, and this suite measures no production line.

| Rule | Limit | What fails |
|---|---|---|
| `file-size` | 800 lines | a new file above the limit; a file above it that grew past its recorded ceiling |
| `function-size` | 150 lines | a new function or callback above the limit; one above it that grew |
| `function-complexity` | 15 (ESLint `complexity`) | the same, for branches |
| `import-cycle` | none new | an import edge inside a cycle that is not in the baseline (a new cycle, or a file joining one) |
| `layer-inversion` | none new | a lower layer importing a higher one (`routes > services > core > providers > utils > types`, table in `analyzer.ts`) |
| `route-imports-database` | none new | a route file importing `@/database/client` directly; `routes/chat`, `routes/threads` and `routes/tools` never may |
| `production-imports-tests` | none | production code importing `__tests__`, `*.test`, `vitest`, or the `tests/` or `scripts/` trees |
| `unreachable-file` | none new | a production file no entry point reaches (entry points: `ENTRY_POINTS` and any `scripts/*.ts` CLI under `src/`, in `ratchet.ts`) |
| `unused-export` | none new | a name exported and never imported by production code, tests or scripts (a namespace import, a dynamic import or `export *` counts as use of everything) |
| `raw-unsafe` | none new | a `$queryRawUnsafe` or `$executeRawUnsafe` call beyond the file's recorded count |

Function identity is `file :: Class.method > (callback server.get('/path'))`, with `#2` for duplicates, so a
change of line number does not move it. `eslint-ratchet.config.cjs` applies the same three limits as ESLint
errors to new code and exempts only what the baseline records.

## When the test fails

* **Regression** (something got worse): fix the code. If the excess is a deliberate, reviewed decision, record
  it with `pnpm run arch:baseline -- --allow-growth` and say so in the pull request.
* **Stale baseline** (something got better): run `pnpm run arch:baseline` and commit the result. The command
  refuses to write anything worse, so the baseline can only shrink.
* **Integrating several branches**: other branches change `src/` at the same time, so regenerate from the merged
  tree: `pnpm run arch:baseline` (it prints what grew; use `--allow-growth` only after reading that list), and
  `pnpm run arch:baseline -- --check` to see the difference without writing.

## Limits of the measurement

* Import edges come from `import`, `export ... from`, `import()` with a literal, `require()` with a literal and
  `import('...')` types; a module loaded by a computed path is invisible and shows up as unreachable.
* The unused-export check is syntactic and conservative: when in doubt an export counts as used.
* The older `scripts/check-orphans.mjs` (file-name search, includes scripts and workflows) still runs in the
  quality job; the two checks answer different questions and neither replaces the other.
