<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Integration Contract: model-stack <-> ci/api

> **STATUS (2026-11-28): CONTRACT FOR A MODEL THAT DOES NOT EXIST YET.** No trained `ailin-1` checkpoint exists and no coordinator ensemble is in operation; see the status note of `model-stack/README.md`. The `own-model` adapter serves whatever an operator points its endpoint at.


## Overview

The model-stack produces trained model checkpoints that are served via an
OpenAI-compatible endpoint (vLLM). The ci/api gateway consumes this endpoint
through the `own-model` provider adapter, making own models available in the
orchestration engine alongside third-party providers.

Sections below describe the contract between the two sides. Where the code on
`origin/main` does not meet it yet, the section says so under a "Status" or
"Known gaps" heading. File and line references were verified against
`origin/main` at `00589a60` on 2026-11-06.

### Wiring status (ci/api side)

- Boot: `api/src/index.ts:837-849` imports `providers/own-model/own-model-registry`
  only when `OWN_MODEL_ENABLED === 'true'`, then calls `refreshOwnModels()` and
  `startOwnModelPolling()` (60 s default interval, `own-model-registry.ts:143`).
- `OWN_MODEL_ENABLED` is not set in `docker/docker-compose.production.yml`. It
  is set at runtime by the `setup-own-model` action of
  `.github/workflows/experiment-admin.yml:813-819` (`docker service update
  --env-add`, together with `OLLAMA_URL`, for a self-hosted Ollama service, not
  for the vLLM serving endpoint). Whether the running ci_api service has the flag
  set was not verified here.
- The flag also gates the C3 experiment arms (`c3-resolvers.ts:838-874`,
  `c3-experiment-configs.ts:390-407`). Those read own models from the `models`
  table (provider `own-model`, id prefix `own/`, or provider name starting with
  `ollama`), not from the in-memory registry (see the comment at
  `c3-experiment-configs.ts:381-388`).
- The registry is an in-memory map. `getOwnModels()` (`own-model-registry.ts:68`)
  has no consumer in `api/`, and nothing outside `own-model-adapter.ts` calls
  `OwnModelAdapter.chatCompletion`. Setting the flag populates the map but does
  not route traffic to the vLLM endpoint: triage and strategy selection cannot
  pick `own/*` models served through this adapter yet. The statements below about
  triage selecting `own/*` models and about the promotion flow are the target
  design, not current behavior.

## Interface

### Serving endpoint (model-stack -> ci/api)

The model-stack serving runtime MUST expose:

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/v1/chat/completions` | POST | Chat completions (streaming + non-streaming) |
| `/v1/completions` | POST | Text completions |
| `/v1/models` | GET | List available models |
| `/health` | GET | Health check (200 = healthy) |
| `/ready` | GET | Readiness check (200 = ready to serve) |
| `/metrics` | GET | Prometheus metrics |

Request/response format: OpenAI API compatible.

Authentication: every endpoint except `/health` answers 401 without
`Authorization: Bearer <SERVING_AUTH_TOKEN>`; the gateway sends the same value
as `OWN_MODEL_API_KEY`. `serve.py` refuses to start without the token (unless
`SERVING_ALLOW_UNAUTHENTICATED=true`, local use only), binds to `127.0.0.1` by
default, has CORS closed unless `SERVING_ALLOWED_ORIGINS` lists origins, and has
no HTTP shutdown route: deploy and rollback stop an instance with SIGTERM
through the pid file written by `--pid-file` (`serving/runtime/process_control.py`).
A Hub model id is served only at a commit SHA (`--revision` or
`registry/hub_revisions.yaml`), and `--trust-remote-code` is refused for a model
that is not in `registry/trust_remote_code_allowlist.txt`.

### Configuration (ci/api side)

| Env var | Required | Default | Description |
|---------|----------|---------|-------------|
| `OWN_MODEL_ENDPOINT` | yes | `http://localhost:8081` | Serving endpoint URL |
| `OWN_MODEL_API_KEY` | no | none | API key for auth |
| `OWN_MODEL_TIMEOUT` | no | `120000` | Request timeout (ms) |
| `OWN_MODEL_ENABLED` | yes | `false` | Enable own-model provider |

