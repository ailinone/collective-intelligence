<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# A07 · Pre-registration — the coordination dividend vs the best frontier single

> **STATUS (2026-11-28): PREREGISTERED. NO VALID CONFIRMATORY RESULT EXISTS. This document does not authorize spend and is not evidence.**
>
> The `BLOCKED_ORCAMENTO` gate named below is stale: the reconciliation ledger (`reports/audits/CFM-V2-RECONCILIATION-LEDGER.md`, sections 6 and 8) records the user's approval of 2026-10-23 and two singles executions of 2026-11-02 that were infra-dead (run `86145643`: 185 of 240 requests failed with HTTP 429). The audit CFM-V6 (`reports/audits/cfm-v6-2026-11-27-1f982b79/deep/CI4.md`, section 4) reports that the implemented arm ladder diverges from section 3 without a recorded amendment and that the analysis script drops degraded rows instead of counting them as failures; those findings were not re-verified in this correction. **Amendment #9 (DRAFT, section 15) lists the divergences between this protocol and the code, corrects the power, and says what the owner must decide; the analysis script was fixed (ITT, exact power, Amendment #8 gate, provenance) and is tested in CI.** Until a valid execution is registered, the claim "collective > frontier" stays PROIBIDA (ledger, section 6).


**Status:** PREREGISTERED v2 (amended pre-execution — see §11) · **Date:** 2026-10-23
**Audit:** `cfm-v2-20261022-c7b6a09` · **Re-audit:** `cfm-20261023-32236f0e` · **Execution gate:**
`BLOCKED_ORCAMENTO` — total spend cap ≤ **USD 150**, requires explicit user approval. Nothing
in this document authorizes spend.

## 1. Primary experimental question

> When individual model capability, additional compute, tool access, verification, budget and
> task domain are controlled, does Ailin¹ collective coordination increase the probability of
> an objectively-correct result relative to the **best frontier single model actually
> available at run time**, with an effect large enough to justify its cost?

**Primary estimand family (confirmatory, v2):** per-task paired difference in
objective-correctness P(correct) on the confirmatory task set, in TWO tiers —

- **Tier 1 — gross advantage (required, not sufficient):**
  - `D_prod = P(correct)_{A8} − P(correct)_{A0}` (production baseline vs best single)
  - `D_new = P(correct)_{A9} − P(correct)_{A0}` (current branch vs best single)
- **Tier 2 — coordination dividend (the claim-bearing estimand, F1):** the gross advantage
  must survive the strongest single-model control, not merely A0:
  - `CD = D_{arm} − D_{best-control}`, where `best-control` is the per-task OR-composite of
    the equal-footing controls (A1∧A2∧A3∧A4 — a task counts as control-correct if ANY of the
    four controls solved it). This is deliberately conservative: it credits the single-model
    side with the union of tools, verification, extra compute and sampling, so a significant
    `CD > 0` cannot be explained by any of them individually or jointly.
  - `CD_prod` uses A8; `CD_new` uses A9. **The program-level claim (§9) is keyed to Tier 2,
    not Tier 1.** A significant Tier-1 with a null Tier-2 must be reported as
    "verification/sampling/compute dividend", never as coordination.

Secondary estimands (reported, not confirmatory): per-control attribution D for A1/A2/A3/A4
individually, USD per correct answer, p50/p95 end-to-end latency, degradation/failure rate,
abstention rate.

**This deliberately does NOT reuse the July campaign as confirmatory evidence:** the July
tasks have been analyzed (selection/peeking risk), and its arms lacked equal-compute and
equal-tools controls (documented in its own §limitations and in the 2026-06-11 correction).

## 2. Arms (frozen)

