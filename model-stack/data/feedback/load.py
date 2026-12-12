# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Feedback Load: Register staging data into the training pipeline.

Copies approved staging JSONL to dated dataset directories and registers
them in the dataset manifest registry for inclusion in training mixes.

Usage:
  python data/feedback/load.py \
    --staging-dir ./data/feedback/staging \
    --sft-dir ./data/sft/feedback \
    --dpo-dir ./data/preference/feedback \
    --manifest-dir ./datasets/manifests \
    --lineage-dir ./datasets/lineage
"""

from __future__ import annotations

import json
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path

import click
import yaml

from data.curation.pii_filter import detect_pii

logger = logging.getLogger(__name__)


def measure_pii(path: Path) -> tuple[int, int]:
    """Scan the text of every record of a JSONL file: (records scanned, detections).

    The top-level `metadata` object (hashes, scores, labels) is skipped: it is not free text, and
    a hash that happens to be all digits would read as a phone or card number.
    """
    scanned = 0
    detections = 0

    def walk(value: object) -> int:
        if isinstance(value, str):
            return len(detect_pii(value))
        if isinstance(value, dict):
            return sum(walk(v) for v in value.values())
        if isinstance(value, list):
            return sum(walk(v) for v in value)
        return 0

    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            scanned += 1
            record = json.loads(line)
            if isinstance(record, dict):
                record = {k: v for k, v in record.items() if k != "metadata"}
            detections += walk(record)
    return scanned, detections


def pii_status_of(path: Path, export_pii_status: str) -> tuple[str, str]:
    """The PII status of a dataset file, from a measurement of THAT file, and the step that says so.

    Never declared: `clean` is only returned after the records were scanned and nothing was found
    (and the export it came from did not report PII above its limit).
    """
    scanned, detections = measure_pii(path)
    step = f"pii-scan:regex:records={scanned}:detections={detections}"
    if scanned == 0:
        return "not_scanned", step
    if detections > 0 or export_pii_status == "contains_pii":
        return "contains_pii", step
    return "clean", step


# License recorded for datasets built from customer data: not a public license, a statement that
# every row comes from an organization that opted in (R0-33). The consent versions are in lineage.
CUSTOMER_CONSENT_LICENSE = "customer-consent-opt-in"


@click.command()
@click.option(
    "--staging-dir", required=True, type=click.Path(exists=True), help="Staging directory"
)
@click.option("--sft-dir", required=True, type=click.Path(), help="SFT output directory")
@click.option("--dpo-dir", required=True, type=click.Path(), help="DPO output directory")
@click.option(
    "--manifest-dir", required=True, type=click.Path(), help="Dataset manifests directory"
)
@click.option("--lineage-dir", required=True, type=click.Path(), help="Lineage records directory")
def main(
    staging_dir: str,
    sft_dir: str,
    dpo_dir: str,
    manifest_dir: str,
    lineage_dir: str,
) -> None:
    """Load approved staging data into training datasets."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    staging = Path(staging_dir)
    sft_out = Path(sft_dir)
    dpo_out = Path(dpo_dir)
    manifests = Path(manifest_dir)
    lineage = Path(lineage_dir)

    for d in [sft_out, dpo_out, manifests, lineage]:
        d.mkdir(parents=True, exist_ok=True)

    date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    # Nothing is registered for training unless the staging data comes from an opt-in export and
    # says what was measured about its PII (R0-33).
    staging_report_path = staging / "staging_report.json"
    report = json.loads(staging_report_path.read_text()) if staging_report_path.exists() else {}
    provenance = report.get("provenance") if isinstance(report, dict) else None
    if not isinstance(provenance, dict) or not isinstance(provenance.get("consent"), dict):
        raise click.ClickException(
            "staging_report.json has no consent provenance: the staging data does not come from "
            "an opt-in export (extract.py writes provenance.json, transform.py carries it). "
            "Refusing to register it for training."
        )
    export_pii_status = (provenance.get("pii") or {}).get("status", "not_scanned")

    # Copy SFT staging to dated file
    sft_staging = staging / "sft_staging.jsonl"
    if sft_staging.exists() and sft_staging.stat().st_size > 0:
        sft_dest = sft_out / f"feedback-sft-{date_str}.jsonl"
        shutil.copy2(sft_staging, sft_dest)
        with open(sft_dest) as f:
            sft_count = sum(1 for _ in f)
        logger.info(f"SFT: {sft_count} records → {sft_dest}")

        sft_pii_status, sft_pii_step = pii_status_of(sft_dest, export_pii_status)
        if sft_pii_status == "contains_pii":
            raise click.ClickException(
                f"{sft_dest} still contains PII ({sft_pii_step}); not registered for training"
            )

        # Write manifest
        sft_manifest = {
            "name": f"feedback-sft-{date_str}",
            "version": "1.0.0",
            "source_url": "ci-api-execution-outcomes",
            "license": CUSTOMER_CONSENT_LICENSE,
            "format": "jsonl",
            "splits": [
                {
                    "name": "train",
                    "num_rows": sft_count,
                    "path": str(sft_dest),
                }
            ],
            "row_count": sft_count,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "tags": ["feedback", "sft", "ci-api", "routing-optimization"],
            "pii_status": sft_pii_status,
            "processing_steps": [sft_pii_step, f"export:{provenance.get('extraction_id')}"],
            "contamination_status": "not_checked",
        }
        with open(manifests / f"feedback_sft_{date_str}.yaml", "w") as f:
            yaml.dump(sft_manifest, f, default_flow_style=False)
    else:
        logger.info("No SFT staging data to load")

    # Copy DPO staging to dated file
    dpo_staging = staging / "dpo_staging.jsonl"
    if dpo_staging.exists() and dpo_staging.stat().st_size > 0:
        dpo_dest = dpo_out / f"feedback-dpo-{date_str}.jsonl"
        shutil.copy2(dpo_staging, dpo_dest)
        with open(dpo_dest) as f:
            dpo_count = sum(1 for _ in f)
        logger.info(f"DPO: {dpo_count} records → {dpo_dest}")

        dpo_pii_status, dpo_pii_step = pii_status_of(dpo_dest, export_pii_status)
        if dpo_pii_status == "contains_pii":
            raise click.ClickException(
                f"{dpo_dest} still contains PII ({dpo_pii_step}); not registered for training"
            )

        dpo_manifest = {
            "name": f"feedback-dpo-{date_str}",
            "version": "1.0.0",
            "source_url": "ci-api-shadow-evaluations",
            "license": CUSTOMER_CONSENT_LICENSE,
            "format": "jsonl",
            "splits": [
                {
                    "name": "train",
                    "num_rows": dpo_count,
                    "path": str(dpo_dest),
                }
            ],
            "row_count": dpo_count,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "tags": ["feedback", "dpo", "ci-api", "preference-learning"],
            "pii_status": dpo_pii_status,
            "processing_steps": [dpo_pii_step, f"export:{provenance.get('extraction_id')}"],
            "contamination_status": "not_checked",
        }
        with open(manifests / f"feedback_dpo_{date_str}.yaml", "w") as f:
            yaml.dump(dpo_manifest, f, default_flow_style=False)
    else:
        logger.info("No DPO staging data to load")

    # Write lineage record
    lineage_record = {
        "date": date_str,
        "loaded_at": datetime.now(timezone.utc).isoformat(),
        "provenance": provenance,
        "staging_report": report,
    }
    with open(lineage / f"feedback-lineage-{date_str}.json", "w") as f:
        json.dump(lineage_record, f, indent=2, default=str)

    logger.info(f"Lineage record written to {lineage / f'feedback-lineage-{date_str}.json'}")


if __name__ == "__main__":
    main()