### Model identification

Own models are prefixed with `own/` in the gateway:
- Serving reports `id` as the last path segment of the `--model-path` it was
  started with (`serve.py:190`, served by `/v1/models` at `serve.py:372-384`).
  For a checkpoint directory named `ailin-1b-v0.1.0` the id is
  `ailin-1b-v0.1.0`. The registry name and version are not consulted.
- The adapter maps it to `own/<id>` (`own-model-adapter.ts:203`) and hardcodes
  `version: 'latest'` (`own-model-adapter.ts:214`), so the gateway-side entry
  never carries the real model version.
- Target: triage/strategy can select `own/*` models (not wired, see Wiring
  status).

### Promotion flow

Target design, not implemented end to end:

```
model-stack                          ci/api
  registry/champion-challenger
    └─ promotes checkpoint ──────> serving/rollout/deploy.py
                                     └─ starts new vLLM instance
                                     └─ health check
                                     └─ switch traffic ──────> own-model-adapter picks up
                                                                └─ orchestration engine routes
                                                                └─ bandit learns quality
                                                                └─ metrics flow to Grafana
```

What exists today:
- Promotion decision: the `promote` job in `.github/workflows/model-stack-ci.yml`
  (lines 455-508, `workflow_dispatch` with `action: promote-checkpoint`) downloads
  the eval report that `eval-full` uploaded (each job starts from a clean
  checkout), runs `flywheel/promotion/promote.py` and uploads the decision JSON.
  The script exits 1 when the candidate is rejected, which is what fails the
  step; the JSON carries a boolean `promoted`. It passes neither `--auto-promote`
  nor `--registry-path` (workflow lines 497-500), so it does not modify the
  registry.
- Registry mutation: only `promote_in_registry` (`promote.py:228-235`, reached
  with `--auto-promote` plus `--registry-path`, `promote.py:323-328`) or the
  `promote` command of the `registry.py` CLI (`registry.py:280`). Both call
  `ModelRegistry.promote`. No `registry.yaml` is committed in the repository.
- Deploy: `deploy.py` reads the registry YAML directly (`load_registry`,
  `deploy.py:210-213`), starts a green instance, health-checks and smoke-tests
  it, then stops blue with SIGTERM through its pid file. The version is the
  explicit `--model-version` argument; champion status is not read. No routing
  is changed: the code comment says "in production this would update a load
  balancer". The module docstring (`deploy.py:5-11`) lists "switch traffic" and
  "drain and stop the blue instance" as steps, but neither is implemented.
- ci/api: the adapter reads `OWN_MODEL_ENDPOINT` once when it is constructed
  (`own-model-adapter.ts:87-110`), so a port swap done by `deploy.py` is not
  picked up.

### Promotion concurrency

Nothing in this section is implemented. The facts below are the current state;
the requirements must be met before real (automatic) promotion is enabled.

**Facts (origin/main `00589a60`):**
- `ModelRegistry` loads the YAML once in `__init__` (`registry.py:90-93`) and
  keeps a snapshot in `self._entries`. `_save` (`registry.py:104-107`) rewrites
  the whole file from that snapshot with `Path.write_text`: truncate then write,
  no lock, no temp file, no `os.replace`. `promote` (`registry.py:121-145`)
  demotes the previous champion inside the same in-memory snapshot (lines
  133-138) and then calls `_save`. Two processes that loaded before either saved
  overwrite each other (last writer wins, the other change is lost), and a crash
  or a concurrent reader can observe a truncated file. Champion uniqueness holds
  only within one snapshot. There is no compare-and-swap on the current
  champion.
- `append_rollout_log` (`deploy.py:229-234`) is read-modify-write on
  `serving/rollout/rollout_log.json` (`deploy.py:37`): read the whole JSON list,
  append, `write_text` the whole file. Concurrent deploys can drop entries, and a
  truncated file makes the next `json.loads` raise.
