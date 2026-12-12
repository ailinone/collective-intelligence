# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Consent and PII provenance of a training export (R0-33).

The API export (`api/src/jobs/training-data-export-job.ts`) writes, in its extraction manifest:

  consent: {policy: "opt-in", organizations_granted, tenants_exported, streams: {...}}
  pii:     {status, detector, recall_measured, residual_limit, streams: {..rows_scanned..}}

This module is the consumer side of that contract:

  - a manifest without `consent.policy == "opt-in"` comes from an export that predates the opt-in
    policy: its rows carry no tenant key and no proof that anyone agreed, so it cannot enter a
    training path (`require_consent_provenance`);
  - the PII status that goes into a dataset manifest is RECOMPUTED here from the measured numbers
    (rows scanned, residual rate against the limit) instead of copied from the declared status, and
    is `not_scanned` whenever nothing was measured (`derive_pii_status`).

Standard library only.
"""

from __future__ import annotations

from typing import Any

# What the dataset manifest enum (data/schemas/dataset_manifest.py PIIStatus) calls each outcome.
_EXPORT_TO_DATASET_STATUS = {
    "not_scanned": "not_scanned",
    "clean": "clean",
    "redacted": "redacted",
    "residual_above_limit": "contains_pii",
}


class ProvenanceError(ValueError):
    """The export manifest does not prove that its rows may be used for training."""


def require_consent_provenance(manifest: dict[str, Any]) -> dict[str, Any]:
    """Return the manifest's consent block, or raise if the export was not opt-in."""
    consent = manifest.get("consent")
    if not isinstance(consent, dict) or consent.get("policy") != "opt-in":
        raise ProvenanceError(
            "the extraction manifest has no opt-in consent block: it comes from an export "
            "made before the opt-in policy (R0-33), whose rows carry no tenant key and no proof "
            "of consent. It cannot be used for training."
        )
    return consent


def derive_pii_status(pii: dict[str, Any] | None) -> str:
    """The dataset-manifest PII status for an export, recomputed from the measured numbers."""
    if not isinstance(pii, dict):
        return "not_scanned"
    declared = _EXPORT_TO_DATASET_STATUS.get(str(pii.get("status")))
    if declared is None:
        return "not_scanned"

    streams = pii.get("streams")
    scanned = 0
    worst_rate = 0.0
    if isinstance(streams, dict):
        for stream in streams.values():
            if not isinstance(stream, dict):
                continue
            rows = stream.get("rows_scanned", 0)
            if isinstance(rows, int) and rows > 0:
                scanned += rows
                rate = stream.get("residual_rate", 1.0)
                worst_rate = max(worst_rate, float(rate) if isinstance(rate, (int, float)) else 1.0)

    if scanned == 0:
        return "not_scanned"
    limit = pii.get("residual_limit")
    if not isinstance(limit, (int, float)) or worst_rate > float(limit):
        return "contains_pii"
    # Measured and within the limit: trust the declaration only for the two clean outcomes.
    return declared if declared in {"clean", "redacted"} else "contains_pii"


def build_provenance(manifest: dict[str, Any]) -> dict[str, Any]:
    """The provenance record that travels with the validated records into staging and load."""
    consent = require_consent_provenance(manifest)
    pii = manifest.get("pii") if isinstance(manifest.get("pii"), dict) else None
    erasures = manifest.get("erasures")
    return {
        "extraction_id": manifest.get("extraction_id"),
        "extracted_at": manifest.get("extracted_at"),
        "consent": {
            "policy": consent.get("policy"),
            "organizations_granted": consent.get("organizations_granted"),
            "tenants_exported": consent.get("tenants_exported"),
        },
        "pii": {
            "status": derive_pii_status(pii),
            "detector": (pii or {}).get("detector"),
            "recall_measured": bool((pii or {}).get("recall_measured", False)),
            "residual_limit": (pii or {}).get("residual_limit"),
        },
        "erasures_applied": len(erasures) if isinstance(erasures, list) else 0,
    }
