<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Training Data Export — JSONL Schema Contract

> **STATUS (2026-11-28): the "ailin-1b training pipeline" named below is a scaffold with no trained weights; see `model-stack/README.md`. The export itself is a producer of training data, not evidence of a trained model.**


**Audience:** model-stack consumers (ailin-1b training pipeline, evaluation jobs, anyone reading the daily JSONL output).

**Producer:** [`api/src/jobs/training-data-export-job.ts`](../src/jobs/training-data-export-job.ts), scheduled at `02:00 UTC` (override: `FEEDBACK_EXPORT_CRON` env) and executed by the `worker` service through `register-scheduled-jobs.ts`. The `api` service mounts the same directory for the admin routes (ad-hoc export, tenant erasure).

**Output directory:** `${FEEDBACK_EXPORT_DIR}` (default `./data/feedback-export`).

---

## Files produced per run

Each run writes its own files, named with the run tag `RUN = YYYY-MM-DD-<epoch ms of the run>`; a second run on the same day never overwrites the first. A file is written as `<name>.part` and renamed when it is complete, so a reader never sees a half-written file under its final name.

| File | Source table | Granularity | Cursor column |
|------|--------------|-------------|---------------|
| `feedback-outcomes-RUN.jsonl` | `execution_outcomes` ⨝ `decision_audit` | one record per orchestration outcome | `(execution_outcomes.created_at, id)` |
| `feedback-shadow-RUN.jsonl` | `shadow_evaluations` ⨝ `decision_audit` | one record per shadow-eval pair | `(shadow_evaluations.created_at, id)` |
| `feedback-collective-runs-RUN.jsonl` | `collective_runs` | one record per coordination run | `(collective_runs.created_at, id)` |
| `feedback-collective-signals-RUN.jsonl` | `collective_signals` | one record per per-agent signal | (joined to runs in the same page) |
| `feedback-traces-v2-RUN.jsonl` | `training_trace_v2` | one record per orchestrated request, with content | `(training_trace_v2.created_at, id)` |
| `extraction-manifest-RUN.json` | — | run summary + checksums | — |

The manifest is a single JSON object (not JSONL) and carries SHA-256 checksums of every JSONL file plus the cursor window covered.

Delivery is **at-least-once**: the cursor of a stream advances after its files are renamed, so a crash between the two repeats the rows on the next run. Consumers dedupe on `trace_id_hash` / `run_id_hash`.

---

## Consent contract (R0-33)

The export is **opt-in**. A row of an organization is written only if:

1. the organization has a `training_data_consent` row with `status = 'granted'` (it records the legal basis, the document that supports it and the terms version; the decision is taken through `PUT /v1/admin/organizations/:id/training-consent`, see Operations);
2. the row was created at or after the grant's `effective_from` (a grant is not retroactive; changing its terms starts a new period);
3. the row can be attributed to an organization at all. Outcomes and shadow evaluations are attributed through `decision_audit.request_id`; an outcome with no audit row is not exported.

No consent, no row. If the consent table cannot be read the run aborts before writing anything.

Free text is a second, separate permission: `include_content` on the grant. For an organization that did not allow content, collective runs are exported without `metadata`, and collective signals without `decision_value`, `decision_rationale` and `sensitivities` (`content_included: false` on the row).

## PII contract

The exporter NEVER writes:

- `organization_id` (tenant identifier) or `user_id` (end-user identifier). Every row carries `tenant_key` instead: `HMAC-SHA256(FEEDBACK_HASH_PEPPER, "tenant:" + organization_id)` truncated to 32 hex chars. It is stable per organization (so a tenant's rows can be found and erased) and cannot be reversed without the pepper.
- raw `decision_trace_id` / `request_id` / `run_id` — these are SHA-256+pepper hashed and truncated to 16 hex chars before export

Free text that is exported (collective `config`, `metadata`, `decision_value`, `decision_rationale`, `sensitivities`) goes through two passes ([`pii-measure.ts`](../src/core/training-data/pii-measure.ts)):

1. redaction with the 12 patterns of [`signal-validator.ts`](../src/core/coordination/signal-validator.ts) (emails, tokens, keys, CPF/CNPJ, phones, private IPs, URLs with query strings, ...), applied to every string leaf;
2. a residual scan over the redacted value with a separate, stricter detector (international phones, public IPv4, validated CPF/CNPJ, Luhn-valid card numbers, JWTs, URL credentials, long tokens, any email). A row where it still finds something is **dropped**, not written. A string with a run of more than 1,000 non-whitespace characters is not matched at all (it makes some patterns quadratic): it is reported as `unscannable_token_run` and the row is dropped.

The manifest records what both passes saw, and `pii.status` is **derived from those numbers**: `not_scanned` when no row was scanned, `clean` when rows were scanned and none needed redaction, `redacted` when some did and the measured residual rate is within `FEEDBACK_PII_RESIDUAL_LIMIT` (default 0.01), `residual_above_limit` otherwise. The detector is a pattern detector: names and addresses in free text are not detected, and its recall on real traffic is not measured (`recall_measured: false`). That measurement is R3-21.

The hash pepper is set via `FEEDBACK_HASH_PEPPER` env. There is no default: the export refuses to run when the variable is unset (fail-closed), because a publicly known pepper would make the hashes reversible by dictionary attack. Production should rotate the pepper out of band — rotating it changes every `tenant_key`, so erase or re-key the existing files first.

---

## Record schemas

Every record of every file also carries, since R0-33:

```jsonc
{
  "tenant_key":      "string (32 hex chars) — the erasure key of the tenant",
  "consent_version": "string — terms version of the grant that covered the row"
}
```

Collective runs and signals add `"content_included": boolean`.

### `feedback-outcomes-*.jsonl`

```jsonc
{
  "trace_id_hash":      "string (16 hex chars)",
  "strategy":           "string (e.g. 'sensitivity-consensus', 'tri-role-collective')",
  "task_type":          "string (defaults to 'general' when null)",
  "complexity":         "low | medium | high",
  "quality_score":      0.0 - 1.0 | null,
  "quality_dimensions": { "<dim>": 0.0 - 1.0 } | null,
  "latency_ms":         "integer",
  "cost_usd":           "number",
  "total_tokens":       "integer",
  "success":            "boolean",
  "feedback_iterations": "integer",
  "models_used":        ["string"],
  "decision_source":    "string | null",
  "input_hash":         "string | null",
  "created_at":         "ISO 8601 timestamp"
}
```

### `feedback-shadow-*.jsonl`

```jsonc
{
  "trace_id_hash":     "string (16 hex chars)",
  "task_type":         "string",
  "complexity":        "low | medium | high",
  "chosen_strategy":   "string",
  "chosen_quality":    "number",
  "shadow_strategy":   "string",
  "shadow_quality":    "number",
  "quality_regret":    "number",
  "winner_strategy":   "string",
  "created_at":        "ISO 8601 timestamp"
}
```

### `feedback-collective-runs-*.jsonl` (F1.5 + F3.3)

```jsonc
{
  "run_id_hash":          "string (16 hex chars) — primary key for joining signals",
  "request_id_hash":      "string (16 hex chars) | null",
  "strategy":             "sensitivity-consensus | tri-role-collective",
  "rounds":               "integer (number of rounds executed)",
  "stop_reason":          "string (converged | max_rounds | accepted | max_turns | no_solver | …)",
  "convergence_score":    0.0 - 1.0,
  "decision_flip_rate":   0.0 - 1.0,
  "dissent":              0.0 - 1.0,
  "total_cost_usd":       "number",
  "total_latency_ms":     "integer",
  "total_tokens":         "integer",
  "final_decision_type":  "string | null",
  "final_confidence":     0.0 - 1.0 | null,
  "config":               { /* CoordinationConfig snapshot at run start */ },
  "metadata":             { /* see below */ },
  "created_at":           "ISO 8601 timestamp"
}
```

`metadata` carries strategy-specific fields:

- **sensitivity-consensus**: `participatingModels`, `criticalVariables`, `dominantSensitivities`, `dissentCount`, `stableVariables`, `unstableVariables`
- **tri-role-collective**: `participatingModels`
- both (when audit trail is on): `collectiveTraceSpans` — full F2.10 trace span array, bounded by `CollectiveTrace.maxSpans` (default 256)

### `feedback-collective-signals-*.jsonl` (F1.5 + F3.3)

One record per agent emission within a run. Join to runs via `run_id_hash`.

```jsonc
{
  "run_id_hash":          "string (16 hex chars) — joins to runs file",
  "round":                "integer (1-indexed)",
  "agent_id":             "string (e.g. 'agent-A' or 'planner-turn-1')",
  "model_id":             "string (e.g. 'openai/gpt-5')",
  "provider_id":          "string (e.g. 'openai')",
  "role":                 "string | null (e.g. 'solver', 'auditor', 'planner', 'expert')",
  "decision_type":        "string (strategy-specific; tri-role uses 'verdict-accept' / 'verdict-revise')",
  "decision_value":       "any JSON (strategy-specific payload)",
  "decision_confidence":  0.0 - 1.0,
  "decision_rationale":   "string | null (PII-redacted upstream)",
  "sensitivities":        [ /* Sensitivity[] — empty for tri-role */ ],
  "latency_ms":           "integer | null",
  "input_tokens":         "integer | null",
  "output_tokens":        "integer | null",
  "cost_usd":             "number | null",
  "created_at":           "ISO 8601 timestamp"
}
```

#### F4.1 audit fields embedded in `decision_value`

For tri-role-collective signals, `decision_value` carries:

```jsonc
{
  "responseText":     "string",
  "verdict":          { "status": "accept|revise", "feedback": "...", "inferred": false } | undefined,
  "schedulerName":    "string (e.g. 'fixed-state-machine')",
  "decisionReason":   "string (e.g. 'turn-1-fixed', 'after-revise', 'after-solver')"
}
```

`schedulerName` and `decisionReason` are the audit substrate for future role-coordinator training: when `ailin-coordinator-1b` (F4.1) replaces the fixed state machine, it emits its own `schedulerName` and the trainer can stratify by which scheduler made the decision.

### `feedback-traces-v2-*.jsonl` (R1-44)

One record per orchestrated request of an organization that granted consent, written by the engine when the request finishes ([`trace-v2.ts`](../src/core/training-data/trace-v2.ts)) and re-checked at export. `trace_id_hash` is the same hash the outcome row of the request carries, so the two join.

```jsonc
{
  "schema_version":   2,
  "trace_id_hash":    "string (16 hex chars) — joins to feedback-outcomes-*.jsonl",
  "tenant_key":       "string (32 hex chars)",
  "consent_version":  "string",
  "strategy":         "string",
  "task_type":        "string | null",
  "complexity":       "string | null",
  "prompt":           { "status": "ok | withheld_no_content_consent | withheld_pii_residual | withheld_too_large | withheld_empty",
                        "messages": [ { "role": "string", "content": "string (redacted)" } ] | null },
  "embedding":        null,                      // reserved: the embedder call is not written yet
  "decision": {
    "decision_source": "string | null",          // decision_audit
    "propensity":      null,                     // reserved: the bandits do not log it yet
    "propensity_source": "not_logged",
    "candidate_set":   [ /* decision_audit.candidate_details */ ] | null
  },
  "candidates": [ {
    "index": 0, "model_id": "string", "provider_id": "string | null", "role": "string",
    "success": true, "selected": true,           // selected: this text is the text that was delivered
    "response": "string (redacted) | null", "response_status": "ok | withheld_*",
    "cost_usd": 0.0, "latency_ms": 0, "input_tokens": 0, "output_tokens": 0,
    "label": { "value": "accepted | rejected | null",
               "source": "verifier | task_specific_evaluator | composite_evaluator | llm_judge | none",
               "objective": true,                // execution/numeric/schema check, and not weak
               "weak": false,                    // internal self-consistency oracle: not ground truth
               "method": "string?", "confidence": 0.0 }
  } ],
  "final":   { "response": "string (redacted) | null", "response_status": "...", "label": { /* as above */ } },
  "outcome": { "success": true, "quality_score": 0.0, "cost_usd": 0.0, "latency_ms": 0, "total_tokens": 0 },
  "score_provenance": {
    "method": "heuristic | llm-judge | hybrid | null", "policy": "string | null",
    "judge_failed": false, "confidence": 0.0, "heuristic_score": 0.0, "judge_score": 0.0,
    "verification": { /* verdict of the best-of-N checker, without the answer */ } | null,
    "calibrated_against_verifier": false          // the sampled strong-judge calibration is not written yet
  },
  "content_included": true,
  "created_at": "ISO 8601 timestamp"
}
```

A label is ground truth for training only when `objective` is true and `weak` is false. A `llm_judge` label carries its source so a consumer can use it as a weak preference signal, never as an oracle. Not written yet: `embedding`, `decision.propensity`, and the strong-judge label sampled and calibrated against the verifier (R1-44 remainder).

### `extraction-manifest-*.json`

```jsonc
{
  "extraction_id":  "string (e.g. 'extract-2026-05-04-1714771200000')",
  "extracted_at":   "ISO 8601 timestamp",
  "outcomes":   { "file": "string", "row_count": "integer", "sha256": "string (64 hex)" },
  "shadow":     { "file": "string", "row_count": "integer", "sha256": "string (64 hex)" },
  "collective": {
    "runs":    { "file": "string", "row_count": "integer", "sha256": "string (64 hex)" },
    "signals": { "file": "string", "row_count": "integer", "sha256": "string (64 hex)" }
  },
  "traces_v2":  { "file": "string", "row_count": "integer", "sha256": "string (64 hex)" },
  "watermarks": {                      // the cursor window each stream read: (created_at, id)
    "outcomes":   { "start": "ISO 8601", "end": "ISO 8601", "end_id": "uuid" },
    "shadow":     { "start": "ISO 8601", "end": "ISO 8601", "end_id": "uuid" },
    "collective": { "start": "ISO 8601", "end": "ISO 8601", "end_id": "uuid" },
    "traces_v2":  { "start": "ISO 8601", "end": "ISO 8601", "end_id": "uuid" }
  },
  "backlog": { "outcomes": false, "shadow": false, "collective": false, "traces_v2": false },
  "consent": {
    "policy": "opt-in",
    "organizations_granted": "integer",
    "tenants_exported": "integer",
    "streams": {
      "outcomes":        { "rows_read": 0, "rows_exported": 0, "skipped_no_consent": 0 },
      "shadow":          { "rows_read": 0, "rows_exported": 0, "skipped_no_consent": 0 },
      "collective_runs": { "rows_read": 0, "rows_exported": 0, "skipped_no_consent": 0 },
      "traces_v2":       { "rows_read": 0, "rows_exported": 0, "skipped_no_consent": 0 }
    }
  },
  "pii": {
    "status": "not_scanned | clean | redacted | residual_above_limit",
    "detector": "regex-v1",
    "recall_measured": false,
    "residual_limit": 0.01,
    "streams": {
      "collective_runs":    { "rows_scanned": 0, "rows_redacted": 0, "rows_dropped_residual": 0, "residual_rate": 0.0, "by_pattern": {}, "status": "..." },
      "collective_signals": { "rows_scanned": 0, "rows_redacted": 0, "rows_dropped_residual": 0, "residual_rate": 0.0, "by_pattern": {}, "status": "..." },
      "traces_v2":          { "rows_scanned": 0, "rows_redacted": 0, "rows_dropped_residual": 0, "residual_rate": 0.0, "by_pattern": {}, "status": "..." }
    }
  },
  "erasures": [ { "erased_at": "ISO 8601", "file": "string", "rows_removed": "integer" } ]   // only after an erasure touched the files
}
```

A manifest without the `consent` block comes from an export that predates the opt-in policy: its rows carry no `tenant_key` and no proof of consent. `model-stack/data/feedback/extract.py` refuses it.

---

## Cursor semantics

Each stream has a row in `feedback_extraction_state` keyed by `extraction_type` (`outcomes` | `shadow` | `collective` | `traces_v2`) holding `last_watermark` and `last_cursor_id`: the keyset position `(created_at, id)` of the last row read. A run reads pages of `FEEDBACK_EXPORT_BATCH_SIZE` rows (default 10,000; traces use `FEEDBACK_EXPORT_TRACE_BATCH_SIZE`, default 500) with `(created_at, id) > cursor AND created_at <= cutoff ORDER BY created_at, id`, with `cutoff = now - 1 hour` (the safety margin avoids inflight data). Rows that share a timestamp at a page boundary are neither skipped nor read twice.

A page shorter than the page size means the stream is drained: everything up to the cutoff was read, rows of organizations without consent included, so the cursor moves to `(cutoff, ffffffff-…)` and those rows are not scanned again. A stream that reaches `FEEDBACK_EXPORT_MAX_PAGES` (default 50 pages) with rows left keeps its cursor at the last row read, reports `backlog: true` in the manifest and in `ailin_dev_training_data_export_backlog`, and resumes on the next run. A legacy watermark (no `last_cursor_id`) is read as "everything at that timestamp was consumed".

If a stream fails, its `.part` files are removed and its cursor does not advance; no manifest is written for the run.

The `collective` cursor covers BOTH the runs file and the signals file. Signals are pulled by `run_id IN (...)` from each runs page, so a signal can never appear without its parent run in the same extraction.

---

## Operations

### Trigger an ad-hoc export

```sh
curl -X POST https://<host>/v1/admin/training-data/export \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

Returns the manifest synchronously (the export is in-process). For large windows the request can take seconds — set a generous client timeout.

### Consent and erasure (R0-33)

The decision belongs to the organization's own administrator (role `admin` or `owner` plus the `org:update` permission, path organization equal to the authenticated one; a platform operator cannot consent for a customer). Every change is written to the security audit log and to the append-only ledger `training_data_consent_events`.

```sh
# read the decision (default: training_allowed=false)
curl https://<host>/v1/admin/organizations/$ORG/training-consent -H "Authorization: Bearer $TOKEN"

# allow, from now on, with the legal basis and the document that supports it
curl -X PUT https://<host>/v1/admin/organizations/$ORG/training-consent \
  -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{"legal_basis":"explicit_consent","legal_basis_ref":"DPA-2026-11-ACME","consent_version":"terms-2026-11","include_content":false}'

# withdraw; erases what was already exported unless ?erase=false
curl -X DELETE https://<host>/v1/admin/organizations/$ORG/training-consent -H "Authorization: Bearer $TOKEN"
```

Erasure rewrites every `*.jsonl` of the export directory without the rows of the tenant (temporary file, then rename), recomputes `row_count` and `sha256`, patches the manifests and appends to their `erasures` list. The export job repeats the erasure of a revoked tenant at the end of each run for 36 hours, to catch an export that was already running at the revocation. Datasets built from the export keep the `tenant_key`s they contain in their own manifests, so a dataset that held an erased tenant is identified and rebuilt (see `model-stack/data/feedback/dataset_builder.py`).

### Inspect watermark state

```sh
curl https://<host>/v1/admin/training-data/state \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

### Prometheus metrics

| Metric | Type | Labels |
|--------|------|--------|
| `ailin_dev_training_data_export_duration_seconds` | Histogram | `stream` |
| `ailin_dev_training_data_export_rows_total` | Counter | `stream` ∈ {outcomes, shadow, collective_runs, collective_signals} |
| `ailin_dev_training_data_export_errors_total` | Counter | `stream`, `stage` (includes `pii_residual` and `erasure_sweep`) |
| `ailin_dev_training_data_export_backlog` | Gauge | `stream` — 1 when the last run left rows of the stream unread |
| `ailin_dev_training_data_export_last_success_timestamp_seconds` | Gauge | oldest `feedback_extraction_state.updated_at`, read from the database at each scrape |
| `ailin_dev_training_trace_capture_total` | Counter | `result` ∈ {captured, skipped_no_consent, skipped_disabled, skipped_no_pepper, error} |

Alerts (`api/monitoring/infra-alerts.yml`, cases in `infra-alerts.test.yml`): `TrainingDataExportStale` (no full advance in 26 h), `TrainingDataExportFailing`, `TrainingDataExportPiiResidual`, `TrainingDataExportBacklog`.

### Disable the cron

Set `FEEDBACK_EXPORT_ENABLED=false` and restart the API container. The job's `runTrainingDataExport()` function remains callable (e.g., via the admin route).

### Enable collective audit trail

Persistence to `collective_runs` + `collective_signals` is gated. Both sensitivity-consensus and tri-role-collective check `CI_COORDINATION_PERSIST_AUDIT === 'true'` at run time. With this flag off, the export will produce empty collective files — coordination still runs, just without DB persistence.

---

## Versioning

The row schemas of the outcome, shadow and collective files are **v1**; the trace file carries its own `schema_version` (2). Breaking changes require a new file-name suffix (`feedback-collective-runs-v2-*.jsonl`) so consumers don't silently misparse. Additive changes (new optional fields) ship without a version bump but should be announced in the manifest's `version` field once that lands.

Schema source-of-truth: the TypeScript interfaces in [`training-data-export-job.ts`](../src/jobs/training-data-export-job.ts) (`OutcomeRecord`, `ShadowRecord`, `CollectiveRunExportRecord`, `CollectiveSignalExportRecord`, `ExtractionManifest`) — when those change, this doc must be updated in the same commit.