- The traffic switch does not exist (`deploy.py:338-345`, see above).
- Stopping blue is a SIGTERM (uvicorn's own graceful shutdown); nothing waits
  for `serving_active_requests` to reach 0 beyond what uvicorn does.
- `/v1/models` exposes only the directory-derived id (`serve.py:190`,
  `serve.py:372-384`) and the adapter reports `version: 'latest'`
  (`own-model-adapter.ts:214`). A new weight set served under the same directory
  name is indistinguishable to the gateway: `refreshOwnModels` only updates an
  entry when status or version changes (`own-model-registry.ts:126`).
- The workflow concurrency group is per ref: `model-stack-${{ github.ref }}`
  with `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`
  (`model-stack-ci.yml:37-39`). Promotions dispatched from different refs run in
  different groups and are not serialized against each other.

**Requirements (not implemented):**
1. Global promotion lock: put the promotion job in a concurrency group that does
   not include the ref (for example `model-stack-promotion`, with
   `cancel-in-progress: false`), and take an equivalent host-level lock for the
   CLI paths.
2. Safe registry writes: take `flock` on a lock file around load, modify and
   save, reloading inside the lock instead of trusting the `__init__` snapshot;
   write to a temp file in the same directory and `os.replace` it into place;
   add compare-and-swap to `promote`, for example an `expected_champion`
   argument that raises when the current champion differs. Apply the same lock
   and atomic write (or switch to an append-only JSONL) to `append_rollout_log`.
3. Fencing: expose a version and checkpoint hash (sha) per model on `/v1/models`
   and have the gateway pin to the value it observed, so an instance serving a
   superseded checkpoint cannot answer under the new identity.
4. Draining: SIGTERM should flip `/ready` to 503, wait for
   `serving_active_requests` to reach 0 or a deadline, and only then exit.
   `deploy.py` should wait for that before reporting blue as stopped.
5. Per-version model id: serve and register each version under its own id
   (name plus version) instead of the directory basename, and replace the
   adapter's `version: 'latest'` with the reported version.
6. A real traffic switch (load balancer, DNS, or endpoint update with rollback)
   as the prerequisite for requirements 3 to 5 to have any effect.

### Readiness contract

The own-model serving endpoint MUST:
1. Return `/ready` 200 only when model is fully loaded and accepting requests
2. Return `/health` 200 when the process is running (even if model not loaded)
3. Block traffic until `/ready` returns 200

The ci/api gateway MUST:
1. Check `/ready` before routing first request
2. Check `/health` periodically (every 30s)
3. Mark own-model as unavailable if health check fails 3 consecutive times
4. Resume routing when health check succeeds again

**Status (origin/main `00589a60`):**
- Serving side is met. `/health` always returns 200 (`serve.py:344-346`),
  `/ready` returns 503 until the engine is loaded (`serve.py:348-352`), and the
  inference routes return 503 while it is not (`serve.py:391-392` for chat).
- Gateway item 1 is not met. `OwnModelAdapter.isReady()`
  (`own-model-adapter.ts:151-166`) has no caller; `chatCompletion` gates only on
  `isHealthy()` (`own-model-adapter.ts:234`), which polls `/health`. Since
  `/health` is 200 before the model is loaded, a loading instance reads as
  healthy.
- Gateway item 2 is met in effect: `healthCheckIntervalMs = 30_000`
  (`own-model-adapter.ts:104`), applied lazily when `isHealthy()` is called
  (`own-model-adapter.ts:168-173`) rather than by a timer.
- Gateway items 3 and 4: `checkHealth()` marks the provider unhealthy on the
  first failed probe (`own-model-adapter.ts:131-148`) and recovers on the next
  successful one. The consecutive-failure threshold is added by ci#1075.

### Metrics contract

**Verified against `model-stack/serving/runtime/serve.py` on 2026-11-06.** The
names below previously documented here (`own_model_request_total{model,
status}`, `own_model_request_duration_seconds{model, quantile}`,
`own_model_tokens_generated_total{model}`, `own_model_batch_size{model}`,
`own_model_kv_cache_usage{model}`) do not exist anywhere in the serving
runtime and were never exported. The real metric names, types, and labels
are:

| Metric | Type | Labels | Notes |
|--------|------|--------|-------|
| `serving_request_total` | Counter | `endpoint`, `status` | `endpoint` is `chat_completions` or `completions`; `status` is `ok` or `error`. No `model` label (single-model process). |
| `serving_request_latency_seconds` | Histogram | `endpoint` | Fixed buckets `(0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0)`. No `quantile` label: Prometheus histograms expose `_bucket`/`_sum`/`_count`, quantiles are computed client-side with `histogram_quantile()`. |
| `serving_tokens_generated_total` | Counter | none | No `model` label. |
| `serving_active_requests` | Gauge | none | In-flight request count. |
| `serving_model_loaded` | Gauge | none | `1` once the engine finishes `start()`, `0` after `shutdown()`. |

**Known gaps (documented as not implemented, not as a naming mismatch):**
- `own_model_batch_size` was promised by the previous contract and is not
  exported: there is no batch-size metric of any kind. vLLM's internal batcher
  state is not surfaced.
- `own_model_kv_cache_usage` was promised by the previous contract and is not
  exported: there is no KV-cache utilization metric.
- `serve.py` uses a private Prometheus registry: `PROM_REGISTRY =
  CollectorRegistry()` (`serve.py:40`), and `/metrics` serializes only that
  registry (`serve.py:364-369`). Metrics that vLLM emits itself are therefore not
  on this endpoint, and the engine is built with `AsyncLLM.from_engine_args`
  without any metrics wiring (`serve.py:198-212`). Exposing vLLM metrics needs
  additional work (bridging them into `PROM_REGISTRY` or serving another
  registry alongside it); that work has not been done or verified.
- No metric carries a `model` label, because each serving process hosts
  exactly one model; multiplexing identity must come from relabeling at the
  scrape/federation layer (e.g. Prometheus `job`/`instance` labels), not from
  the exported series themselves.

If/when batch-size and KV-cache metrics are implemented, update this table
with their real names rather than reintroducing the old placeholder names.

The ci/api gateway defines these per-model series in
`api/src/observability/ci-metrics.ts:793-822`, recorded by
`recordModelExecution` (`ci-metrics.ts:1147`):
- `ci_model_execution_total{model_id, provider, success}` (counter)
- `ci_model_execution_duration_ms{model_id, provider}` (histogram)
- `ci_model_quality_score{model_id, provider, task_type}` (histogram)
- `ci_model_execution_cost_usd{model_id, provider}` (histogram)

No request reaches the own-model adapter today (see Wiring status), so there are
no series for models served through it yet.

### Eval integration

The model-stack benchmark suite (`evals/runner.py`) can target:
1. A local model path (HuggingFace format) for offline eval
2. A serving endpoint URL for online eval (same as ci/api post-deploy-eval)

Post-deploy-eval in ci/api workflow can run model-stack evals by targeting
the own-model serving endpoint, extending existing routing/retrieval/tool-use
benchmarks with frontier model evals.

The runner is a gate: it exits 1 when any suite fails, including a suite whose
model calls raised (the suites score an empty answer for those, so the runner
counts the failures at the client). A failed suite keeps its raw numbers under
`suites` in the report and contributes nothing to `aggregate_metrics`, which is
what the promotion gate reads, so a model that could not be reached cannot be
promoted. Suite names are the keys of `SUITE_MODULES` (`gsm8k`, `humaneval`,
`tool_calling`, `safety`, `needle_haystack`, `throughput`, `factuality`,
`adversarial`); `evals/__tests__/test_ci_gate_contract.py` pins the workflow, the
Makefile and the README to them and to the CLI flags.

`humaneval` executes what the model under evaluation wrote, so it runs it through
`evals/coding/code_sandbox.py`, chosen by `EVAL_CODE_SANDBOX` (`auto` by default,
image from `EVAL_CODE_SANDBOX_IMAGE`, default `python:3.11-slim`):

- `docker`: one throwaway container per completion, with no network, a read-only
  root filesystem, all capabilities dropped, no new privileges, a non-root user,
  memory, CPU and process limits, and nothing mounted from the host or passed
  from its environment (the program travels on stdin). If docker cannot provide
  it the suite fails; it never falls back to the host. The `eval-full` job sets
  this and so needs docker on its runner.
- `subprocess`: a hardened child process (scrubbed environment, private working
  directory, POSIX resource limits, a guard against spawning processes, removing
  files and opening sockets). It is **not** an isolation boundary, because code
  in the same interpreter can undo the guard; it exists for machines without
  docker, and must be chosen explicitly. `auto` picks docker when it is usable
  and otherwise fails the suite (it only falls back to this, with a warning,
  inside a pytest run).

A completion passes only by reaching its end: `sys.exit(0)` before the tests run
is a failure. A sandbox that cannot run is an error of the suite, never a failed
completion. The report names the isolation in force in the last entry of the
suite's `details` (`{"sandbox": {...}}`).

### Reverse channel: teacher proxy (model-stack -> ci/api)

**Verified against `model-stack/serving/aggregation/teacher_proxy.py`,
`model-stack/serving/aggregation/coord_serving.py` and
`docker/docker-compose.production.yml` on 2026-11-06.** This direction is not
covered by the `OWN_MODEL_*` config block above. It is the opposite direction
from the main serving contract: here model-stack (coord-serving) is the
*caller* and ci/api is the *callee*.

**Purpose:** `TeacherProxy` (coord-serving, Phase 2c) wraps ci/api's chat
completion path as a synthetic single-model "teacher" so the
`EnsembleDecisionRequest`/`EnsembleDecisionResponse` coordination contract
can be exercised end-to-end with real decisions before the planned
24-student coordination models are trained. Every (request,
teacher_decision) pair doubles as SFT training data for that future
swap-in.

**Rollout state (R0-32, 2026-11-28):** the collection is suspended. The
production compose file now defaults `CI_ENSEMBLE_COORDINATOR_ENABLED` to
`false` (api and worker) and `COORD_SERVING_MODE` to `MOCK_CASCADE`, so no
shadow decision is sent and no teacher completion is paid. Between commits
#1052 and #1053 and this change the defaults were `true` and `TEACHER_PROXY`;
each shadow decision then cost one bounded teacher chat completion
(`max_tokens=256`, temperature 0). The reason for the suspension: the label is
the opinion of an LLM over metadata, with no relation to the outcome (audit
findings MS3-F05, MS4-F02). The collection must not be turned back on before
`data/feedback/label_entropy.py` reports `informative` for the decision cells on
at least 7 days of traces (`python -m data.feedback.label_entropy --traces-dir
<dir>`; exit 0 only when every cell has a majority class at or below 95% and
more than 1 bit of entropy) and before the task is redefined
(`api/docs/adr/ADR-030-freeze-from-scratch-pretraining-and-retire-24-model-coordinator.md`).
This document records what the compose file configures, not what is running.

**Loop in production configuration:**
1. A ci-api strategy calls `runEnsembleInShadow`
   (`api/src/core/coordination/ensemble-coordinator-shadow.ts`), a
   fire-and-forget `POST` to `CI_ENSEMBLE_COORDINATOR_URL`
   (`http://coord-serving:8090/v1/ensemble/decide`). The heuristic decision
   still drives execution; the ensemble result is only logged and persisted.
   Four strategies import it on origin/main (consensus, debate, expert-panel,
   tri-role-collective); the compose comment also names parallel-race.
2. coord-serving, in `TEACHER_PROXY` mode, calls back
   `POST {COORD_TEACHER_CI_API_URL}/v1/chat/completions` on ci-api.
3. The (request, decision) pair is appended to the trace volume
   (`COORD_TEACHER_TRACES_DIR`, read in `data/feedback/teacher_traces.py:53`,
   compose volume `ci-coord-traces` at `docker-compose.production.yml:2236`).

**Endpoint called:** `POST {COORD_TEACHER_CI_API_URL}/v1/chat/completions`
(ci/api's own OpenAI-compatible chat-completions route, the same one
external clients use, not a dedicated internal triage endpoint).

**Request body:** an OpenAI-shaped chat-completion request with:
- `model: "auto"` (always this literal string, so ci/api's own
  triage/routing picks the backing model) and `strategy: "single"`, so the
  teacher is one model call and is never routed to a collective strategy
- the request header `X-Ailin-Coord-Teacher: 1`, which
  `api/src/core/coordination/coordinator-teacher-guard.ts` reads: it forces
  `strategy: "single"` on the body and makes the ensemble shadow wire answer
  `disabled` for anything that runs inside that request, so one decision can
  never become a chain of coordinator calls
- `messages`: a `system` message instructing the callee to act as "the
  coordination teacher" and return JSON `{role, reason, confidence}` (reason
  drawn from the `coord-stable/_shared.yaml` vocabulary), followed by a
  `user` message containing a `Coordination request: {...}` string with the
  strategy name, decision type, and the opaque strategy context serialized
  into it