| Arm | Definition | Purpose (causal isolation) |
|---|---|---|
| **A0** | Best frontier single available at run date (see §3) | Quality baseline |
| **A1** | A0 + the same tool access the collective arms get | Attribution control — tools (Tier 2) |
| **A2** | A0 + objective verifier loop (generate→check→repair once) | Attribution control — verification (Tier 2) |
| **A3** | A0 + equal-compute retries (same $/token budget as A8, no coordination) | Attribution control — compute (Tier 2) |
| **A4** | Best-of-N samples of A0 + verifier selection (N sized to A8's budget) | Attribution control — sampling (Tier 2) |
| **A8** | Ailin production consensus+verifier (deployed `main` at run date) | Production baseline claim |
| **A9** | Ailin with A07-prep improvements (price-audited costing, judge freeze, as-served telemetry) | Incremental delta of this program |
| A6/A7 (optional, budget-permitting) | homogeneous collective; independent heterogeneous ensemble, no interaction | Heterogeneity vs interaction |
| A12 (labeled, diagnostic only) | oracle hindsight selection | Headroom, never a deployable claim |

F1 note: A1–A4 are **confirmatory attribution controls**, not optional context. Dropping any
of them (per §7 budget pressure) invalidates Tier 2 and forces the program claim to narrow to
`SUPERIORITY_NOT_PROVEN` regardless of Tier-1 results.

Priority if budget tightens: A0, A8, A9, A2, A3, A4, A1 — then optional arms are dropped first
(see §7 stopping rule).

## 3. Comparator selection (frozen procedure, before any arm runs)

1. Shortlist frontier singles by **external** evidence only (public independent benchmarks
   current at run date), never by A07 task performance.
2. ≥ 2 provider families when available; pin exact `model_id` + provider route + params
   (temperature, max tokens, reasoning effort) for every arm.
3. Validate **as-served identity** per execution from `models_served` telemetry populated by
   `computeModelsServed` in the live path (`orchestration-engine.ts`; written into execution
   metadata and observed metrics). Executions where the requested model was silently replaced
   are reported under both **intention-to-treat** (as requested) and **per-protocol**
   (as served) analyses — never mixed silently.
4. Availability/price re-confirmed at run start via the price snapshot (§5).

## 4. Task suite (confirmatory set)

- **40 new verifiable instances** (task indices 200–239) from the same parametric classes as
  the c3 spec set (numeric-equals with locale-formatted variants, string-equals, regex with
  negation guards), generated with **new seeds**, never previously run through any arm.
- Specs frozen and committed (`c3_answer_specs.py` extension) **before** the first arm
  execution; `dataset_sha` recorded in the run artifact. Any spec fix after start = protocol
  amendment logged in this file, never silent.
- Difficulty mix pinned: ~40% medium/hard (calibrated so A0 expected pass-rate lands in
  55–85% — if A0 > 90% on a 10-task calibration probe, difficulty is re-balanced **before**
  randomization, using calibration tasks outside 200–239).
- Objective checker: the F08-aligned `c3-objective-checker.py` semantics (last-token,
  locale-aware, negation-guarded), identical for every arm; checker version hashed into the
  run artifact. Re-derivation baseline for comparability: `A07-SCORE-REDERIVATION-F08.md`.

## 5. Costing, judge and telemetry freezes

- **Price snapshot:** run `pnpm -C api exec tsx scripts/snapshot-model-prices.ts` immediately
  before and after all arms; every cost figure computed from the snapshot taken at run start.
  Rows flagged `zero_price: true` → costs reported as `UNVERIFIED`, never as $0 or "free".
  USD per correct answer uses only arms with fully verified prices (flagged otherwise).
- **Judge freeze (secondary metrics only):** `EXPERIMENT_JUDGE_MODEL` +
  `EXPERIMENT_JUDGE_PROVIDER` pinned via `resolveBenchmarkJudgeConfig`
  (`api/src/core/benchmark/benchmark-judge-config.ts`) to a **non-competitor, JSON-capable
  family** — never a family competing in the arms. Judge is blinded to arm identity and
  never used where an objective spec exists (primary endpoint is objective-only).
- **Telemetry:** every execution records models requested vs served, tokens
  (input/output/verification loops), provider calls including internal critic/verifier/judge
  calls, retries, and wall-clock per stage. Cost accounting is whole-arm (all internal calls
  included), consistent with the July correction (2026-06-11 class of error: synthesizer/
  verifier cost omitted — must not recur).

## 6. Randomization & execution

- Blocked randomization: arm-major order, task order shuffled per block with a seed committed
  in the run artifact; every arm sees byte-identical task prompts.
- Identical tool availability within the A1-controlled comparison; tools recorded per arm.
- 2 repetitions per task per arm (80 observations/arm) unless budget forces 1 rep on
  optional arms only (logged as amendment).
- **Power floor (F2):** the 40-task × 2-rep design is the *minimum viable floor*, not a
  powered design — see the explicit calculation in §8. If the budget gate clears with room
  for 3 reps/task (240 paired observations per comparison ≈ 80% power for +10pp), 3 reps is
  the default; 2 reps may proceed only with the §8 MDE restated (≈ +17pp at 40×2) recorded
  in the run artifact BEFORE execution.
- A/A anchor: re-run A0 on 8 July tasks (outside 200–239) to measure run-to-run noise
  reference.

## 7. Budget & stopping rules (hard)

- Total cap **USD 150** (per-arm soft cap USD 30). Spend tracked live from provider
  telemetry + snapshot prices.
- **Stop-and-report** (no automatic continuation) if: (a) cumulative spend ≥ USD 90 before
  A9 completes → drop optional arms (A6/A7/A12) and finish priority arms only; (b) any arm
  hits its per-arm cap mid-run → that arm stops and reports at its achieved n (no top-ups
  without an logged amendment); (c) provider failure rate > 30% in any arm → halt, preserve
  artifacts, report as environment incident.
- No re-runs of failed-but-billed executions beyond the arm's own retry policy; failed
  executions stay in the ITT analysis.

## 8. Analysis plan (frozen)

- Primary: exact McNemar test on paired task-level correctness (A8 vs A0; A9 vs A0),
  two-sided, α = 0.05, with bootstrap 95% CI (10k resamples, task-clustered) on the paired
  difference. Multiple primary comparisons (2) → Holm correction.
- **Rep collapse rule (F3):** with 2–3 reps per task per arm, task-level correctness for the
  confirmatory McNemar is the **AND-collapse** (a task counts correct for an arm only if ALL
  reps were correct). This is the conservative choice: it does not credit intermittent
  successes, so any superiority found under AND survives the laxer standard. Sensitivity
  analyses (pre-declared, non-confirmatory): OR-collapse (any rep correct) and per-rep
  pooled observations. Errors/timeouts/provider failures count as incorrect (ITT); no rep is
  ever dropped.
- **Minimum relevant effect: +10pp absolute** on the confirmatory set. Smaller deltas are
  reported as directional/underpowered, never as "proven superiority".
- **Statistical power (F2, explicit):** exact McNemar power depends on the discordant-pair
  fraction and its asymmetry. Planning assumptions (from the July A/A anchor and c3 history):
  discordant fraction ≈ 0.30 of pairs, split p10:p01 ≈ 2:1 in favor of the collective
  (i.e. the true effect is +10pp on the full set). Under these assumptions:
  - **N = 40 tasks × 2 reps = 80 paired observations → ≈ 37% power** for a true +10pp. [Corrected by Amendment #9, §15.3: with AND-collapse the paired n is the 40 tasks and the exact power is 13%.]
    Explicitly UNDERPOWERED for the +10pp MDE; the detectable effect at 80% power is
    ≈ +17pp. Any 2-rep run is labeled `UNDERPOWERED_FLOOR` in the artifact.
  - **N = 40 × 3 reps = 240 paired observations → ≈ 80% power** for +10pp.
  - Alternative allocations if the budget gate allows more tasks: N = 80 tasks × 2 reps
    (160 obs) ≈ 60% power; N = 80 × 3 (240 obs, more tasks) ≈ 80% with tighter CIs.
  - These numbers are planning anchors frozen now; the post-run analysis reports observed
    power post-hoc but NO claim is upgraded by it.
- **Non-inferiority margin (F4):** the Pareto/cost claim for A9 ("same quality, cheaper")
  requires A9 to be non-inferior to A8 on AND-collapsed task correctness with margin
  **−5pp**: the one-sided 95% CI lower bound of `P(correct)_{A9} − P(correct)_{A8}` must be
  **> −5pp**, tested one-sided at α = 0.05. Non-inferiority + lower USD-per-correct ⇒
  Pareto improvement claim permitted; failing the NI bound forbids any "equally good,
  cheaper" language even if the point estimate is positive.
- Equivalence framing for cost claims: A9 must be non-inferior on correctness AND cheaper
  per correct answer to claim Pareto improvement (report the full frontier, no single-number
  verdicts).
- Heterogeneity: per-class breakdown (numeric/string/regex × difficulty) reported even when
  underpowered, clearly labeled exploratory.
- Negative results are published in the same artifact as positive ones; the ledger records
  this file's hash at run start (protocol drift = any post-start edit without an amendment
  entry).

## 9. Success criteria for the program-level claim

"Collective beats frontier single" may only be stated with: **Tier-2 coordination dividend**
(CD ≥ 0 with the Tier-1 gross advantage D ≥ +10pp Holm-significant — F1), i.e. controls
A2/A3/A4 not explaining the delta via the OR-composite comparison; costs and latency
reported; and an independent re-run (fresh date, fresh task sample) reproducing the sign.
If Tier-1 is significant but Tier-2 is not, the permitted claim narrows to what the controls
explain (e.g. "verification dividend", "sampling dividend") — never "coordination". Absent
these: status stays `SUPERIORITY_NOT_PROVEN` with the numbers preserved.

## 10. Current blocker

`BLOCKED_ORCAMENTO` — awaiting explicit user approval of the ≤ USD 150 cap. All preparation
artifacts (this prereg, price-snapshot script, re-derivation memo, judge/as-served
mechanisms) are in place; no live arm may start before the gate clears.

## 11. Amendment log (pre-execution only)

All amendments below were made BEFORE any A07 arm executed (execution gate still closed at
amendment time), which is the only window this document allows for estimand-level changes.

| # | Date | Finding fixed | Change | Sections touched |
|---|---|---|---|---|
| 1 | 2026-10-23 | **F1** | Primary estimand restructured into two tiers; Tier-2 "coordination dividend" (`CD = D_arm − D_{A1∧A2∧A3∧A4}` OR-composite control) is now the claim-bearing estimand; A1–A4 reclassified from secondary context to confirmatory attribution controls; program-level claim (§9) re-keyed to Tier 2. | §1, §2, §9 |
| 2 | 2026-10-23 | **F2** | Explicit power calculation added: 40×2 (80 paired obs) ≈ 37% power for +10pp MDE — flagged `UNDERPOWERED_FLOOR`, detectable effect ≈ +17pp; 40×3 (240 obs) ≈ 80% power and becomes the default if budget allows; alternative allocations tabulated. Post-hoc observed power may not upgrade claims. | §6, §8 |
| 3 | 2026-10-23 | **F3** | Rep-collapse rule frozen: confirmatory McNemar runs on AND-collapse (all reps correct); OR-collapse and per-rep pooling declared as non-confirmatory sensitivity analyses; errors count as incorrect (ITT), no rep dropped. | §8 |
| 4 | 2026-10-23 | **F4** | Non-inferiority margin frozen at −5pp (one-sided 95% CI lower bound of A9−A8 > −5pp, α = 0.05 one-sided) as a hard precondition for any Pareto/"equally good, cheaper" claim. | §8 |
| 5 | 2026-10-24 | **External deep dive v3 (no-op for A07)** | External-evidence ledger amendment: the 5 audited external repos (DeepInfer@9bd9cf24, OpenSandbox@88014e18, deer-flow@505c33c7, laya@6f0496f7, kimi-k3-in-c@81bb6c23) provide NO causal lift evidence — H06 rejected at source (EPLB is load balancing, not error decorrelation); H07/H22/H36/H38 NOT_APPLICABLE_EXTERNO. No arm, estimand, task, budget, or Go/No-Go criterion changes; A0–A12 frozen as-is. Reinforces that A07 (this prereg) remains the ONLY path to the program-level causal claim. The S-f/M-h transferred instruments (AURC, per-bucket thresholds) are measurement tools, not evidence. | — (none) |
| 6 | 2026-10-28 | **Ceiling compression in the calibration probe** | Calibration probe re-balanced per §4 ("re-balanced **before** randomization, using calibration tasks outside 200–239"): new indices easy 117/120/123 (unchanged, A/A anchors), medium **131/132/133/134**, hard **146/150/152**. Blended expected A0 full-pass ≈ 66% (July frontier pool basis), centered in the 55–85% gate band. Strata shape (3E/4M/3H), parametric spec classes, estimands, arms, hypotheses, stopping rules, budget cap and analysis plan all UNCHANGED. Full rationale and per-task evidence in §12. Logged BEFORE any frozen code artifact was touched. | §4 (via this log; §4 text unchanged) |

No estimand, arm, task, or analysis change may be made after the first arm execution except
as a logged amendment that explicitly narrows (never widens) the claim.

## 12. Amendment #6 — calibration probe re-balancing (2026-10-28)

### Evidence (why the probe failed HIGH)

- Probe `fc73d16f` (A0 = gpt-5.6-sol, 10 July indices, 1 rep): **10/10 full objective pass,
  avg_q = 1.000, cost $0.0506** → gate failed HIGH (100% > 85%), main dispatch blocked by
  design. Replication with the second frontier pick (`89e2ffa1`): also 10/10.
- Both probes saturated **including** probe tasks where the July frontier pool does NOT
  saturate (133: pool 50%, 135: pool 71%), i.e. A0 is materially stronger than the July
  frontier pool — the July "easy" stratum (116–125) and the previous hard picks (148/151/154,
  pool 94%) carry zero discriminative signal for A0.
- Root cause: the July stratum 117–154 sampled by the probe is **integrally solved by the
  current frontier** (the pool's blended full-pass rate on the old probe is 83.9%, and A0
  exceeds the pool). This is exactly the contingency §4 anticipated and authorized a
  pre-randomization re-balance for.

### Per-task basis for the new picks

July window, 8-model frontier pool (luna, terra, gpt-5.4-pro, opus-4.8, gemini-3.1-pro
[±customtools], grok-4.5 [×2]), `quality_score ≥ 1.0` = full objective pass, n = 17 per task
in the dense strata. Tasks 136–145 excluded from selection (sparse July coverage, n ≤ 14).

| Tier | Index | Frontier full-pass | Role in probe |
|---|---|---|---|
| easy (116–125) | 117 | 100% | A/A anchor (July rate) |
| easy (116–125) | 120 | 100% | A/A anchor |
| easy (116–125) | 123 | 100% | A/A anchor |
| medium (126–135) | 131 | 63% | discriminative |
| medium (126–135) | 132 | 47% | discriminative |
| medium (126–135) | 133 | 50% | discriminative (retained from old probe) |
| medium (126–135) | 134 | 21% | discriminative (hardest medium) |
| hard (146–155) | 146 | 59% | discriminative |
| hard (146–155) | 152 | 65% | discriminative |
| hard (146–155) | 150 | 59% | discriminative |

Blended expected A0 full-pass (pool basis): (300 + 63 + 47 + 50 + 21 + 59 + 65 + 59) / 10
= **66.4%** — centered in the 55–85% gate band, with ~19 pp of headroom above the observed
old-probe A0-vs-pool gap to absorb an A0 stronger than the pool. Per-task binomial SE at
n=17 is ±12 pp; the 7 discriminative picks span 21–65%, so the gate verdict is driven by
real difficulty spread, not by saturated tasks.

### What is and is not changed

- **Changed:** the 10 probe indices in `A07_CALIBRATION_TASK_INDICES` (code mirror of this
  amendment). Strata shapes and July tier windows (116–125 / 126–135 / 146–155) preserved;
  all indices remain in the built-in verifiable set, outside 200–239.
- **Unchanged (parent hypotheses intact):** both estimand tiers, arms A0–A12, the 40
  confirmatory tasks (200–239), rep counts, AND-collapse McNemar, −5 pp NI margin, judge
  freeze, price-snapshot protocol, ≤ USD 150 cap, all stopping rules, and the 55–85% gate
  band itself.
- **Pre-registered fallback (only if the gate fails HIGH again):** swap 134 → 135 (71%),
  blended ≈ 71%. No further design iteration without a new amendment.
- The confirmatory arms have NOT executed; randomization has not occurred. This amendment
  stays inside the pre-execution window of §11.

## 13. Amendment #7 — band-robust probe re-pick after bidirectional band misses (2026-10-30)

### Evidence (why the probe missed the band in both directions)

- Fallback set (117/120/123, 131/132/133/135, 146/150/152) under A0 = gpt-5.6-terra:
  run `337e15fa` / `76c9fcbf` (2026-10-29): 10/10 completed, **avg_q = 0.500** — gate failed
  LOW (< 55%). Anchors 1.0 (health OK); terra passed 131+133 of the 7 discriminative picks.
- Same fallback set under A0 = gpt-5.6-luna: run `e4a80587` (2026-10-30 06:04Z): 10/10
  completed, **avg_q = 0.900** — 9 picks at 1.0, only 152 = 0.0. This is on the HIGH side of
  the 55–85% band (above the 85% ceiling; exactly at the §4 ">90% re-balance" line boundary).
  The 55–85% verdict for 0.900 is treated as a HIGH failure for conservatism: the band
  ceiling exists to prevent ceiling compression in the confirmatory arms.
- Registration note: the Amendment #6 fallback (134 → 135) was pre-registered **only for a
  HIGH failure** and was executed after a LOW failure (terra) under owner GO 2026-10-29.
  That extension is hereby registered retroactively as part of this amendment's evidence
  trail; no run data was discarded or re-scored.
- The July pool itself is descalibrated for current models: the same pool puts terra at
  ~20 pp below and luna ~19 pp above their respective blended expectations (0.664–0.714).

### Per-task basis for the new picks

July window, 8-model frontier pool, recomputed from production `experiment_executions`
on 2026-10-30 (frozen phase, `quality_score ≥ 1.0`), n = 23–29 per task:

| Tier | Index | Pool full-pass | Role in probe |
|---|---|---|---|
| easy (116–125) | 117 | 100% | A/A anchor (July rate) |
| easy (116–125) | 120 | 100% | A/A anchor |
| easy (116–125) | 123 | 100% | A/A anchor |
| medium (126–135) | 134 | 13% | discriminative (hardest available) |
| medium (126–135) | 133 | 42% | discriminative |
| medium (126–135) | 131 | 48% | discriminative |
| medium (126–135) | 132 | 48% | discriminative |
| hard (146–155) | 146 | 41% | discriminative (hardest available) |
| hard (146–155) | 152 | 43% | discriminative (the only pick luna missed, e4a80587) |
| hard (146–155) | 150 | 50% | discriminative |

Blended pool basis: (300 + 13 + 42 + 48 + 48 + 41 + 43 + 50) / 10 = **58.5%**.

### Design property: band robustness under both A0 regimes

- If A0 keeps luna's observed ~+19 pp edge over pool → expected ≈ **0.78** (in band).
- If A0 regresses to pool level (terra-like) → expected ≈ **0.585** (in band, ≥ floor).
This is the property Amendment #6 lacked: its picks assumed the A0-pool gap, not both
directions of it, and missed the band with different models on the same set.

### What is and is not changed

- **Changed:** the 10 probe indices in `A07_CALIBRATION_TASK_INDICES` (code mirror of this
  amendment). Strata shape (3E/4M/3H) and July tier windows (116–125 / 126–135 / 146–155)
  preserved; all indices remain in the built-in verifiable set, outside 200–239.
- **Unchanged (parent hypotheses intact):** both estimand tiers, arms A0–A12, the 40
  confirmatory tasks (200–239), rep counts, AND-collapse McNemar, −5 pp NI margin, judge
  freeze, price-snapshot protocol, ≤ USD 150 cap, all stopping rules, and the 55–85% gate
  band itself.
- **If this probe also fails the band:** no further probe re-pick without a new amendment.
  The honest outcomes are then (i) A0 pinned to the model whose calibration lands in-band,
  documented as an A0-identity amendment, or (ii) the calibration verdict stands as
  `NOT_CALIBRATED` and the main dispatch stays blocked.
- The confirmatory arms have NOT executed; randomization has not occurred. This amendment
  stays inside the pre-execution window of §11.

## 14. Amendment #8 — discriminative-core calibration gate with repeated measurement (2026-10-31)

### Trigger

Amendment #7's probe (run `0206ec5d`, A0 = gpt-5.6-terra, dispatched 2026-10-30 23:15Z via
run 41143362217) completed 10/10 with **avg_q = 0.900** (cost $0.0313) — above the 85%
ceiling. This is the **second consecutive band miss** (terra 0.500 LOW; luna 0.900 HIGH),
invoking #7's own no-re-pick clause. A new amendment is therefore the only lawful path
forward; this is it, drafted for owner GO.

