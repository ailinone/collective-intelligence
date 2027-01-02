<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Reproducing the collective-vs-frontier benchmark

The [July 2026 benchmark report](../../reports/experiments/AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md)
opens with a November correction withdrawing its headline claim. The scripts
below regenerate the **historical** results from committed CSVs. They run
offline without an API key or model calls.

## 1. Regenerate the historical tables (2 minutes, Python 3.10+, stdlib only)

```bash
cd reports/experiments
python3 c3-campaign-objective-ha-final.py   # original Leaderboard A (report §3)
python3 c3-publication-tables.py            # cost / latency / win-loss / voter-pool tables
python3 c3-frontier-audit-9590ff41.py       # round-1 audit (add --pooled for pooled view)
python3 c3-frontier2-objective-ha-569ce880.py  # round-2 excerpt scoring
```

### What should match

Compare the first script's pooled output with **section 3, Leaderboard A**
in the original report. The [independent reproduction](https://github.com/ailinone/collective-intelligence/issues/162#issuecomment-8248821299)
at [`2230203`](https://github.com/ailinone/collective-intelligence/tree/2230203d0247ade4d772a4f79c992e9d5a228983)
matched **66/66 numeric cells** across 11 arms. Each row has six values to
check — correct, wrong, degraded, contaminated, pass rate and scored sample
size (`n`). This verifies the historical calculation only. The original
consensus arm used the answer key to select a response, so its 37/38 does
not measure pass@1 without that key.

### Why the correction differs

Two pass counts differ between the historical scorer and the corrected
table. Use these as a quick check of which result you are reading.

| Arm | Historical (§3) | Corrected |
| --- | ---: | ---: |
| `blind-debate` | 27 | 28 |
| `gpt-5.5-pro-2026-04-23` | 22 | 21 |

The correction cites three files absent from the public checkout at
`2230203`. Paths are relative to the repository root.

- `scripts/evidence/rederive_frontier_2026_07.py`
- `reports/evidence/artifacts/frontier-2026-07-rederivation.md`
- `reports/audits/cfm-v6-2026-11-27-1f982b79/deep/CI4.md`

The four commands above cannot regenerate the corrected table from that
checkout. See [issue #162](https://github.com/ailinone/collective-intelligence/issues/162)
for the status of the missing materials.

### Auditing the historical output

- **Routing fidelity**: the original scores can include fallback models.
  The historical filter matched a name anywhere in the attempt chain. The
  correction checks which model answered last.
- **The judge-vs-checker split**: the pinned judge scores terse verified
  answers near zero (documented bias, §8 of the report). Objective claims
  come from the deterministic checker only.
- **DEGRADED rows**: no-response placeholder rows are counted separately,
  never as model errors.

## 2. Run your own evaluation against a live engine

The experiment framework that produced these runs ships in this repository
(`api/src/core/experiment/` — task universe, objective checkers, judge
integrity gates, budget governor, canary probes). It drives the engine
through the same public API you use (`/v1/chat/completions` with
`ailin_constraints.answer_check` for machine-verifiable tasks).

A step-by-step campaign guide (defining a task set with `answer_check`,
dispatching arms, reading the per-execution telemetry) is being prepared —
until it lands, the fastest paths are:

- start from the task definitions and checkers in
  `api/src/core/experiment/` (see `experiment-tool-catalog.ts` and
  `tool-calling-grader.ts` for fully worked objective-grading examples);
- open a GitHub Discussion with the task shape you want to test — sharing
  independent results (positive **or** negative) is the single most
  valuable contribution this project accepts.

## 3. Ground rules we follow (and ask of independent runs)

1. Pin the judge; disclose its failure modes.
2. Prefer deterministic checkers over judge scores wherever the task allows.
3. Report A/A noise floors before interpreting deltas.
4. Publish raw per-execution data, not only aggregates.
5. Negative results are results.
