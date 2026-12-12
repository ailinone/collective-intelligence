# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Dataset builder: the collective's accepted outputs, as SFT and DPO data (R3-26 mechanism).

The Collective Foundation Model is built from what the collective produced and a verifier
accepted. This module turns the v2 traces of the API export into

  - SFT examples: the prompt and the answer the collective delivered, when that answer was
    accepted by an objective verifier;
  - DPO pairs: for the same prompt, an answer an objective verifier accepted (chosen) against an
    answer it rejected.

It reads ONLY the export written by `training-data-export-job.ts`, which already applied each
organization's opt-in, redacted the text and dropped rows that still carried PII. Before reading a
trace file it checks that the extraction manifest proves consent (`consent.policy == "opt-in"`),
that the file's SHA-256 is the one the manifest records, and that the measured PII status allows
training. Nothing else is read: not the database, not the raw tables.

What counts as a label. Only `label.objective` and not `label.weak`: a verifier or a
task-specific evaluator (code run against tests, a numeric check, a schema check). A judge's
opinion and a self-consistency oracle are not ground truth, so a trace labelled only by them
produces nothing.

Whose output it is. Every example records the providers and models whose text it contains. Many
providers restrict using their outputs to develop competing models; that is a legal question this
code cannot answer, so an example whose producers are not on the cleared list
(`--cleared-providers`, the result of a legal review) is EXCLUDED by default. Training on
unreviewed providers needs `--allow-unreviewed-provider-terms`, and the manifest then says so.

What it writes. Deterministic JSONL (sorted by trace hash, sorted keys), one `DatasetManifest`
YAML per dataset, and `build-manifest.json` with the inputs (manifest and trace-file SHA-256), the
policy, the counts, why each example that was left out was left out, the SHA-256 of every output
file, and the lineage (the tenant keys and consent versions the data came from, so a later erasure
of a tenant identifies the datasets to rebuild). It trains nothing.

Usage:
  python data/feedback/dataset_builder.py \
    --export-dir /var/lib/ci/feedback-export \
    --output-dir ./datasets/feedback/2026-11-28 \
    --cleared-providers ./cleared-providers.yaml \
    --guard-corpus ./gated-suites-test-items.jsonl
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import yaml

from data.curation.pii_filter import detect_pii
from data.feedback.provenance import (
    ProvenanceError,
    derive_pii_status,
    require_consent_provenance,
)
from flywheel.replay.build_replay_set import build_guard_index, ngram_hashes

logger = logging.getLogger(__name__)

BUILDER_VERSION = 1
LICENSE = "customer-consent-opt-in"
MAX_PAIRS_PER_TRACE = 2
VALIDATION_PERCENT = 5

PII_ALLOWED = frozenset({"clean", "redacted"})


# ─── Policy and result types ──────────────────────────────────────────────────


@dataclass(frozen=True)
class BuildPolicy:
    """What an example needs in order to be written."""

    cleared_providers: frozenset[str] = frozenset()
    allow_unreviewed_provider_terms: bool = False
    guard: frozenset[bytes] = frozenset()
    max_pairs_per_trace: int = MAX_PAIRS_PER_TRACE
    validation_percent: int = VALIDATION_PERCENT


@dataclass
class BuildResult:
    sft: list[dict[str, Any]] = field(default_factory=list)
    dpo: list[dict[str, Any]] = field(default_factory=list)
    excluded: Counter[str] = field(default_factory=Counter)
    traces_read: int = 0
    duplicates: int = 0
    tenant_keys: set[str] = field(default_factory=set)
    consent_versions: set[str] = field(default_factory=set)


class BuilderError(click.ClickException):
    """An input that must stop the build: the export is not safe to read."""


# ─── Reading the export ───────────────────────────────────────────────────────


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_cleared_providers(path: Path | None) -> frozenset[str]:
    """Provider ids and `provider/model` ids whose outputs legal review cleared for training."""
    if path is None:
        return frozenset()
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    entries = raw.get("cleared", []) if isinstance(raw, dict) else raw
    return frozenset(str(e).strip().lower() for e in (entries or []) if str(e).strip())