### New evidence collected 2026-10-31 (read-only production probes)

Per-task A0 history across ALL FOUR completed calibration runs (aggregate full-pass):

| Index | Tier | Pool (8-model frontier, n=23–30) | luna | sol | terra | A0 aggregate |
|---|---|---|---|---|---|---|
| 117 | easy | 100% | 2/2 | 1/1 | 2/3 | 5/6 |
| 120 | easy | 100% | 2/2 | 1/1 | 2/3 | 5/6 |
| 123 | easy | 100% | 2/2 | 1/1 | 2/3 | 5/6 |
| 131 | medium | 50% | 1/1 | — | 2/3 | 3/4 |
| 132 | medium | 50% | 1/1 | — | 1/3 | 2/4 |
| 133 | medium | 44% | 2/2 | 1/1 | 2/3 | 5/6 |
| 134 | medium | 13% | — | — | **0/3** | **0/3** |
| 146 | hard | 43% | 1/1 | — | 1/3 | 2/4 |
| 150 | hard | 52% | 1/1 | — | 1/3 | 2/4 |
| 152 | hard | 45% | **0/1** | — | 1/3 | **1/4** |

Two conclusions, both load-bearing:

1. **Index re-pick is exhausted.** The Amendment #7 set already sits on the July frontier:
   134 (terra 0/3) and 152 (A0 1/4) are the only indices the current frontier consistently
   fails; every other index in the 126–135/146–155 windows is pool-easier (next-hardest:
   155 48%, 127 52%, 150 52% — already selected or A0-passed in the original-probe runs).
   No re-pick of indices within the frozen July windows can move the blended metric.