- `max_tokens: 256`, `temperature: 0.0`, `response_format: {"type":
  "json_object"}`

**Response format expected:** a standard OpenAI chat-completion response;
the proxy reads `choices[0].message.content`, parses it as JSON, and
expects an object with `role` (str), `reason` (str), `confidence`
(int/float, clamped to `[0.0, 1.0]`). Any malformed/missing field falls back
to a strategy-specific default role, `reason: "task-type-match"` and
`confidence: 0.85` (`teacher_proxy.py:235-237`). Any network/HTTP/timeout
error returns a defensive decision with `role="fallback-default"`,
`confidence=0.0`, and `reason="teacher-proxy-error:<ExceptionType>"`
(`teacher_proxy.py:134-141`); it never raises.

**coord-serving settings (code default versus production compose):**

| Env var | Code default | Production compose | Notes |
|---------|--------------|--------------------|-------|
| `COORD_SERVING_MODE` | `TEACHER_PROXY` (`coord_serving.py:89`; an unknown value also falls back to it, lines 93-97) | `${COORD_SERVING_MODE:-MOCK_CASCADE}` (R0-32; the production stack no longer pays a teacher completion by default) | Other modes: `MOCK_DETERMINISTIC`, `MOCK_CASCADE`; `REAL_ENSEMBLE` raises `NotImplementedError` at startup (`coord_serving.py:526-531`). |
| `COORD_TEACHER_CI_API_URL` | `http://ci-api:3000` (`teacher_proxy.py:73`) | `http://ci-api:3000` (line 2216) | `/v1/chat/completions` is appended. |
| `COORD_TEACHER_TIMEOUT_SECONDS` | `5.0` (`teacher_proxy.py:65`, `teacher_proxy.py:75`) | `25.0` (line 2224) | Effective production timeout is 25 s. Compose keeps it below the ci-api shadow client timeout (30 s) so coord-serving writes a labeled fallback trace before ci-api aborts the call (comment at lines 2218-2223). Teacher latency measured on 2026-11-02 (5 samples, per the compose comment) was 5.6 s to 30 s or more, which is why the 5 s default collected only timeouts. |
| `COORD_TEACHER_AUTH_TOKEN` | unset (no `authorization` header, `teacher_proxy.py:202-203`) | exported by the container entrypoint from the dedicated swarm secret `ci_coord_teacher_token` (an API key whose permissions are `["chat:write"]`) when it is mounted; never from `ci_bootstrap_bearer_token`, which only the `api` service mounts (R0-32, pinned by `api/src/core/coordination/__tests__/coordinator-compose-contract.test.ts`) | Only the variable and secret names are recorded here, never the value. If the secret holds no valid key, every teacher call is rejected (401) and coord-serving serves fallback decisions. The deploy workflow provisions a random, unusable value when the owner has not set `COORD_TEACHER_TOKEN`. |
| `COORD_TEACHER_LOG_PAYLOADS` | `false` | `false` (line 2225) | When `"true"` (case-insensitive), logs the full request payload at DEBUG. Left off in prod because payloads can carry user prompt fragments. |
| `COORD_SERVING_AUTH_TOKEN` | unset (auth disabled, `coord_serving.py:517`) | exported from the swarm secret `ci_coord_token` (lines 2198-2199) | Authenticates the shadow wire in the other direction (ci-api to coord-serving, `hmac.compare_digest` in `coord_serving.py:376-393`). |