def read_trace_file(manifest_path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Verify one extraction manifest and return it with the rows of its v2 trace file.

    Raises BuilderError when the manifest does not prove opt-in, when the trace file is not the
    one the manifest describes, or when the measured PII status does not allow training.
    """
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    try:
        require_consent_provenance(manifest)
    except ProvenanceError as exc:
        raise BuilderError(f"{manifest_path.name}: {exc}") from exc

    entry = manifest.get("traces_v2")
    if not isinstance(entry, dict) or "file" not in entry:
        raise BuilderError(f"{manifest_path.name}: the manifest has no traces_v2 file")
    trace_path = manifest_path.parent / entry["file"]
    if not trace_path.exists():
        raise BuilderError(f"{manifest_path.name}: trace file {entry['file']} not found")
    actual = sha256_of(trace_path)
    if actual != entry.get("sha256"):
        raise BuilderError(
            f"{manifest_path.name}: {entry['file']} has SHA-256 {actual}, the manifest says "
            f"{entry.get('sha256')}: the file changed after it was exported"
        )

    rows: list[dict[str, Any]] = []
    for line in trace_path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))

    pii_status = derive_pii_status(manifest.get("pii"))
    if rows and pii_status not in PII_ALLOWED:
        raise BuilderError(
            f"{manifest_path.name}: the export's measured PII status is {pii_status!r}; only "
            f"{sorted(PII_ALLOWED)} may be trained on"
        )
    return manifest, rows


# ─── Labels, providers, examples ──────────────────────────────────────────────


def _trusted(label: dict[str, Any] | None) -> str | None:
    """'accepted' or 'rejected' when the label is ground truth, else None."""
    if not isinstance(label, dict):
        return None
    if label.get("objective") is not True or label.get("weak") is True:
        return None
    value = label.get("value")
    return value if value in ("accepted", "rejected") else None


def _producers(row: dict[str, Any], candidate: dict[str, Any] | None) -> list[str]:
    """The `provider/model` ids whose text an example contains."""
    if candidate is not None:
        sources = [candidate]
    else:
        # The delivered answer: the candidate it equals, or, when it is a synthesis, every
        # candidate it was built from.
        candidates = [c for c in row.get("candidates", []) if isinstance(c, dict)]
        selected = [c for c in candidates if c.get("selected")]
        sources = selected or candidates
    out: list[str] = []
    for c in sources:
        provider = str(c.get("provider_id") or "").strip().lower()
        model = str(c.get("model_id") or "").strip().lower()
        out.append(f"{provider}/{model}" if provider else model)
    return sorted(set(out))


def _cleared(producers: list[str], cleared: frozenset[str]) -> bool:
    if not producers:
        return False
    for producer in producers:
        provider, _, _ = producer.partition("/")
        model = producer.rsplit("/", 1)[-1]
        if producer not in cleared and provider not in cleared and model not in cleared:
            return False
    return True


def _prompt_messages(row: dict[str, Any]) -> list[dict[str, str]] | None:
    prompt = row.get("prompt")
    if not isinstance(prompt, dict) or prompt.get("status") != "ok":
        return None
    messages = prompt.get("messages")
    if not isinstance(messages, list) or not messages:
        return None
    clean = [
        {"role": str(m["role"]), "content": str(m["content"])}
        for m in messages
        if isinstance(m, dict) and "role" in m and isinstance(m.get("content"), str)
    ]
    return clean or None


def _text(response: Any) -> str | None:
    return response if isinstance(response, str) and response.strip() else None


def _provenance(row: dict[str, Any], label: dict[str, Any], producers: list[str]) -> dict[str, Any]:
    return {
        "trace_id_hash": row.get("trace_id_hash"),
        "tenant_key": row.get("tenant_key"),
        "consent_version": row.get("consent_version"),
        "strategy": row.get("strategy"),
        "task_type": row.get("task_type"),
        "label_source": label.get("source"),
        "label_method": label.get("method"),
        "producers": producers,
        "license": LICENSE,
    }


def _in_validation(trace_hash: str, percent: int) -> bool:
    return int(hashlib.sha256(trace_hash.encode()).hexdigest(), 16) % 100 < percent


def _gate(
    example_text: str, producers: list[str], policy: BuildPolicy, result: BuildResult
) -> bool:
    """Apply the provider, PII and guard rules; count why an example is left out.

    The PII scan is a second, independent pass over the text (the export already redacted it with
    the API's patterns): an example the Python detector still flags is not written.
    """
    if detect_pii(example_text):
        result.excluded["pii_found_by_dataset_scan"] += 1
        return False
    if not policy.allow_unreviewed_provider_terms and not _cleared(
        producers, policy.cleared_providers
    ):
        result.excluded["provider_not_cleared"] += 1
        return False
    if policy.guard and not policy.guard.isdisjoint(ngram_hashes(example_text)):
        result.excluded["shares_ngram_with_guard"] += 1
        return False
    return True


def examples_from_trace(
    row: dict[str, Any], policy: BuildPolicy, result: BuildResult
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The SFT examples and DPO pairs one trace yields (usually one and zero, or none)."""
    sft: list[dict[str, Any]] = []
    dpo: list[dict[str, Any]] = []

    if not row.get("tenant_key") or not row.get("consent_version"):
        result.excluded["row_without_tenant_key_or_consent_version"] += 1
        return sft, dpo
    if row.get("schema_version") != 2:
        result.excluded["row_not_schema_v2"] += 1
        return sft, dpo
    if row.get("content_included") is not True:
        result.excluded["row_without_content"] += 1
        return sft, dpo
    prompt = _prompt_messages(row)
    if prompt is None:
        result.excluded["no_prompt"] += 1
        return sft, dpo

    final: dict[str, Any] = row["final"] if isinstance(row.get("final"), dict) else {}
    final_label: dict[str, Any] = final["label"] if isinstance(final.get("label"), dict) else {}
    final_text = _text(final.get("response"))

    chosen_text: str | None = None
    chosen_label: dict[str, Any] = {}
    chosen_producers: list[str] = []

    # SFT: the answer the collective delivered, when an objective verifier accepted it.
    if _trusted(final_label) == "accepted" and final_text:
        producers = _producers(row, None)
        if _gate(final_text, producers, policy, result):
            record = {
                "messages": [*prompt, {"role": "assistant", "content": final_text}],
                "metadata": _provenance(row, final_label, producers),
            }
            sft.append(record)
            chosen_text, chosen_label, chosen_producers = final_text, final_label, producers
    elif _trusted(final_label) is None:
        result.excluded["final_answer_without_objective_label"] += 1
    else:
        result.excluded["final_answer_not_accepted"] += 1

    # DPO: an accepted answer against an answer the verifier rejected, for the same prompt.
    candidates = [c for c in row.get("candidates", []) if isinstance(c, dict)]
    if chosen_text is None:
        for c in candidates:
            text = _text(c.get("response"))
            if text and _trusted(c.get("label")) == "accepted":
                producers = _producers(row, c)
                if _gate(text, producers, policy, result):
                    chosen_text, chosen_label, chosen_producers = text, c["label"], producers
                    break
    if chosen_text is not None:
        pairs = 0
        for c in candidates:
            text = _text(c.get("response"))
            if not text or text == chosen_text or _trusted(c.get("label")) != "rejected":
                continue
            rejected_producers = _producers(row, c)
            if not _gate(text, rejected_producers, policy, result):
                continue
            dpo.append(
                {
                    "prompt": prompt,
                    "chosen": chosen_text,
                    "rejected": text,
                    "metadata": {
                        **_provenance(row, chosen_label, chosen_producers),
                        "rejected_label_source": c["label"].get("source"),
                        "rejected_producers": rejected_producers,
                    },
                }
            )
            pairs += 1
            if pairs >= policy.max_pairs_per_trace:
                break
    return sft, dpo


def build_datasets(rows: Iterable[dict[str, Any]], policy: BuildPolicy) -> BuildResult:
    """Build the SFT and DPO examples from the rows of the export (already consent-filtered)."""
    result = BuildResult()
    seen: set[str] = set()
    for row in sorted(rows, key=lambda r: str(r.get("trace_id_hash"))):
        result.traces_read += 1
        trace_hash = str(row.get("trace_id_hash"))
        if trace_hash in seen:
            # the export is at-least-once: the same request can appear in two extractions
            result.duplicates += 1
            continue
        seen.add(trace_hash)
        sft, dpo = examples_from_trace(row, policy, result)
        if sft or dpo:
            result.tenant_keys.add(str(row["tenant_key"]))
            result.consent_versions.add(str(row["consent_version"]))
        result.sft.extend(sft)
        result.dpo.extend(dpo)
    return result


def affected_by_erasure(build_manifest: dict[str, Any], erased_tenant_keys: Iterable[str]) -> bool:
    """True when a built dataset holds data of an erased tenant and has to be rebuilt."""
    keys = set(build_manifest.get("lineage", {}).get("tenant_keys", []))
    return bool(keys & set(erased_tenant_keys))


# ─── Writing ──────────────────────────────────────────────────────────────────


def _split(
    records: list[dict[str, Any]], percent: int
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    train: list[dict[str, Any]] = []
    validation: list[dict[str, Any]] = []
    for record in records:
        key = str(record["metadata"]["trace_id_hash"])
        (validation if _in_validation(key, percent) else train).append(record)
    return train, validation


def _write_jsonl(path: Path, records: list[dict[str, Any]]) -> dict[str, Any]:
    lines = "".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in records)
    path.write_text(lines, encoding="utf-8")
    return {"rows": len(records), "sha256": sha256_of(path)}


def write_outputs(
    result: BuildResult,
    policy: BuildPolicy,
    inputs: list[dict[str, Any]],
    output_dir: Path,
    name: str,
    guard_files: list[dict[str, str]],
) -> dict[str, Any]:
    """Write the datasets and the build manifest; return the build manifest."""
    output_dir.mkdir(parents=True, exist_ok=True)
    built_at = datetime.now(timezone.utc).isoformat()
    files: dict[str, dict[str, Any]] = {}
    datasets: dict[str, dict[str, Any]] = {}

    pii_statuses = {i["pii_status"] for i in inputs if i["rows"] > 0} or {"not_scanned"}
    pii_status = "redacted" if "redacted" in pii_statuses else sorted(pii_statuses)[0]
    contamination_status = "clean" if policy.guard else "not_checked"
    scanned = len(result.sft) + len(result.dpo)

    for kind, records in (("sft", result.sft), ("dpo", result.dpo)):
        train, validation = _split(records, policy.validation_percent)
        splits = []
        for split_name, split_records in (("train", train), ("validation", validation)):
            file_name = f"{kind}-{split_name}.jsonl"
            files[file_name] = _write_jsonl(output_dir / file_name, split_records)
            splits.append(
                {
                    "name": split_name,
                    "num_rows": files[file_name]["rows"],
                    "path": file_name,
                    "sha256": files[file_name]["sha256"],
                }
            )
        dataset = {
            "name": f"{name}-{kind}",
            "version": "1.0.0",
            "source_url": "ci-api-training-export:"
            + ",".join(sorted(str(i["extraction_id"]) for i in inputs)),
            "license": LICENSE,
            "format": "jsonl",
            "splits": splits,
            "row_count": len(records),
            "created_at": built_at,
            "tags": ["feedback", kind, "collective-output", "verifier-accepted"],
            "pii_status": pii_status,
            "contamination_status": contamination_status,
            "processing_steps": [
                f"dataset_builder:v{BUILDER_VERSION}",
                "labels:objective-only",
                f"pii-scan:regex:examples={scanned}:detections=0",
                "provider-terms:"
                + ("unreviewed-override" if policy.allow_unreviewed_provider_terms else "cleared"),
            ],
        }
        datasets[kind] = dataset
        (output_dir / f"{name}-{kind}.manifest.yaml").write_text(
            yaml.safe_dump(dataset, sort_keys=False), encoding="utf-8"
        )

    manifest = {
        "builder": {"name": "dataset_builder", "version": BUILDER_VERSION},
        "built_at": built_at,
        "inputs": inputs,
        "policy": {
            "labels": "objective and not weak (verifier or task-specific evaluator)",
            "provider_terms": (
                "unreviewed-override"
                if policy.allow_unreviewed_provider_terms
                else "only providers on the cleared list"
            ),
            "cleared_providers": sorted(policy.cleared_providers),
            "guard_corpus": {"applied": bool(policy.guard), "files": guard_files},
            "max_pairs_per_trace": policy.max_pairs_per_trace,
            "validation_percent": policy.validation_percent,
        },
        "counts": {
            "traces_read": result.traces_read,
            "duplicates": result.duplicates,
            "sft_examples": len(result.sft),
            "dpo_pairs": len(result.dpo),
            "excluded": dict(sorted(result.excluded.items())),
        },
        "datasets": datasets,
        "lineage": {
            "license": LICENSE,
            "tenant_keys": sorted(result.tenant_keys),
            "consent_versions": sorted(result.consent_versions),
        },
        "files": files,
    }
    (output_dir / "build-manifest.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8"
    )
    return manifest


# ─── CLI ──────────────────────────────────────────────────────────────────────


@click.command()
@click.option("--export-dir", required=True, type=click.Path(exists=True, file_okay=False))
@click.option(
    "--manifest",
    "manifests",
    multiple=True,
    type=click.Path(exists=True, dir_okay=False),
    help="Extraction manifest to read (repeat). Default: every extraction-manifest-*.json.",
)
@click.option("--output-dir", required=True, type=click.Path(file_okay=False))
@click.option("--name", default=None, help="Dataset name prefix (default: feedback-<date>)")
@click.option(
    "--cleared-providers",
    "cleared_providers_path",
    default=None,
    type=click.Path(exists=True, dir_okay=False),
    help="YAML/JSON list of providers (or provider/model) whose outputs legal review cleared.",
)
@click.option(
    "--allow-unreviewed-provider-terms",
    is_flag=True,
    help="Train on outputs of providers nobody reviewed. Recorded in the manifest.",
)
@click.option(
    "--guard-corpus",
    "guard_corpus",
    multiple=True,
    type=click.Path(exists=True, dir_okay=False),
    help="JSONL (field `text`) of benchmark test items; an example sharing a 13-gram is dropped.",
)
def main(
    export_dir: str,
    manifests: tuple[str, ...],
    output_dir: str,
    name: str | None,
    cleared_providers_path: str | None,
    allow_unreviewed_provider_terms: bool,
    guard_corpus: tuple[str, ...],
) -> None:
    """Build SFT and DPO datasets from the consent-filtered export."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    export = Path(export_dir)
    paths = (
        [Path(m) for m in manifests]
        if manifests
        else sorted(export.glob("extraction-manifest-*.json"))
    )
    if not paths:
        raise BuilderError(f"no extraction manifest in {export}")

    guard_texts: list[str] = []
    guard_files: list[dict[str, str]] = []
    for g in guard_corpus:
        path = Path(g)
        guard_files.append({"file": path.name, "sha256": sha256_of(path)})
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                guard_texts.append(str(json.loads(line).get("text", "")))
    guard = frozenset(build_guard_index(guard_texts))
    if guard_corpus and not guard:
        raise BuilderError(
            "the guard corpus holds no 13-gram (every item is shorter than 13 words): it would "
            "protect nothing, and the datasets could not be called free of those items"
        )
    policy = BuildPolicy(
        cleared_providers=load_cleared_providers(
            Path(cleared_providers_path) if cleared_providers_path else None
        ),
        allow_unreviewed_provider_terms=allow_unreviewed_provider_terms,
        guard=guard,
    )

    rows: list[dict[str, Any]] = []
    inputs: list[dict[str, Any]] = []
    for path in paths:
        manifest, trace_rows = read_trace_file(path)
        rows.extend(trace_rows)
        inputs.append(
            {
                "manifest": path.name,
                "manifest_sha256": sha256_of(path),
                "extraction_id": manifest.get("extraction_id"),
                "traces_file": manifest["traces_v2"]["file"],
                "traces_sha256": manifest["traces_v2"]["sha256"],
                "rows": len(trace_rows),
                "pii_status": derive_pii_status(manifest.get("pii")),
                "consent": manifest.get("consent", {}).get("policy"),
                "erasures_applied": len(manifest.get("erasures") or []),
            }
        )

    result = build_datasets(rows, policy)
    dataset_name = name or f"feedback-{datetime.now(timezone.utc).strftime('%Y-%m-%d')}"
    build = write_outputs(result, policy, inputs, Path(output_dir), dataset_name, guard_files)

    counts = build["counts"]
    click.echo(
        f"traces read: {counts['traces_read']}  duplicates: {counts['duplicates']}  "
        f"SFT: {counts['sft_examples']}  DPO pairs: {counts['dpo_pairs']}"
    )
    for reason, count in counts["excluded"].items():
        click.echo(f"  excluded {count:>6}  {reason}")
    if not counts["sft_examples"] and not counts["dpo_pairs"]:
        click.echo(
            "Nothing to train on. If examples were excluded as provider_not_cleared, the providers "
            "that produced them have not been cleared by review (--cleared-providers)."
        )
    click.echo(f"Manifest: {Path(output_dir) / 'build-manifest.json'}")


if __name__ == "__main__":
    main()
