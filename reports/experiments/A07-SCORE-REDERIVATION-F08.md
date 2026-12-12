<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# A07 · Score re-derivation under the F08-aligned objective checker

> **STATUS (2026-11-28): COMPLETE for its scope, which is the scoring semantics of the checker. It does not validate the July headline.** "All published verdicts stand" in section 5 means the arithmetic is unchanged under the F08-aligned checker; it says nothing about who answered each single-arm row or about the answer key held by the consensus arm. Those analyses, with Wilson and task-clustered intervals, are in `reports/evidence/artifacts/frontier-2026-07-rederivation.md`.


**Status:** COMPLETE (re-derivation) · **Date:** 2026-10-23 · **Audit:** `cfm-v2-20261022-c7b6a09`
**Follows:** PR #856 (F08 — `c3-objective-checker.py` aligned to runtime extraction semantics)
**Scope:** July-2026 frontier campaign, pooled answer-tails of the 3 runs (frozen-phase rows only).

## 1. Why re-derivation was required

F08 (v1 finding A10-010) changed the checker's extraction/grading semantics to mirror the
runtime contract (`best-of-n-verifier.extractFinalAnswer` + `answer-check-resolver` +
`locale-number.ts`):

1. **last** numeric token instead of the first (runtime parity);
2. locale-aware number normalization (`40,3` → 40.3, `1.234.567` → 1234567) instead of
   naive comma-stripping (which graded `40,3` as `403`);
3. regex specs guarded against negated mentions (`this is not O(log n)` no longer passes
   the task-120 pattern).

Any score computed before F08 is therefore not comparable to any score computed after it.
Before comparing A07 arms to the July baselines, the historical scores must be re-derived
under the new checker — this memo freezes that re-derivation and its outcome.

## 2. Method

- **Inputs (unchanged, read-only):** the 3 pooled answer-tails CSVs of the July campaign —
  `c3-frontier-answer-tails-9590ff41.csv`, `c3-frontier-topup-answer-tails-f7b76768.csv`,
  `c3-frontier2-answer-tails-569ce880.csv` (30-task objective spec set: tasks 116–135, 146–155).
- **Old scores:** reproduced live with the pre-F08 checker recovered from git
  (`git show ed1b3019~1:reports/experiments/c3-objective-checker.py`) — output matches the
  published §3 leaderboard of `AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md` exactly
  (verified arm-by-arm before diffing).
- **New scores:** `python3 c3-objective-checker.py` (F08 version) on the same 3 CSVs.
- **Diff:** per-arm fail lists keyed by (file, task, arm, rep); rendering-only differences
  (e.g. extracted `2500` → `2,500`) ignored; only verdict flips are reported.

**Reproduce:**

```bash
cd reports/experiments && python3 c3-objective-checker.py \
  c3-frontier-answer-tails-9590ff41.csv \
  c3-frontier-topup-answer-tails-f7b76768.csv \
  c3-frontier2-answer-tails-569ce880.csv
```

## 3. Results — published (pre-F08) vs re-derived (post-F08)

| Arm | Published pass/fail | Published rate | Re-derived pass/fail | Re-derived rate | Δ |
|---|---|---|---|---|---|
| **consensus + verifier** | 37/1 | **97%** (n=38) | 37/1 | **97%** (n=38) | — |
| claude-fable-5 * | 15/0 | 100% (n=15) | 15/0 | 100% (n=15) | — |
| mythos-9b fork * | 15/0 | 100% (n=15) | 15/0 | 100% (n=15) | — |
| google/gemini-3.1-pro * | 14/1 | 93% (n=15) | 14/1 | 93% (n=15) | — |
| gpt-5.5-pro * | 14/3 | 82% (n=17) | 14/3 | 82% (n=17) | — |
| claude-opus-4-8 | 23/5 | 82% (n=28) | 23/5 | 82% (n=28) | — |
| expert-panel (no verifier) | 39/9 | 81% (n=48) | 39/9 | 81% (n=48) | — |
| gemini-3.1-pro | 24/6 | 80% (n=30) | 24/6 | 80% (n=30) | — |
| **blind-debate (no verifier)** | 27/8 | 77% (n=35) | **28/7** | **80%** (n=35) | **+1 pass** |
| **gpt-5.5-pro-2026-04-23** | 22/10 | 69% (n=32) | **21/11** | **66%** (n=32) | **−1 pass** |
| grok-4.3 | 25/12 | 68% (n=37) | 25/12 | 68% (n=37) | — |

Total fails are unchanged (55 → 55): one false-fail fixed, one format-artifact fail surfaced.
Degraded/contaminated counts unchanged for every arm.

## 4. The two flips, attributed

1. **blind-debate, task 118, rep 1 — false-fail FIXED (old checker bug).**
   The arm answered in French locale formatting (`40,3 %`). The pre-F08 naive comma-strip
   read the token as `403` and failed it; the spec is `numeric_equals 40.3 ± 0.2`. The F08
   locale normalization reads it correctly → pass. This is exactly the class of harness
   error F08 targeted: the model was right, the checker was wrong.

2. **gpt-5.5-pro-2026-04-23, task 117, rep 2 — format-artifact fail SURFACED.**
   Spec: `numeric_equals 98.41 ± 0.02`. The answer emitted `FINAL: 98.41%** **Note sur la
   vérification…` — numerically correct, but the number is glued to markdown separators and
   followed by French prose that contains later digit runs (`0.999 × 0.995 × 0.990`). Under
   last-token semantics (shared with the runtime verifier) the extraction lands on the
   trailing prose, not the answer → fail. **This is not a knowledge error; it is a
   presentation/extraction-robustness failure under the frozen protocol.** Notably the same
   semantics the runtime verifier applies — so the runtime would also miss this answer. A
   post-FINAL prose-handling improvement for the runtime extractor is a legitimate backlog
   candidate, but changing only the checker would re-diverge it from the runtime, which is
   the exact defect F08 fixed. No change made here.

## 5. Verdict

- **All published verdicts stand.** `consensus + verifier` remains 97% (37/38) — still the
  top arm among the n ≥ 30 pooled arms, still never selecting an objectively wrong answer
  across the 3 runs. Ordering is unchanged except blind-debate (77→80%) drawing level with
  gemini-3.1-pro, and gpt-5.5-pro-2026-04-23 (69→66%) remaining last-but-one.
- The July campaign's headline claim ("generation + objective verification lifts verifiable
  correctness") is unaffected by the re-derivation; the campaign still does **not** isolate
  multi-agent coordination as the cause (that is A07's job — see
  `A07-PREREGISTRATION.md`).
- Footnote: the separate c3-hb mini-run (`c3-hb-*-36183d17`, not pooled here) re-derives to
  consensus 91% and sensitivity-consensus 30% (max-cost stops) — unchanged from its own
  report; excluded from this pool by design.

**Evidence class:** `EXPERIMENTO_CONTROLADO` re-analysis on frozen raw artifacts
(read-only CSVs, deterministic checker, pre-registered spec set). No new model calls, no cost.