2. **Single-rep binary measurement is the bottleneck, not selection.** Terra's aggregate
   ANCHOR rate is 6/9 (100%-pool tasks) and 152 flips 0↔1 across identical runs. The
   blended metric at n=10×1 has 0.1 granularity with binomial noise on every task — it
   cannot resolve a 30 pp band, and it is anchor-dominated: terra's discriminative-core
   accuracy on the very set that "failed HIGH" is ≈ 8/21 ≈ 0.38, while its blended was 0.90.

### Change: gate basis moves to the discriminative core, measured ×3 reps

- **Probe indices: UNCHANGED** (the ten indices above; strata 3E/4M/3H preserved). No
  better candidates exist inside the frozen windows — documented above.
- **`repetitions`: 1 → 3** in the `a07-calibration` config (30 execs, warmup 0; observed
  per-exec cost ~$0.003 → ~$0.09 total, inside the $8 config cap).
- **Gate (replaces the single-rep blended 55–85% band):**
  - **HEALTH** — easy anchors (117/120/123) aggregate **≥ 6/9** across the 3 reps.
    A lower aggregate indicts provider/judge/checker health, not difficulty.
  - **DISCRIMINATION** — the discriminative core (134/133/131/132/146/152/150; 21
    observations) must land in **[0.20, 0.85]**. Above 0.85 → ceiling compression risk
    (tasks too easy for the frontier — the risk the original ceiling existed for);
    below 0.20 → floor effect (arm differences cannot express; also indistinguishable
    from systemic failure, which the anchor gate separately covers).
