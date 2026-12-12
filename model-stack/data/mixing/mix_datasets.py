# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Dataset mixing pipeline.

Takes multiple dataset paths with mixing weights (from YAML config),
supports temperature-based sampling and epoch/token-count mixing,
and outputs a single shuffled mixed dataset.

Provenance gate (MS2-F11, R3-21). Before any record is read, every source must carry a license that
is on the allowlist (`license_allowlist.yaml`), the SHA-256 of its file (checked against the bytes)
and the date it was collected. Its PII and contamination statuses are not taken from the config:
each source names the report of the PII filter (`pii_report`) and of the contamination detector
(`contamination_report`), and the mix reads the status from them, after checking that the report
describes this very file (its SHA-256, or the SHA-256 of the file the next stage cleaned into this
one). A status typed into the config that disagrees with its report is a problem too. A source that
fails any of this is a hard failure naming each problem, not a warning.
"""

from __future__ import annotations

import hashlib
import json
import logging
import random
import time
from pathlib import Path
from typing import Any

import click
import jsonlines
import yaml
from pydantic import BaseModel, Field, field_validator
from tqdm import tqdm

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Config models
# ---------------------------------------------------------------------------


class DatasetSource(BaseModel):
    """A single dataset source in the mix."""

    path: str
    weight: float = Field(gt=0.0)
    name: str | None = None
    max_epochs: float = Field(default=float("inf"), gt=0.0)
    max_tokens: int | None = None  # If set, limits total tokens from this source
    # Provenance, required by `verify_mix_provenance` when the mix runs (optional here so that a
    # manifest can be parsed and validated before its data has been collected).
    license: str | None = None
    sha256: str | None = None
    collected_at: str | None = None
    pii_status: str | None = None
    contamination_status: str | None = None
    # Reports written by data/curation/pii_filter.py and data/contamination/detect_contamination.py
    # for this file; the statuses above are read from them.
    pii_report: str | None = None
    contamination_report: str | None = None

    @field_validator("name", mode="before")
    @classmethod
    def default_name(cls, v: str | None, info: Any) -> str:
        if v is None:
            return Path(info.data.get("path", "unknown")).stem
        return v


class MixConfig(BaseModel):
    """Configuration for dataset mixing."""

    sources: list[DatasetSource]
    output_path: str
    seed: int = 42
    temperature: float = Field(default=1.0, gt=0.0)
    total_tokens: int | None = None  # Total token budget for the mix
    total_samples: int | None = None  # Total sample budget
    shuffle_buffer_size: int = 100_000
    max_repetition: float = Field(default=3.0, gt=0.0)  # Max times a source can be repeated

    @field_validator("sources")
    @classmethod
    def at_least_one(cls, v: list[DatasetSource]) -> list[DatasetSource]:
        if not v:
            raise ValueError("At least one dataset source is required")
        return v


# ---------------------------------------------------------------------------
# Provenance gate
# ---------------------------------------------------------------------------

DEFAULT_LICENSE_ALLOWLIST = Path(__file__).with_name("license_allowlist.yaml")
PII_STATUSES_ALLOWED = frozenset({"clean", "redacted"})
CONTAMINATION_STATUSES_ALLOWED = frozenset({"clean"})


class ProvenanceViolationError(Exception):
    """A source of the mix lacks what it needs to be trained on."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = problems


def load_license_allowlist(path: Path = DEFAULT_LICENSE_ALLOWLIST) -> frozenset[str]:
    """The license ids a source may carry, lower-cased."""
    with open(path, encoding="utf-8") as handle:
        raw = yaml.safe_load(handle) or {}
    return frozenset(str(item).strip().lower() for item in raw.get("allowed_licenses", []))


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _load_report(path_str: str | None) -> dict[str, Any] | None:
    if not path_str:
        return None
    path = Path(path_str)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def contamination_evidence(report: dict[str, Any], sha: str) -> tuple[str, str | None]:
    """(status of the file whose SHA-256 is `sha`, SHA-256 of the input it was cleaned from).

    The file is either the input the detector checked (`training_sha256`) or the file it cleaned
    into (`cleaning.output_sha256`); a report about another file gives `not_this_file`.
    """
    cleaning = report.get("cleaning") or {}
    if isinstance(cleaning, dict) and cleaning.get("output_sha256") == sha:
        return str(cleaning.get("contamination_status") or "unchecked"), report.get(
            "training_sha256"
        )
    if report.get("training_sha256") == sha:
        return str(report.get("contamination_status") or "unchecked"), None
    return "not_this_file", None


