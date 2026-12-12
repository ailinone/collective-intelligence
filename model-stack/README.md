<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# ailin-1 Model Stack

> **STATUS (2026-11-28): SCAFFOLD. THERE ARE NO TRAINED `ailin-1` WEIGHTS AND NO COORDINATOR ENSEMBLE IN OPERATION.**
>
> - The only checkpoint in this repository is `smoke-run/checkpoint/model.safetensors` (71,128 bytes; model `ailin-micro`; 17,504 parameters), produced by a 20-step CPU smoke run on random tokens (`scripts/smoke_train_cpu.py`). Its loss went from 5.5400 to 5.5395, the level of chance for a 256-token vocabulary (ln 256 = 5.545). It shows that the pipeline runs, not that a model exists. The repository holds no `tokenizer.json`, no tokenized dataset and no registered checkpoint of the 1B, 3B or 7B family; `registry/models/catalog.yaml` lists `ailin-1b` as `development` and the 3B and 7B as `planned`.
> - The 24 "models" of `coordinator-stable` are YAML descriptions of planned fine-tunes of external open-weight bases. None has been trained. `REAL_ENSEMBLE` mode of `serving/aggregation/coord_serving.py` raises `NotImplementedError`, and its decision endpoint answers 501 in that mode. Until 2026-11-28 the production compose defaulted `COORD_SERVING_MODE` to `TEACHER_PROXY` (the coordinator service called the gateway itself for each "decision") with the shadow collector on, so the decision was collected as training data and never drove a response. The collection is now suspended (R0-32): the coordinator is off by default in the api and the worker, and `COORD_SERVING_MODE` defaults to `MOCK_CASCADE`.
> - Everything below describes the target process and the code that exists for it. Statements in the present tense about training, serving or promotion describe intent, not an operating system. Nothing in this stack has been measured against a frontier model.


Foundation model training, alignment, and serving stack integrated with the
`ailin.one/ci/api` orchestration gateway.

## Status

There are no own trained weights. The only checkpoint in the repository is a
17,504-parameter smoke model (`smoke-run/`), and no model of this stack is served
to the gateway. `ailin-3b` and `ailin-7b` are frozen and `ailin-1b` is a research
track (`registry/models/catalog.yaml`). The proposal is to freeze from-scratch
pre-training and to retire the 24-model coordinator (`coord-stable-24`), and to build
the Collective Foundation Model by fine-tuning an open base on outputs of the
collective that a verifier accepted, using only data of organizations that opted in.
The decision, its alternatives and the criteria to reopen it are in
`api/docs/adr/ADR-030-freeze-from-scratch-pretraining-and-retire-24-model-coordinator.md`
(status: Proposed, pending the owner's decision). Until it is decided, the
pre-training and coordinator code below is research tooling.

## Architecture

```
model-stack/                 ci/api/
  data/ ──────────────────> datasets + manifests
  tokenizer/ ─────────────> vocab + encoding config
  model/ ──────────────────> architecture + configs
  pretraining/ ────────────> distributed training
  alignment/ ──────────────> SFT → DPO → Safety → Tool-use
  serving/ ────────────────> vLLM OpenAI-compatible ──> own-model adapter ──> orchestration engine
  registry/ ───────────────> checkpoints + promotions
  evals/ ──────────────────> benchmark suite ──────────> post-deploy-eval gates
  flywheel/ ───────────────> failure capture + replay
  experiments/ ────────────> tracking + ablations
```

## Integration with ci/api

The model stack exposes models via an OpenAI-compatible serving endpoint
(vLLM). The `ci/api` gateway consumes this through the `own-model` provider
adapter (`api/src/providers/own-model/`), making own models available
alongside third-party providers in the orchestration engine.

### Promotion flow

Target design: the gateway's `own-model` adapter is not wired into routing yet (see
`INTEGRATION_CONTRACT.md`, "Wiring status"), and no checkpoint exists to promote.

1. Training produces checkpoint → registered in `registry/checkpoints/`
2. Checkpoint evaluated by `evals/runner.py` against benchmark suite
3. Champion/challenger comparison in `registry/champion-challenger/`
4. Promoted checkpoint deployed via `serving/rollout/deploy.py`
5. Post-deploy eval gates in CI verify quality regression
6. Gateway `own-model` adapter picks up new version automatically

## Quick start

