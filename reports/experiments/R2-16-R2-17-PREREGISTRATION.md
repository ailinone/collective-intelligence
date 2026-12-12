<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Pre-registration: confirmatory experiment (R2-16) and superiority regression suite (R2-17)

> **STATUS (2026-11-28): DESIGN AND HARNESS ONLY. NOTHING HAS BEEN RUN.** No vendor, gateway or paid call was made to write this document. Every number below is a design parameter or an assumption, labelled as such; none is a result. The harness is tested with simulated clients only (`api/src/core/experiment/__tests__/confirmatory-and-regression.test.ts`).

The design is fixed in code (`CONFIRMATORY_DESIGN` in `api/src/core/experiment/confirmatory-experiment.ts`); this document restates it. A change to either after the first paid call is an amendment: dated, justified, and recorded here before the analysis that uses it.

## 1. R2-16 confirmatory experiment

**Question.** Does the gateway's default collective answer more new, objectively graded tasks correctly than the best single frontier model, at a declared cost per correct answer?

**Tasks.** At least 200 new tasks that no arm has seen, each with an objective grader (answer check, executed tests or ground-truth scorer) that runs on the harness side only. No arm receives the answer key: the runner refuses to send `answer_check` to an evaluated arm and the gateway arm refuses a body that carries it (R1-13). The task file is JSONL (`api/src/core/experiment/harness-task-file.ts`). It does not exist yet; building it (fresh, non-saturated, licensed tasks) is the first owner action below.

**Arms** (all on the same tasks, the same week):

| Arm | Definition |
|---|---|
| A `native-single` | The best single frontier model on its vendor's own API (outside the gateway), one sample, served model checked against the request |
| B `self-consistency` | The same model, k = 5 samples, majority of the final answers; every sample is paid for |
| C `input-verifier` | The same model, up to k = 5 samples, the first that passes a verifier derived from the input alone (the doctest examples of a code prompt, never the hidden tests); the majority when none passes; a single sample when the input has nothing to check (counted in `verifierUnavailable`) |
| D `collective-default` | The gateway, `model: auto`, default collective strategy, with the client's `max_cost`, without the answer key |

**Primary endpoint.** Paired difference of intention-to-treat pass@1 (an error is a failure), D minus A, one repetition per task. Test: exact two-sided McNemar on the discordant pairs, alpha = 0.05; interval: 95% paired bootstrap over tasks (5,000 resamples, seed 20261128).

**Secondary endpoints.** D minus B and D minus C, same methods, Holm-adjusted. USD per correct answer per arm (withheld for an arm with any answered row without a cost). Latency p50 and p95.

**Power, declared before the run.** Minimum detectable effect +7 pp, power 80%, alpha 0.05 two-sided. The variance depends on the share of discordant pairs, which is unknown before a run: **assumed 20%** (an assumption, not a measurement). Under it the experiment needs **313 tasks** (`requiredPairedTasks(0.07, 0.2)`); at 200 tasks the power would be 61%. If a pilot estimates the discordance, the task count is recomputed by a dated amendment before the confirmatory run, never after it.

**Validity gates** (a run that fails any of them is reported as INVALID, with its figures):
- at least 200 tasks;
- error rate (infrastructure, identity or grader failures) at most 10% in every arm;
- as-served identity at least 98% in the native arms.

**Decision rule.** SUPPORTS when the 95% interval of D minus A lies above zero and McNemar p < 0.05; CONTRADICTS when it lies below zero with p < 0.05; INCONCLUSIVE otherwise. Every outcome is published, the negative ones included.

**Replication.** A second valid run on a distinct date, same design, with a primary delta of the same sign. `replicationConsistent` checks it.

**What the harness does not do.** It does not choose the frontier model, the tasks or the prices; it does not run open-ended tasks (they need the calibrated judge of R1-18, which does not exist). The A07 analysis script (`reports/experiments/a07-analysis.py`) remains the analysis of A07; this harness uses the same methods (ITT, task-level paired bootstrap, exact paired test) in TypeScript, over the observations the harness writes.

## 2. R2-17 superiority regression suite

**Suite.** At least 300 versioned items, stratified by family (at least 20 per family) and modality, at least 40% with an objective check (`validateRegressionSuite`). The suite does not exist yet. Today only its objective part can run: the open-ended 60% needs the calibrated judge (R1-18).

**Arms.** `router` (`model: auto`), `best-member` (the strongest single model of the pool on its native API), and two or three frontier models called directly (`frontier-*`), one of them with extended reasoning (`reasoning_effort: high`); the pool oracle and the per-voter telemetry come from R1-21 (`scripts/collective-gain-report.ts`).

**Gates.**
- **Per PR:** auto against the last release on the same items; the lower bound of the 95% paired bootstrap interval of the delta is at least -2 pp, and the cost per solved item does not rise; an unmeasurable cost fails.
- **Per release:** for every family the product announces as superior, the interval of auto minus each frontier arm lies above zero; with no claimed family, nothing may be announced; fewer than two frontier arms fails.

## 3. Exact commands for the owner

Prerequisites: the task file (R2-16) and the suite file (R2-17) built and reviewed; a dated budget approval; `BASELINE_<PROVIDER>_API_KEY` for the frontier vendor and `GATEWAY_API_KEY` for a key of the run, both in the environment only; the vendor's current prices.

```bash
cd api
pnpm exec tsx scripts/run-confirmatory-experiment.ts design
pnpm exec tsx scripts/run-confirmatory-experiment.ts validate --tasks <confirmatory.jsonl>
pnpm exec tsx scripts/run-confirmatory-experiment.ts run --confirm-spend --max-spend <USD> \
  --tasks <confirmatory.jsonl> --native-provider <openai|anthropic|google|xai> --native-model <id> \
  --native-price-in <USD/Mtok> --native-price-out <USD/Mtok> \
  --gateway-url https://<gateway> --max-cost-per-request <USD> --run-date <YYYY-MM-DD> \
  --out-dir ../reports/experiments/confirmatory-<YYYY-MM-DD>
# replication, on another date, then:
pnpm exec tsx scripts/run-confirmatory-experiment.ts analyze \
  --observations ../reports/experiments/confirmatory-<date1>/observations.json --run-date <date1> \
  --replication ../reports/experiments/confirmatory-<date2>/observations.json --replication-date <date2>

# R2-17
pnpm exec tsx scripts/run-confirmatory-experiment.ts validate --tasks <regression.jsonl> --regression
pnpm exec tsx scripts/run-confirmatory-experiment.ts run-regression --confirm-spend --max-spend <USD> \
  --tasks <regression.jsonl> --gateway-url https://<staging-gateway> --max-cost-per-request <USD> \
  --best-member <provider:model> --frontier <provider:model>,<provider:model:high> --out-dir <run-dir>
pnpm exec tsx scripts/run-confirmatory-experiment.ts pr-gate --current <pr>/observations.json --last-release <release>/observations.json
pnpm exec tsx scripts/run-confirmatory-experiment.ts release-gate --observations <run>/observations.json \
  --tasks <regression.jsonl> --claims <family,family>
```

The run refuses, without calling anything, when a key, the spend confirmation, the spend cap or a required flag is missing, or when a task has no objective grader. The run of the R2-17 arms against staging and the per-PR wiring in CI depend on staging (R1-17), which does not exist.