def _check_statuses(src: DatasetSource, name: str, sha: str, problems: list[str]) -> None:
    contamination = _load_report(src.contamination_report)
    cleaned_from: str | None = None
    if contamination is None:
        problems.append(
            f"{name}: no readable contamination_report (the status is read from the detector's "
            "report, not from the config)"
        )
        measured_contamination = None
    else:
        measured_contamination, cleaned_from = contamination_evidence(contamination, sha)
        if measured_contamination == "not_this_file":
            problems.append(f"{name}: contamination_report describes another file")
        elif measured_contamination not in CONTAMINATION_STATUSES_ALLOWED:
            problems.append(
                f"{name}: contamination_status {measured_contamination!r} in its report "
                "(need 'clean')"
            )
        if (
            src.contamination_status
            and measured_contamination != "not_this_file"
            and src.contamination_status != measured_contamination
        ):
            problems.append(
                f"{name}: config says contamination_status {src.contamination_status!r}, "
                f"the report says {measured_contamination!r}"
            )

    pii = _load_report(src.pii_report)
    if pii is None:
        problems.append(
            f"{name}: no readable pii_report (the status is read from the PII filter's report, "
            "not from the config)"
        )
        return
    # The PII filter ran on this file, or on the file the contamination stage cleaned into this
    # one (cleaning removes records, it does not add text).
    pii_sha = pii.get("output_sha256")
    if pii_sha != sha and not (cleaned_from and pii_sha == cleaned_from):
        problems.append(f"{name}: pii_report describes another file")
        return
    measured_pii = str(pii.get("pii_status") or "")
    if measured_pii not in PII_STATUSES_ALLOWED:
        problems.append(
            f"{name}: pii_status {measured_pii or None!r} in its report (need one of "
            f"{sorted(PII_STATUSES_ALLOWED)})"
        )
    if src.pii_status and src.pii_status != measured_pii:
        problems.append(
            f"{name}: config says pii_status {src.pii_status!r}, the report says {measured_pii!r}"
        )


def verify_mix_provenance(
    sources: list[DatasetSource],
    allowed_licenses: frozenset[str],
) -> list[str]:
    """Every problem that stops a source from being mixed; an empty list means all may be."""
    problems: list[str] = []
    for src in sources:
        name = src.name or src.path
        license_id = (src.license or "").strip().lower()
        if not license_id:
            problems.append(f"{name}: no license")
        elif license_id not in allowed_licenses:
            problems.append(f"{name}: license {src.license!r} is not on the allowlist")

        if not src.collected_at:
            problems.append(f"{name}: no collected_at")

        if not src.sha256:
            problems.append(f"{name}: no sha256")
        else:
            path = Path(src.path)
            if not path.exists():
                problems.append(f"{name}: file not found for the sha256 check ({src.path})")
            elif sha256_of(path) != src.sha256.strip().lower():
                problems.append(f"{name}: sha256 does not match the file")

        if src.sha256:
            # Without a checksum no report can be tied to this file; "no sha256" already fails.
            _check_statuses(src, name, src.sha256.strip().lower(), problems)
    return problems


# ---------------------------------------------------------------------------
# Counting utilities
# ---------------------------------------------------------------------------


def count_records(path: Path) -> int:
    """Count records in a JSONL file."""
    count = 0
    with jsonlines.open(path, mode="r") as reader:
        for _ in reader:
            count += 1
    return count


def estimate_tokens(text: str) -> int:
    """Estimate token count from text using whitespace heuristic (~1.3 tokens per word)."""
    return int(len(text.split()) * 1.3)


# ---------------------------------------------------------------------------
# Temperature-based weight adjustment
# ---------------------------------------------------------------------------


def apply_temperature(weights: list[float], temperature: float) -> list[float]:
    """
    Apply temperature scaling to mixing weights.

    temperature < 1.0: sharpens distribution (favors higher-weight sources)
    temperature = 1.0: no change
    temperature > 1.0: flattens distribution (more uniform mixing)
    """
    if temperature == 1.0:
        return weights

    # Apply temperature: w_i^(1/T) then renormalize
    scaled = [w ** (1.0 / temperature) for w in weights]
    total = sum(scaled)
    return [w / total for w in scaled]


# ---------------------------------------------------------------------------
# Core mixing
# ---------------------------------------------------------------------------