- **A0 identity:** the verdict is per-elected-A0 (`frontier[0]` at dispatch time) and is
  recorded in the run report. Both observed A0 candidates are pre-registered: terra core
  ≈ 0.33–0.48, luna core ≈ 0.62–0.86 (luna's 134 is unobserved; pool 13% bounds it low,
  but a perfect-134 luna would land ≈ 0.857, marginally above ceiling — recorded here as
  a known boundary sensitivity rather than hidden).
- **Rationale for retiring the blended band:** it assumed A0 ≈ pool + modest edge and
  anchors at 1.0; the accumulated data shows the frontier now splits BOTH ways around
  any achievable narrower band (terra sits below the floor on the core, luna near the
  ceiling), and the anchors neither sit at 1.0 nor carry health information at n=1. The
  core basis measures exactly what §4's gate was created to measure: can the task pool
  still discriminate the frontier, and is the measurement system healthy.

### What is and is not changed

- **Changed:** the calibration gate definition (basis, reps, band) in the `a07-calibration`
  config and this prereg. Code mirror: `buildA07Calibration` in
  `api/src/core/experiment/c3-experiment-configs.ts`.
- **Unchanged (parent hypotheses intact):** the ten probe indices, both estimand tiers,
  arms A0–A12, the 40 confirmatory tasks (200–239), rep counts, AND-collapse McNemar,
  −5 pp NI margin, judge freeze, price-snapshot protocol, ≤ USD 150 cap, all stopping rules.