```bash
# Install dependencies
cd model-stack
pip install -e ".[dev]"

# 1. Prepare data
python -m model_stack.data.ingestion.ingest --source ./raw --format jsonl --output ./processed
python -m model_stack.data.dedup.lexical_dedup --input ./processed/data.jsonl --output ./deduped
python -m model_stack.data.curation.quality_filter --input ./deduped/data.jsonl --output ./filtered
python -m model_stack.data.contamination.detect_contamination --training-data ./filtered/data.jsonl

# 2. Train tokenizer
python -m model_stack.tokenizer.training.train_tokenizer --config tokenizer/configs/bpe_32k.yaml --corpus ./filtered/data.jsonl

# 3. Pretrain (research tooling: from-scratch pre-training is frozen, see Status)
# Needs data/pretrain/{train,val}: HuggingFace datasets saved with save_to_disk (an
# input_ids list per example). Missing or unreadable data is an error. For a smoke
# test only, --allow-synthetic-data trains on random tokens and marks the checkpoints.
accelerate launch --config_file pretraining/distributed/deepspeed_config.json \
  pretraining/launcher/train.py --config pretraining/configs/pretrain_1b.yaml

# 3b. SFT/DPO data from the collective's own outputs (no training happens here). Reads only
# the API's consent-filtered export: an extraction manifest that proves opt-in, a trace file
# whose SHA-256 matches it, a measured PII status that allows training. Keeps only answers an
# objective verifier accepted, excludes providers nobody cleared (--cleared-providers), and
# writes datasets + build-manifest.json with provenance, license, hashes and lineage.
python data/feedback/dataset_builder.py --export-dir /var/lib/ci/feedback-export \
  --output-dir ./datasets/feedback/2026-11-28 --cleared-providers ./cleared-providers.yaml \
  --guard-corpus ./gated-suites-test-items.jsonl

# 4. Align
python alignment/sft/train_sft.py --config alignment/sft/sft_config.yaml
python alignment/dpo/train_dpo.py --config alignment/dpo/dpo_config.yaml
python alignment/safety/safety_tuning.py --config alignment/safety/safety_config.yaml
python alignment/tool-use/tool_use_tuning.py --model ./checkpoints/safety
# GRPO with verifiable rewards (RLVR) — the 2026 post-training standard
python alignment/grpo/train_grpo.py --model ./checkpoints/tool-use \
  --config alignment/grpo/grpo_config.yaml \
  --dataset ./data/grpo_prompts.jsonl --output-dir ./checkpoints/grpo

# 5. Evaluate
# humaneval runs the code the model wrote: EVAL_CODE_SANDBOX=docker puts each
# completion in a throwaway container and fails if docker is missing (so does the
# default, auto; EVAL_CODE_SANDBOX=subprocess opts in to a hardened subprocess that
# is not an isolation boundary).
python evals/runner.py --model-path ./checkpoints/final --suites gsm8k,humaneval,safety,tool_calling

# 6. Serve
# Every route but /health needs the bearer token; the gateway sends it as OWN_MODEL_API_KEY.
SERVING_AUTH_TOKEN=<random value> python serving/runtime/serve.py --model-path ./checkpoints/final --port 8081

# 7. Register in gateway
# Configure OWN_MODEL_ENDPOINT=http://localhost:8081 in ci/api .env
```

## Directory structure

| Directory | Purpose |
|-----------|---------|
| `data/` | Ingestion, dedup, quality filtering, PII, contamination |
| `datasets/` | Manifests, lineage, registry |
| `tokenizer/` | BPE training and evaluation |
| `model/` | Architecture (transformer), configs, scaling laws |
| `pretraining/` | Distributed training, checkpointing, resume |
| `alignment/` | SFT, DPO, GRPO (RLVR), safety, tool-use, long-context |
| `serving/` | vLLM runtime, quantization, rollout/rollback |
| `registry/` | Model + checkpoint registry, champion/challenger |
| `evals/` | Benchmark suite (reasoning, coding, safety, etc.) |
| `experiments/` | W&B tracking, ablations |
| `flywheel/` | Failure capture, clustering, replay, promotion |
| `docs/` | Architecture, governance, policies |

## CI/CD integration

The model stack has its own CI workflow (`.github/workflows/model-stack-ci.yml`)
that runs on changes to `model-stack/`:

- **Lint + typecheck**: ruff + mypy (hermetic env, no ML stack)
- **Integration smoke**: real torch/trl/vllm on the runner — version
  contract enforcement, vLLM V1 API gates, a real 1-step GRPO run, and the
  2026-10 architecture checks (SDPA==math, cached-decode RoPE fix, YaRN)
- **Unit tests**: pytest on pipeline components + architecture
- **Eval gate**: benchmark suite must pass thresholds
- **Promotion gate**: champion/challenger must approve
- **Deploy gate**: blue-green with health verification

The validated dependency set for each refresh cycle is recorded in
`requirements-<YYYY-MM>.txt` (current: `requirements-2026-10.txt`).

The existing `ci/api` quality gates are extended to verify that the own-model
provider adapter can reach the serving endpoint.