**Shadow wire settings (ci-api side, the first leg of the loop):**

| Env var | Code default (`ensemble-coordinator-client.ts:44-56`) | Production compose |
|---------|-------------------------------------------------------|--------------------|
| `CI_ENSEMBLE_COORDINATOR_ENABLED` | off (on only if exactly `true`) | `false` (R0-32; was `true`) |
| `CI_ENSEMBLE_COORDINATOR_URL` | `http://model-stack-aggregation:8090/v1/ensemble/decide` | `http://coord-serving:8090/v1/ensemble/decide` (line 978) |
| `CI_ENSEMBLE_COORDINATOR_TIMEOUT_MS` | `5000` | `30000` (line 988) |
| `CI_ENSEMBLE_COORDINATOR_SHADOW_MODE` | off (on only if exactly `true`) | `true` (line 989) |
| `CI_ENSEMBLE_COORDINATOR_FALLBACK_ON_ERROR` | on (off only if `false`) | `true` (line 990) |
| `CI_ENSEMBLE_COORDINATOR_TOKEN` | unset | exported from the swarm secret `ci_coord_token` by the ci-api entrypoint (lines 154-158) |

**Auth requirement:** per the module's own comment (`teacher_proxy.py:61-62`)
the teacher token "must have `roles=['admin']`" to access internal triage
routes, so it is expected to be a privileged token, not an end-user API key. In
production it is the same bearer the experiment runner uses to call ci-api
(`BOOTSTRAP_BEARER_TOKEN`, populated from the same `ci_bootstrap_bearer_token`
secret, compose lines 183-188). There is no separate signing or mTLS mechanism
in this path.