- **Finality clause:** if the Amendment #8 gate also fails, the calibration verdict stands
  as `NOT_CALIBRATED`, the main dispatch stays blocked, and no further amendment may
  re-pick, re-band, or re-weight within the July windows — the only lawful next step is
  authoring a NEW calibration pool (fresh tasks outside 100–155) via a new amendment.
- The confirmatory arms have NOT executed; randomization has not occurred. This amendment
  stays inside the pre-execution window of §11.

## 15. Amendment #9 — DRAFT: the protocol reconciled with what the code does (2026-11-28)

**Status: DRAFT, not in force.** Written by the audit follow-up (R1-14) from the audit CFM-V6 (`reports/audits/cfm-v6-2026-11-27-1f982b79/deep/CI4.md`, findings CI4-F05, F06, F08, F12), the code on this branch and the ledger. It is only in force when the owner records the SHA-256 of this file in section 9 of `reports/audits/CFM-V2-RECONCILIATION-LEDGER.md`; until then `experiment-admin.yml` refuses to dispatch an `a07-*` run. Everything below narrows or corrects. Nothing widens a claim.

### 15.1 The window of section 11 is closed

Section 11 allows estimand-level changes only before the first arm executes. The ledger (section 8) records two `a07-singles` executions on 2026-11-02 (run `86145643`: 185 of 240 requests failed with HTTP 429; `5a7b8ce5`), both infra-dead. Tasks 200-239 have therefore been exposed to arms A0 and A0b, and this amendment is registered after that exposure. It is a correction and a narrowing, not a pre-execution amendment; the first valid result still has to come from a run that starts under a hash recorded in the ledger.