def run_mix_datasets(
    config: MixConfig,
    report_path: Path,
    allowed_licenses: frozenset[str] | None = None,
) -> dict[str, Any]:
    """Execute the dataset mixing pipeline.

    Raises ProvenanceViolationError, before reading any record, when a source lacks an allowed
    license, a matching sha256, a collection date, or PII and contamination reports about this file
    that say it is clean (PII `clean` or `redacted`).
    """
    start_time = time.time()
    rng = random.Random(config.seed)

    problems = verify_mix_provenance(
        config.sources,
        allowed_licenses if allowed_licenses is not None else load_license_allowlist(),
    )
    if problems:
        raise ProvenanceViolationError(problems)

    output_path = Path(config.output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    # Phase 1: Count source sizes
    logger.info("Phase 1: Counting source dataset sizes...")
    source_sizes: dict[str, int] = {}
    for src in config.sources:
        src_path = Path(src.path)
        if not src_path.exists():
            raise FileNotFoundError(f"Source dataset not found: {src_path}")
        size = count_records(src_path)
        source_sizes[src.name or src.path] = size
        logger.info("  %s: %d records", src.name, size)

    # Phase 2: Compute effective weights with temperature
    raw_weights = [src.weight for src in config.sources]
    total_raw = sum(raw_weights)
    normalized = [w / total_raw for w in raw_weights]
    effective_weights = apply_temperature(normalized, config.temperature)

    logger.info("Effective weights (temp=%.2f):", config.temperature)
    # zip lengths are equal by construction: normalized/effective_weights are
    # list comprehensions derived 1:1 from config.sources.
    for src, w, ew in zip(config.sources, normalized, effective_weights, strict=True):
        logger.info("  %s: raw=%.4f effective=%.4f", src.name, w, ew)

    # Phase 3: Compute sample counts per source
    if config.total_samples is not None:
        total_budget = config.total_samples
    elif config.total_tokens is not None:
        # Rough estimate: assume ~250 tokens per sample on average
        total_budget = config.total_tokens // 250
    else:
        # Default: one epoch of the largest source
        total_budget = sum(source_sizes.values())

    samples_per_source: dict[str, int] = {}
    for src, ew in zip(config.sources, effective_weights, strict=True):
        src_name = src.name or src.path
        desired = int(total_budget * ew)
        src_size = source_sizes[src_name]

        # Enforce max repetition
        max_from_epochs = int(src_size * min(src.max_epochs, config.max_repetition))
        actual = min(desired, max_from_epochs)

        # Enforce token budget per source
        if src.max_tokens is not None:
            # Rough: ~250 tokens per sample
            token_limited = src.max_tokens // 250
            actual = min(actual, token_limited)

        samples_per_source[src_name] = actual
        epochs_used = actual / max(src_size, 1)
        logger.info("  %s: %d samples (%.2f epochs of %d)", src_name, actual, epochs_used, src_size)

    # Phase 4: Sample from each source
    logger.info("Phase 4: Sampling records...")
    all_records: list[dict[str, Any]] = []

    for src in config.sources:
        src_name = src.name or src.path
        target_count = samples_per_source[src_name]
        src_path = Path(src.path)
        src_size = source_sizes[src_name]

        if target_count == 0:
            continue

        # Full epochs
        full_epochs = target_count // max(src_size, 1)
        remainder = target_count - (full_epochs * src_size)

        records: list[dict[str, Any]] = []
        with jsonlines.open(src_path, mode="r") as reader:
            for record in reader:
                records.append(record)

        for epoch in range(full_epochs):
            for record in records:
                enriched = dict(record)
                enriched.setdefault("metadata", {})["_mix_source"] = src_name
                enriched["metadata"]["_mix_epoch"] = epoch
                all_records.append(enriched)

        # Partial epoch: sample remainder
        if remainder > 0 and records:
            sampled = rng.sample(records, min(remainder, len(records)))
            for record in sampled:
                enriched = dict(record)
                enriched.setdefault("metadata", {})["_mix_source"] = src_name
                enriched["metadata"]["_mix_epoch"] = full_epochs
                all_records.append(enriched)

        logger.info(
            "  Sampled %d records from %s (%d full epochs + %d partial)",
            min(target_count, len(records) * (full_epochs + 1)),
            src_name,
            full_epochs,
            remainder,
        )

    # Phase 5: Shuffle and write
    logger.info("Phase 5: Shuffling %d total records...", len(all_records))
    rng.shuffle(all_records)

    # Apply token budget if specified
    if config.total_tokens is not None:
        logger.info("Applying token budget: %d tokens", config.total_tokens)
        token_count = 0
        trimmed: list[dict[str, Any]] = []
        for record in all_records:
            text = record.get("text", "")
            tokens = estimate_tokens(text)
            if token_count + tokens > config.total_tokens:
                break
            trimmed.append(record)
            token_count += tokens
        logger.info("Token budget: kept %d records (%d tokens)", len(trimmed), token_count)
        all_records = trimmed

    logger.info("Writing %d records to %s...", len(all_records), output_path)
    with jsonlines.open(output_path, mode="w") as writer:
        for record in tqdm(all_records, desc="Writing mixed dataset", unit=" records"):
            writer.write(record)

    elapsed = time.time() - start_time

    # Build report
    source_counts: dict[str, int] = {}
    for record in all_records:
        src = record.get("metadata", {}).get("_mix_source", "unknown")
        source_counts[src] = source_counts.get(src, 0) + 1

    report = {
        "output_file": str(output_path),
        "config": {
            "seed": config.seed,
            "temperature": config.temperature,
            "total_tokens": config.total_tokens,
            "total_samples": config.total_samples,
            "max_repetition": config.max_repetition,
        },
        "sources": {
            src.name: {
                "path": src.path,
                "license": src.license,
                "sha256": src.sha256,
                "collected_at": src.collected_at,
                "pii_report": src.pii_report,
                "contamination_report": src.contamination_report,
                "raw_weight": src.weight,
                "effective_weight": round(ew, 6),
                "source_size": source_sizes.get(src.name or src.path, 0),
                "samples_target": samples_per_source.get(src.name or src.path, 0),
                "samples_actual": source_counts.get(src.name or src.path, 0),
                "epochs_used": round(
                    source_counts.get(src.name or src.path, 0)
                    / max(source_sizes.get(src.name or src.path, 1), 1),
                    3,
                ),
            }
            for src, ew in zip(config.sources, effective_weights, strict=True)
        },
        "total_records_output": len(all_records),
        "elapsed_seconds": round(elapsed, 2),
    }

    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)

    logger.info("Mix complete: %d records written in %.1fs", len(all_records), elapsed)
    return report


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command("mix-datasets")
@click.option(
    "--config",
    "config_path",
    required=True,
    type=click.Path(exists=True),
    help="Mix config YAML file",
)
@click.option(
    "--report", "report_path", default=None, type=click.Path(), help="Output report JSON path"
)
@click.option("--seed", default=None, type=int, help="Override random seed from config")
@click.option("--temperature", default=None, type=float, help="Override temperature from config")
@click.option("--total-samples", default=None, type=int, help="Override total sample count")
@click.option("--total-tokens", default=None, type=int, help="Override total token budget")
@click.option(
    "--license-allowlist",
    "license_allowlist",
    default=str(DEFAULT_LICENSE_ALLOWLIST),
    type=click.Path(exists=True),
    help="YAML with the licenses a source may carry (default: license_allowlist.yaml)",
)
@click.option(
    "--log-level",
    default="INFO",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR"]),
)
def cli(
    config_path: str,
    report_path: str | None,
    seed: int | None,
    temperature: float | None,
    total_samples: int | None,
    total_tokens: int | None,
    license_allowlist: str,
    log_level: str,
) -> None:
    """Mix multiple datasets according to weighted config."""
    logging.basicConfig(
        level=getattr(logging, log_level),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    with open(config_path, encoding="utf-8") as f:
        raw_config = yaml.safe_load(f)

    config = MixConfig(**raw_config)

    # CLI overrides
    if seed is not None:
        config.seed = seed
    if temperature is not None:
        config.temperature = temperature
    if total_samples is not None:
        config.total_samples = total_samples
    if total_tokens is not None:
        config.total_tokens = total_tokens

    output_p = Path(config.output_path)
    if report_path is None:
        report_p = output_p.with_suffix(".mix_report.json")
    else:
        report_p = Path(report_path)

    try:
        report = run_mix_datasets(
            config, report_p, allowed_licenses=load_license_allowlist(Path(license_allowlist))
        )
    except ProvenanceViolationError as exc:
        raise click.ClickException(
            "the mix was not run; sources without the required provenance:\n  - "
            + "\n  - ".join(exc.problems)
        ) from exc

    click.echo("\n--- Dataset Mix Report ---")
    click.echo(f"Total output records: {report['total_records_output']:>10,}")
    click.echo("\nSource breakdown:")
    for name, info in report["sources"].items():
        click.echo(
            f"  {name:30s} "
            f"samples={info['samples_actual']:>8,} "
            f"epochs={info['epochs_used']:.2f} "
            f"weight={info['effective_weight']:.4f}"
        )
    click.echo(f"\nElapsed time: {report['elapsed_seconds']:.1f}s")
    click.echo(f"Output: {report['output_file']}")
    click.echo(f"Report: {report_p}")


if __name__ == "__main__":
    cli()