### Feedback data pipeline (ci/api -> model-stack)

The ci/api exports execution outcomes and shadow evaluations as JSONL files
that the model-stack consumes for SFT and DPO training.

**Direction:** ci/api → JSONL files on shared volume → model-stack

| Component | Location | Purpose |
|-----------|----------|---------|
| Export job | `api/src/jobs/training-data-export-job.ts` | Cron 02:00 UTC in the worker, keyset cursor; outcomes, shadow evals, collective runs/signals and v2 traces of organizations that opted in |
| Extract | `model-stack/data/feedback/extract.py` | Validates manifest, verifies SHA-256 checksums |
| Transform | `model-stack/data/feedback/transform.py` | PII filter, quality gates, builds SFT/DPO pairs |
| Load | `model-stack/data/feedback/load.py` | Registers in dataset manifests for training mixes (refuses staging without consent provenance; measures PII on the registered file) |
| Dataset builder | `model-stack/data/feedback/dataset_builder.py` | SFT from verifier-accepted outputs and DPO accepted/rejected pairs, from the consent-filtered export only; writes a manifest with provenance, license and SHA-256 |
| Config | `model-stack/data/feedback/config.yaml` | Quality thresholds, PII settings |

**JSONL format (outcomes):**
```json
{"trace_id_hash": "abc123...", "strategy": "consensus", "task_type": "code-generation",
 "complexity": "high", "quality_score": 0.88, "quality_dimensions": {...},
 "models_used": ["gpt-4o", "claude-sonnet"], "decision_source": "triage", ...}
```