### 15.2 Where the implementation differs from sections 1-8

| # | Pre-registered | What the code does (`api/src/core/experiment/c3-experiment-configs.ts`, `reports/experiments/a07-analysis.py`) | Consequence |
|---|---|---|---|
| 1 | A1: A0 with the same tools the collective gets (Tier-2 control) | No A1 arm exists | Tier 2 cannot be computed as written; §2 F1 note: dropping a control narrows the program claim to `SUPERIORITY_NOT_PROVEN` |
| 2 | A2: A0 plus a verifier loop (generate, check, repair once) | A2v: critique-repair forced over the pool [A0, A0b], a two-family collective, not a single model with a verifier | It is not the attribution control for verification: it already coordinates two families |
| 3 | A3: A0 retries at the same $/token budget as A8 | A3n: majority of the extracted answer over A0's 3 repetitions, computed offline | Fixed at 3 samples, not matched to A8's spend |
| 4 | A4: best-of-N of A0 with verifier selection, N sized to A8's budget | A4v-approx: any of A0's 3 repetitions passes the checker, offline | N = 3 regardless of budget; the code comment says it under-estimates a runtime selector |
| 5 | A8 (production) and A9 (branch with the A07 preparation work) are two arms | A8 and A9 collapsed into one: the program PRs did not change the runtime | Only the production-baseline comparison exists; no A9 claim |
| 6 | One blocked-randomized execution (arm-major, task order shuffled per block, seed committed) | Four separate configs (`a07-calibration`, `a07-singles`, `a07-consensus`, `a07-critique-repair`), each with its own budget | The randomization seed and byte-identical prompts per arm are not recorded in one artifact; not verified here |
| 7 | Difficulty mix about 40% medium/hard | 18 low, 20 medium, 2 high (code comment, amendment recorded only in the run report) | Easier than the nominal mix on the hard end; ceiling compression risk |
| 8 | Calibration gate 55-85% (§4), replaced by amendments #6, #7, #8 | The configs implement #8; the analysis script still applied the 55-85% band over all observations (fixed, see 15.4) | Resolved in code |
| 9 | Per-protocol analysis from `models_used` (§3.3) | The analysis script reads only answer tails | Not implemented: results are ITT only, and an arm silently served by another model cannot be separated |
| 10 | Status `BLOCKED_ORCAMENTO` | The ledger records the approval of 2026-10-23 and the executions of 2026-11-02 | The status block above is corrected; section 10 is superseded by this table |

