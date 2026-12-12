# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Data ingestion CLI: downloads/loads data from various sources, normalizes to a standard
schema, validates, and outputs standardized JSONL with a dataset manifest.

Provenance is mandatory (MS2-F11, MS1-F18): every ingestion declares the data's license (the
manifest no longer says `unknown`), a download must be https from an allowed host and must match
the SHA-256 the source's manifest promises (a mismatch deletes the file and fails the run), and the
manifest records the SHA-256 of the file it wrote.
"""

from __future__ import annotations

import hashlib
import json
import logging
import sys
import time
from collections.abc import Iterable, Iterator
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import click
import jsonlines
import pandas as pd
import pyarrow.parquet as pq
from pydantic import BaseModel, Field, ValidationError
from tqdm import tqdm

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Standard record schema
# ---------------------------------------------------------------------------


class StandardRecord(BaseModel):
    """Canonical record format for the training pipeline."""

    text: str = Field(min_length=1)
    source: str
    language: str = "en"
    timestamp: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# Source readers
# ---------------------------------------------------------------------------


def _read_jsonl(path: Path) -> Iterator[dict[str, Any]]:
    with jsonlines.open(path, mode="r") as reader:
        yield from reader


def _read_parquet(path: Path) -> Iterator[dict[str, Any]]:
    table = pq.read_table(path)
    for batch in table.to_batches(max_chunksize=10_000):
        df = batch.to_pandas()
        for _, row in df.iterrows():
            yield row.to_dict()


def _read_csv(path: Path) -> Iterator[dict[str, Any]]:
    for chunk in pd.read_csv(path, chunksize=10_000):
        for _, row in chunk.iterrows():
            yield row.to_dict()


def _read_huggingface(dataset_name: str, split: str = "train") -> Iterator[dict[str, Any]]:
    # 2026-10-18 mypy resolves the repo's own datasets/ data directory (an
    # empty namespace package) instead of the HF library, so it cannot see
    # load_dataset; verified the symbol exists in site-packages.
    from datasets import load_dataset  # type: ignore[attr-defined]

    ds = load_dataset(dataset_name, split=split, streaming=True)
    yield from ds


READERS = {
    "jsonl": _read_jsonl,
    "parquet": _read_parquet,
    "csv": _read_csv,
}


# ---------------------------------------------------------------------------
# Normalizer
# ---------------------------------------------------------------------------

TEXT_FIELD_CANDIDATES = ["text", "content", "body", "document", "passage", "sentence", "input"]


def _normalize_record(raw: dict[str, Any], source_name: str) -> StandardRecord | None:
    """Attempt to normalize a raw record to the standard schema."""
    text = None
    for candidate in TEXT_FIELD_CANDIDATES:
        if candidate in raw and isinstance(raw[candidate], str) and raw[candidate].strip():
            text = raw[candidate].strip()
            break

    if text is None:
        return None

    language = raw.get("language", raw.get("lang", "en"))
    if not isinstance(language, str):
        language = "en"

    timestamp = raw.get("timestamp", raw.get("date", raw.get("created_at")))
    if timestamp is not None:
        timestamp = str(timestamp)

    # Collect remaining fields as metadata
    reserved = set(TEXT_FIELD_CANDIDATES) | {
        "language",
        "lang",
        "timestamp",
        "date",
        "created_at",
        "source",
    }
    metadata = {k: v for k, v in raw.items() if k not in reserved and _is_serializable(v)}

    return StandardRecord(
        text=text,
        source=raw.get("source", source_name),
        language=language,
        timestamp=timestamp,
        metadata=metadata,
    )


def _is_serializable(v: Any) -> bool:
    try:
        json.dumps(v)
        return True
    except (TypeError, ValueError):
        return False


# ---------------------------------------------------------------------------
# Provenance
# ---------------------------------------------------------------------------

UNSET_LICENSES = frozenset({"", "unknown", "none", "n/a", "tbd"})


def require_license(value: str | None) -> str:
    """The license a manifest may record; `unknown` and blanks are not licenses."""
    cleaned = (value or "").strip()
    if cleaned.lower() in UNSET_LICENSES:
        raise ValueError(
            "a license is required (an SPDX id such as apache-2.0, or customer-consent-opt-in); "
            f"got {value!r}"
        )
    return cleaned


def validate_download_url(url: str, allowed_hosts: Iterable[str]) -> str:
    """Accept only https URLs whose host is on the allowlist (no http, no file://)."""
    parsed = urlparse(url)
    if parsed.scheme != "https":
        raise ValueError(f"only https downloads are allowed, got scheme {parsed.scheme!r}")
    hosts = {h.strip().lower() for h in allowed_hosts if h.strip()}
    if not hosts:
        raise ValueError("a download needs at least one --allowed-host")
    host = (parsed.hostname or "").lower()
    if host not in hosts:
        raise ValueError(f"host {host!r} is not in the allowlist {sorted(hosts)}")
    return url


def sha256_file(path: Path) -> str:
    """SHA-256 of the bytes of a file."""
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_download(path: Path, expected_sha256: str) -> None:
    """Fail, and delete the file, when its SHA-256 is not the one the source promised."""
    actual = sha256_file(path)
    if actual != expected_sha256.strip().lower():
        path.unlink(missing_ok=True)
        raise ValueError(
            f"SHA-256 mismatch for {path.name}: expected {expected_sha256}, got {actual}; "
            "the download was deleted"
        )


# ---------------------------------------------------------------------------
# Manifest writer
# ---------------------------------------------------------------------------


def _write_manifest(
    output_path: Path,
    source: str,
    fmt: str,
    row_count: int,
    sha256: str,
    license_id: str,
) -> Path:
    manifest = {
        "name": output_path.stem,
        "version": "1.0.0",
        "source_url": source,
        "license": require_license(license_id),
        "format": "jsonl",
        "splits": [
            {
                "name": "full",
                "num_rows": row_count,
                "path": output_path.name,
                "sha256": sha256,
            }
        ],
        "row_count": row_count,
        "created_at": datetime.utcnow().isoformat(),
        "collection_date": datetime.utcnow().isoformat(),
        "sha256": sha256,
        "tags": [fmt],
        "pii_status": "not_scanned",
        "contamination_status": "not_checked",
        "exclusion_policy": "none",
    }

    import yaml

    manifest_path = output_path.with_suffix(".manifest.yaml")
    with open(manifest_path, "w", encoding="utf-8") as f:
        yaml.dump(manifest, f, default_flow_style=False, sort_keys=False)

    return manifest_path


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command("ingest")
@click.option("--source", required=True, help="Source URL, file path, or HuggingFace dataset name")
@click.option(
    "--format",
    "fmt",
    type=click.Choice(["jsonl", "parquet", "csv", "huggingface"]),
    required=True,
    help="Input data format",
)
@click.option("--output", required=True, type=click.Path(), help="Output JSONL file path")
@click.option(
    "--split", default="train", help="HuggingFace split name (only for huggingface format)"
)
@click.option("--max-rows", default=None, type=int, help="Maximum rows to ingest")
@click.option("--source-name", default=None, help="Override source name in records")
@click.option(
    "--license",
    "license_id",
    required=True,
    help="License of the data (SPDX id, or customer-consent-opt-in). `unknown` is refused.",
)
@click.option(
    "--allowed-host",
    "allowed_hosts",
    multiple=True,
    help="Host a https download may come from (repeat). Required for a URL source.",
)
@click.option(
    "--source-sha256",
    default=None,
    help="SHA-256 of the file the source's manifest promises. Required for a URL source.",
)
@click.option(
    "--log-level",
    default="INFO",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR"]),
)
def cli(
    source: str,
    fmt: str,
    output: str,
    split: str,
    max_rows: int | None,
    source_name: str | None,
    license_id: str,
    allowed_hosts: tuple[str, ...],
    source_sha256: str | None,
    log_level: str,
) -> None:
    """Ingest data from various sources into standardized JSONL format."""
    logging.basicConfig(
        level=getattr(logging, log_level),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    try:
        license_id = require_license(license_id)
    except ValueError as exc:
        raise click.UsageError(str(exc)) from exc

    output_path = Path(output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    if source_name is None:
        source_name = source if fmt == "huggingface" else Path(source).stem

    logger.info("Starting ingestion: source=%s format=%s output=%s", source, fmt, output)
    start_time = time.time()

    # Set up reader
    if fmt == "huggingface":
        records_iter = _read_huggingface(source, split=split)
    else:
        source_path = Path(source)
        if not source_path.exists():
            # Attempt download if it looks like a URL
            parsed = urlparse(source)
            if parsed.scheme in ("http", "https", "ftp", "file"):
                if not source_sha256:
                    raise click.UsageError("a URL source needs --source-sha256")
                try:
                    validate_download_url(source, allowed_hosts)
                    source_path = _download_file(source, output_path.parent)
                    verify_download(source_path, source_sha256)
                except ValueError as exc:
                    raise click.ClickException(str(exc)) from exc
            else:
                logger.error("Source file not found: %s", source)
                sys.exit(1)
        reader = READERS.get(fmt)
        if reader is None:
            logger.error("Unsupported format: %s", fmt)
            sys.exit(1)
        records_iter = reader(source_path)

    # Process and write
    total_read = 0
    total_written = 0
    total_skipped = 0

    with jsonlines.open(output_path, mode="w") as writer:
        for raw in tqdm(records_iter, desc="Ingesting", unit=" records"):
            total_read += 1

            if max_rows is not None and total_written >= max_rows:
                break

            try:
                record = _normalize_record(raw, source_name)
            except (ValidationError, Exception) as e:
                logger.debug("Skipping invalid record %d: %s", total_read, e)
                total_skipped += 1
                continue

            if record is None:
                total_skipped += 1
                continue

            line = record.model_dump(mode="json")
            writer.write(line)
            total_written += 1

    elapsed = time.time() - start_time
    # The SHA-256 of the file itself, not of a re-serialization of its records: this is the value
    # a later stage (the mix) checks the bytes against.
    file_sha256 = sha256_file(output_path)

    # Write manifest
    manifest_path = _write_manifest(
        output_path,
        source=source,
        fmt=fmt,
        row_count=total_written,
        sha256=file_sha256,
        license_id=license_id,
    )

    logger.info(
        "Ingestion complete: read=%d written=%d skipped=%d elapsed=%.1fs",
        total_read,
        total_written,
        total_skipped,
        elapsed,
    )
    logger.info("Output: %s", output_path)
    logger.info("Manifest: %s", manifest_path)
    logger.info("SHA-256: %s", file_sha256)

    # Print summary
    click.echo("\n--- Ingestion Summary ---")
    click.echo(f"Records read:    {total_read:>10,}")
    click.echo(f"Records written: {total_written:>10,}")
    click.echo(f"Records skipped: {total_skipped:>10,}")
    click.echo(f"Elapsed time:    {elapsed:>10.1f}s")
    click.echo(f"Output file:     {output_path}")
    click.echo(f"Manifest file:   {manifest_path}")


def _download_file(url: str, dest_dir: Path) -> Path:
    """Download a file from a URL to the destination directory."""
    import urllib.request

    filename = Path(urlparse(url).path).name or "downloaded_data"
    dest = dest_dir / filename
    logger.info("Downloading %s -> %s", url, dest)

    with tqdm(unit="B", unit_scale=True, desc="Downloading") as pbar:

        def _reporthook(block_num: int, block_size: int, total_size: int) -> None:
            if total_size > 0:
                pbar.total = total_size
            pbar.update(block_size)

        urllib.request.urlretrieve(url, dest, reporthook=_reporthook)

    logger.info("Download complete: %s (%.1f MB)", dest, dest.stat().st_size / 1e6)
    return dest


if __name__ == "__main__":
    cli()