**JSONL format (shadow / DPO signal):**
```json
{"trace_id_hash": "def456...", "task_type": "analysis", "chosen_strategy": "single",
 "chosen_quality": 0.72, "shadow_strategy": "consensus", "shadow_quality": 0.88,
 "quality_regret": 0.16, "winner_strategy": "consensus", ...}
```

**Consent and PII contract (R0-33, R1-44; full schema in `api/docs/training-data-export-schema.md`):**
- The export is opt-in per organization: an organization without a granted
  `training_data_consent` has 0 rows in every file. Its decision, legal basis
  and terms version are recorded and audited
  (`/v1/admin/organizations/:id/training-consent`).
- Organization IDs and user IDs are NEVER exported. Every row carries
  `tenant_key` (HMAC of the organization id), the key under which a tenant is
  erased; revoking consent erases the tenant from the export files.
- Trace IDs are SHA-256 hashed with a pepper (irreversible but deterministic)
- Text content (prompts, candidate answers, collective signals) is exported only
  for organizations that also allowed content, redacted, scanned a second time,
  and dropped when PII remains. The manifest's `pii.status` is derived from the
  measured residual rate, and `extract.py` refuses a manifest without the
  `consent` block. There is no `FEEDBACK_INCLUDE_CONTENT` switch: the content
  permission is the organization's `include_content`.