### 15.3 Corrections of numbers

- **Power.** Exact McNemar, assumptions of §8 (discordant fraction 0.30, p10:p01 = 2:1, a true +10pp): 40 pairs give **13%**, 80 pairs 29%, 160 pairs 60%, 240 pairs 79%. With the AND-collapse of §8 the paired sample is the 40 tasks, not tasks times repetitions, so "40 × 3 = 240 paired observations ≈ 80%" and "≈ 37% at 80 observations" are wrong for the confirmatory test. With 40 pairs, 80% power needs a true effect of about **+25 pp**. A null result at this size is not evidence of no effect, and the +10 pp minimum relevant effect cannot be confirmed with 40 tasks. `a07-analysis.py` now computes and prints this for the observed number of pairs.
- The non-inferiority margin (§8, F4) is unchanged; with 40 pairs the one-sided interval on the difference is wide, so non-inferiority is unlikely to be shown.

### 15.4 What changed in the analysis script (tested in CI by `scripts/ci/test_a07_analysis.py`)

1. Intention to treat as §8 states it: degraded, contaminated and failed rows are failed repetitions (they were dropped), a planned repetition with no row is a failure (`--reps`, default 3), and a task an arm never attempted is listed instead of disappearing. A task with `[pass, DEGRADED, DEGRADED]` is a failure under AND-collapse.
2. Exact McNemar power for the number of pairs, replacing the hard-coded text.
3. The calibration gate of Amendment #8 (anchors at least 6 of 9; discriminative core in [20%, 85%]), degraded and missing observations counted as failures.
4. Collective arms are checked against the price snapshot through `models_used`; an export without that column says the prices were not verified.
5. The SHA-256 of the protocol, the answer specs (dataset), the checker, the script and every input file is printed and written to the `--artifact` JSON.

Not done: the per-protocol (as-served) analysis of §3.3.

### 15.5 Decisions that are the owner's

1. **Ladder.** Either implement A1-A4 as written (A1: A0 plus the collective's tools; A2: A0 plus a verifier loop; A3: A0 retries at A8's budget; A4: best-of-N sized to A8's budget), or accept the implemented ladder and narrow the claim to what it can support: a Tier-1 gross advantage of A8 over A0, with `A3n` and `A4v-approx` as approximate sampling and verification controls, no tools control, and **no coordination claim**.
2. **Size.** Either enlarge the confirmatory set to at least 200 paired tasks, or declare the real minimum detectable effect (about +25 pp at 40 tasks) before the next run.
3. **Record the hash.** Approve the text of this file by adding its SHA-256 to the ledger (section 9). Without that line no `a07-*` dispatch is accepted.

