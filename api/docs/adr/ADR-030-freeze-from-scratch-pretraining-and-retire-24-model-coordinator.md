<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# ADR-030: Freeze from-scratch pre-training and retire the 24-model coordinator — build the Collective Foundation Model by distillation

**Status**: Proposed (the decision is the owner's; this document carries the recommendation and the evidence)
**Date**: 2026-11-28
**Context**: Audit CFM v6 (2026-11-27), roadmap item R1-45. The owner has decided that the Collective Foundation Model (CFM) is a premise of the product: it must exist, and the collective's outputs must be usable to train it and to run the collective itself (decision D3, `reports/audits/cfm-v6-2026-11-27-1f982b79/08_DECISOES_DO_OWNER.md`). The question this ADR answers is *how*.
**Related**: R0-32 (teacher collection suspended), R0-33 (opt-in), R1-44 (trace v2), R3-26 (distillation), R3-27 (conditional pre-training track), G4 (gate to spend GPU on training); `model-stack/INTEGRATION_CONTRACT.md`, `model-stack/docs/coordinator-stable-24.md`, `model-stack/registry/models/catalog.yaml`, `api/docs/training-data-export-schema.md`; audit findings MS1-F01, MS3-F01, MS3-F05, MS2-F16, MS4-F02, MS4-F17, MS4-F19, OP041-F08.

## Context

### What exists

| Piece | State | Evidence |
|---|---|---|
| Own pre-trained weights (`ailin-1b/3b/7b`) | None. The only checkpoint is a 17,504-parameter smoke model trained for 20 steps on random tokens (loss 5.5400 → 5.5395, the chance level for a 256-symbol vocabulary is 5.545). The catalog lists `ailin-1b` as `development` and `ailin-3b`/`ailin-7b` as `planned`. | MS1-F01 (`model-stack/smoke-run/eval_report.json`) |
| Pre-training code | Scaffold with defects that stop a real run: no tokenization/packing stage, a launcher that trains a stock `LlamaForCausalLM` instead of the project's architecture, an LR schedule that advances N times faster on N GPUs, no restore of the data position on resume. | MS1-F03, MS1-F04, MS1-F05, MS1-F09 |
| Coordinator `coord-stable-24` | 24 "models" that are YAML descriptions of LoRA adapters over external bases (TinyLlama, Mixtral-8x7B, DBRX, Phi-3.5, Qwen2.5). `REAL_ENSEMBLE` mode raises `NotImplementedError`. The trainer cannot train the four encoder students it declares. Its serving plan needs up to 190 GB of VRAM. | MS3-F01, MS2-F16, MS4-F17 |
| What the coordinator would be trained on | A label produced by `TEACHER_PROXY`: a generic `model: "auto"` chat completion that is shown only metadata (turn number, counts) and not the vocabulary the prompt asks it to use. The heuristic it is compared to returns a constant at each of the four call sites (`planner` at turn 1 of tri-role, `moderator` in debate, `synthesizer` in consensus, `coordinator` in expert-panel). A student trained on this learns a constant. | MS3-F05, MS4-F02 |
| Value of what the coordinator decides | The decision it replaces (the role of turn 1) comes from a fixed state machine. The strategies do not read the coordinator's answer: the shadow wire is fire-and-forget and the live path has no caller. | OP041-F08 |
| Where the collective's measured gain comes from | An objective verifier plus selection, not voting: +0.313 over the best single model on verifiable tasks. At that gain the collective costs US$ 0.17–0.47 per execution against US$ 0.0002–0.0006 recorded for a flagship single call, so "equal or lower cost" is not met without early exit and distillation. | MS4-F19 (`reports/experiments/c3-frontier-report-9590ff41.md`) |
| Learned routers in the literature | Frequently do not beat "best single model" or "cheapest that passes" (LLMRouterBench, "The Routing Plateau"). The robust design is a small classifier or kNN over prompt embeddings with calibrated cost-aware decisions. | MS4 §4 (search summaries, not full papers) |

### Cost of the path the repository is on

The plan for 24 students estimates US$ 10–25 thousand of training and up to 190 GB of VRAM to serve a decision that today is deterministic. Pre-training a 1B model from scratch costs tens of thousands of dollars and a 7B model hundreds of thousands (MS4 §6.5, order-of-magnitude estimates that have to be recomputed with real quotes), plus the data pipeline, evaluation and serving work that does not exist yet, to produce a model that has to beat open weights available today at no training cost.

### The premise the owner set

The CFM is not up for removal. The traces and the verified outputs of the collective are the asset that cannot be bought. What this ADR decides is the form the CFM takes and what is *not* built to get there.

## Decision

**Recommended (for the owner's decision): freeze from-scratch pre-training, retire the 24-model coordinator, and build the CFM as a set of components learned from the collective's own accepted outputs, on open base weights.**

1. **Freeze from-scratch pre-training (`ailin-1b`, `ailin-3b`, `ailin-7b`).** The code stays in the repository as research tooling (R3-27, conditional). The catalog and the README stop promising `ailin-3b` and `ailin-7b`: both are `frozen`, not eligible for promotion, and `ailin-1b` is marked a research track. No document or response metadata may name an own model as available until a checkpoint exists with a recorded evaluation (the condition in MS1-F01).
2. **Retire the 24-model coordinator.** `coord-stable-24`, its `TEACHER_PROXY` collection (already suspended by R0-32) and its 24 configs are not built further. The `/v1/ensemble/decide` HTTP contract and the client with its circuit breaker stay: they are a reasonable seam for the learned router below. If a coordination component is wanted, it is *one* classifier or kNN over prompt embeddings that predicts, per request, P(success) and cost per (model, strategy), trained on traces with propensity (R2-07), and it replaces the fixed role heuristics only after the promotion gates of R2-09.
3. **Build the CFM by distillation.** A 7–14B open-weights base with a pinned revision, fine-tuned with SFT on collective outputs *accepted by the verifier* and DPO on (accepted, rejected) pairs from the same request (R3-26). It enters production as a cheap rung of a cascade: when the verifier rejects its answer, the request escalates to the collective. The label is always the outcome of a verification, never an opinion of a model about metadata (D3, point 3).
4. **Data enters only through the consent-filtered export.** The dataset builder (`model-stack/data/feedback/dataset_builder.py`) reads only the export that already applied the organization's opt-in (R0-33), keeps the provenance of every example (tenant key, consent version, label source, provider and model that produced the text), records the license and the SHA-256 of every file in its manifest, and by default refuses to use the output of a provider whose terms have not been reviewed (D3, point 1).
5. **A numeric go/no-go to train anything.** Nothing is trained on teacher-style labels, and no GPU is spent on a learned component, until the label of each decision cell has more than 1 bit of entropy and a majority class at or below 95% on at least 7 days of traces (`model-stack/data/feedback/label_entropy.py`), and until gate G4 of the roadmap holds (opt-in and lineage in force, clean data, an evaluation that can be satisfied, the verifier and the router already showing gain).

## Alternatives considered

**A. Keep the plan: pre-train `ailin-1b` → `3b` → `7b` from scratch and train the 24 students on teacher labels.** Rejected. It spends the largest budget on the two parts with the weakest evidence: weights that must beat free open weights, and a coordinator whose training label is a constant. The audit found the pre-training pipeline unable to complete a real run.

**B. Fix only the coordinator: keep the 24 but give the teacher the prompt and an outcome label.** Rejected. It fixes the label and keeps the cost: 24 students with up to 190 GB of VRAM for a per-request decision a small classifier covers, over bases from 2023–24, assuming independent errors that were never measured. If a learned coordinator is wanted, decision 2 above gets it at a hundredth of the cost.

**C. Drop the CFM and keep the orchestrator with bandits.** Rejected by the owner (D3). It is the honest description of the system today ("orchestrator with bandits", MS4 §6) and it stays the fallback if the learned components do not pass their gates.

**D. Fine-tune an open base on the collective's outputs (recommended).** The collective's gain is verified selection; distilling verified outputs transfers that gain into a model that serves a share of the traffic at the cost of one model. It is the path with the evidence (MoA alignment and multi-agent debate distillation in the literature, MS4 §4) and it reuses what exists: the SFT/DPO/GRPO trainers, the eval runner, the promotion policy in `evals/thresholds.yaml`, the replay and calibration code, and the opt-in export.

**E. Buy the capability: route to the best commercial model and stop training.** Not an alternative to the premise (the CFM must exist), but it is the baseline every learned component has to beat on cost per successful task: "best single model" and "cheapest that passes" are mandatory baselines in the promotion gates (R2-09).

## Consequences

**Positive**
- The training budget goes where the evidence is: verifiers (R2-02, R2-04), a small router (R2-07), and distillation of verified outputs (R3-26).
- Nothing public or documented promises weights that do not exist.
- The exported data already carries what distillation needs: prompt, candidates, label with its source, decision, outcome, consent (R1-44).
- Compute for the first learned component is CPU or less than one GPU-day (MS4 §6.5, M1); for distillation a few thousand dollars per cycle with LoRA, against tens to hundreds of thousands for pre-training.

**Negative and costs**
- The CFM is a fine-tuned third-party base: its ceiling is set by that base's license and quality, and the license of the chosen base must allow commercial use and derivatives (to be checked before the base is chosen).
- Distilling the outputs of commercial providers raises a contractual question the repository cannot answer: many providers restrict using outputs to develop competing models. The builder's default (refuse unreviewed providers) makes the question explicit, and it needs legal review per provider before the first training run (owner action).
- The data volume is small today (283 usable executions in the last replay artifact, MS4-F09): distillation waits for traces to accumulate under the opt-in. Starting the v2 capture early is what removes months from the wait; this is why R0-33 and R1-44 come first.
- `coord-stable-24` documents and configs remain in the tree until deleted; they are marked superseded and not removed here, so the history is reviewable.

**Operational**
- `CI_ENSEMBLE_COORDINATOR_ENABLED` stays `false`; turning it back on needs a redefined task and the entropy report to pass.
- `model-stack/model/configs/ailin-3b.yaml` and `ailin-7b.yaml` and the per-family thresholds in `evals/thresholds.yaml` are kept as inert research configuration.

## Reopening criteria

This decision is reopened (to bring back from-scratch pre-training, R3-27) only if **all** of the following hold:

1. A distilled model on an open base, trained on at least one full cycle of verified collective outputs, shows a quality ceiling that is attributable to the base and not to the data: the gap to the collective on the verifiable task classes does not close with more or cleaner data, on a pre-registered test separated in time.
2. No open-weights base of 7–14B with a license that allows the use clears the quality bar for the cascade rung at the target cost.
3. G4 holds: opt-in and lineage in force, data free of contamination, PII and license problems (R3-21), an evaluation that can be satisfied (R3-23), entropy of the label above 1 bit per decision, and a computed budget for the from-scratch run that the owner approves.
4. A proof run (100–300M parameters, 1–5B real tokens) shows a validation-loss curve within 5% of an open baseline of similar size.

The coordinator is reopened (a *single* learned router, never 24) when the traces carry propensity and the router beats "best single model" and "cheapest that passes" off-policy with the lower bound of the 95% interval above zero (R2-09).

## Numeric go/no-go for training (criterion of R1-45)

| Condition | Measured by | Threshold |
|---|---|---|
| Label carries information | `label_entropy.py`, per (strategy, decision type) | majority class ≤ 95% and entropy > 1 bit, over ≥ 7 days and ≥ 200 usable traces per cell |
| Data may be used | export manifest | `consent.policy = opt-in`, `pii.status` ∈ {`clean`, `redacted`} with the measured residual rate under the limit |
| Label is ground truth | trace `label` | `objective = true` and `weak = false` (verifier or task-specific evaluator), not a judge's opinion |
| Dataset is traceable | dataset manifest | every file has a license and a SHA-256; the producer providers were reviewed or the unreviewed override is recorded |