- A label is ground truth only when its source is objective (a verifier or a
  task-specific evaluator) and not weak; the dataset builder
  (`data/feedback/dataset_builder.py`) is the consumer of the v2 traces.

**Makefile integration:**
```
make feedback-pipeline    # Full automated pipeline
make feedback-stage       # Extract + transform only (staging)
make feedback-load        # Load approved staging into training
make approve-feedback-data # Stage + load in one step
```

The `make flywheel` target includes `feedback-pipeline` as a dependency.

### Coordinator decision confidence kind (coord-serving -> ci/api)

`POST /v1/ensemble/decide` returns a numeric `confidence` on the decision and on
each vote. In `TEACHER_PROXY` mode that number is never a calibrated
probability, so every decision and vote also carries a sibling field that says
what the number is. The numeric value itself is unchanged.

| Where | Field |
|-------|-------|
| HTTP response: `decision` and `decision.tierResults[].votes[]` | `confidenceKind` (camelCase, like the rest of the wire) |
| Python dataclasses `AggregatedDecision` and `CoordinatorVote` | `confidence_kind` |
| Teacher trace JSONL record | `teacher_confidence_kind`; also `confidence_kind` inside `teacher_full_decision` and each of its votes |
| SFT record `metadata` written by `synthesize_sft.py` | `teacher_confidence_kind` |
| ci-api shadow snapshot (`decision_value.shadowEnsemble`) | `confidenceKind` |

**Vocabulary (closed).** The `ConfidenceScoreKind` values the triage path already
uses (`api/src/core/orchestration/confidence-schema.ts`), plus `unknown`:
`self_reported_llm`, `heuristic`, `vote_share`, `calibrated`, `unknown`. The
Python copy is `serving/aggregation/confidence_kind.py`, the TypeScript copy is
`EnsembleConfidenceKind` in `ensemble-coordinator-types.ts`. A pytest
(`test_confidence_kind.py`) fails when the Python list and the TypeScript
`ConfidenceScoreKind` drift apart.

**Teacher proxy mapping.**

| Case | `confidence` | `confidenceKind` |
|------|--------------|------------------|
| Teacher JSON carries a numeric `confidence` | that number, clamped to `[0, 1]` | `self_reported_llm` |
| Content missing, malformed, or without a numeric `confidence` | `0.85` (fixed default) | `heuristic` |
| Upstream error fallback (`teacher_proxy_fallback`) | `0.0` | `heuristic` |

`MOCK_DETERMINISTIC`, `MOCK_CASCADE` and the tiered voter have not been typed and
report `unknown`. A future student ensemble should report `vote_share` or
`calibrated` only if it actually is one.

**Compatibility.** The field is additive and both rollout orders are safe:
- New producer, old consumer: the old consumer's type guard checks only the
  fields it lists, so the extra key is ignored.
- Old producer, new consumer: the key is absent, and the consumer reads it as
  `unknown` (Pydantic default on the response models, `resolveEnsembleConfidenceKind`
  in ci-api, `normalize_confidence_kind` for traces).
- A value outside the vocabulary is read as `unknown` by the consumers. The
  coord-serving response models are producer-side and reject it.

**Observability.** Typing changes no decision. It is counted in two places, with
closed label sets:
- coord-serving: `coord_ensemble_confidence_kind_total{mode, strategy, confidence_kind}`
- ci-api: `coord_ensemble_shadow_confidence_kind_total{strategy, decisionType, confidenceKind}`
  (successful shadow calls only), and a `confidenceKind` field on the
  `Ensemble shadow decision recorded` log line.

`synthesize_sft.py` reports `confidence_gate_by_kind`: how many records reached
its `--min-confidence` gate per kind.

**Still treating the number as a probability (not changed, follow-up).**
- `synthesize_sft.py`: the `--min-confidence` gate compares the raw teacher
  number, and `_build_assistant_content` trains the student to emit it as its
  `confidence`. With a fixed `0.85` default the gate never fires and the student
  learns the constant.
- `evals/evaluate_coord_decisions.py`: `brier_term` scores `confidence` as a
  probability, including for the HTTP decider in `TEACHER_PROXY` mode.
- The `coord_ensemble_shadow_confidence` histogram and its Grafana panel mix
  kinds.
