#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Convert the Experiment Admin `price-snapshot` job-log CSV into the
`a07-price-snapshot/v1` JSON artifact (contract in api/scripts/snapshot-model-prices.ts).

Input:  the job log (or an extracted CSV) containing the CSV between the
        ===BEGIN-PRICES-CSV=== / ===END-PRICES-CSV=== markers emitted by
        .github/workflows/experiment-admin.yml (action: price-snapshot).
Output: reports/experiments/a07-price-snapshot-<UTC timestamp>.json with
        schema/captured_at_utc/ci_commit/catalog_rows/rows[] where each row
        carries `zero_price` — rows with zero/absent catalog price must be
        reported as cost UNVERIFIED (never "free") in downstream analyses.

Usage:
  python3 a07-convert-price-snapshot.py <log-or-csv-file> [--ci-commit <sha>]
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

BEGIN = "===BEGIN-PRICES-CSV==="
END = "===END-PRICES-CSV==="

# GitHub Actions raw job-log lines are prefixed with a UTC timestamp:
#   2026-10-25T01:46:53.6342124Z <payload>
# Verified against run 40151948182 / job 121045127511: the BEGIN marker
# appears TWICE — first inside the runner's script-source echo
# (`echo "===BEGIN-PRICES-CSV==="`), then as the real output. Slicing from
# the FIRST marker yields SQL source + ##[group] lines, and without this
# strip every CSV record would carry a timestamp in column 1.
GH_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ")


def extract_csv(text: str) -> str:
    if BEGIN in text:
        # rindex = the LAST marker: the script-source echo comes first in
        # the log, the real CSV block is the final occurrence.
        start = text.rindex(BEGIN) + len(BEGIN)
        tail = text[start:]
        end = tail.index(END) if END in tail else len(tail)
        chunk = tail[:end]
    else:
        chunk = text
    lines = []
    for ln in chunk.splitlines():
        s = ln.strip()
        if not s or s.startswith("##["):
            continue
        m = GH_TIMESTAMP.match(ln)
        if m:
            ln = ln[m.end():]
        lines.append(ln)
    return "\n".join(lines)


def to_float(raw: str) -> float | None:
    if raw is None or raw.strip() in ("", r"\N", "NULL"):
        return None
    try:
        return float(raw)
    except ValueError:
        return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("input", help="job log file or extracted CSV file")
    ap.add_argument("--ci-commit", default="unknown", help="ci commit SHA the snapshot ran on")
    ap.add_argument("--out-dir", default=".", help="output directory")
    args = ap.parse_args()

    text = Path(args.input).read_text(encoding="utf-8", errors="replace")
    csv_text = extract_csv(text)
    reader = csv.DictReader(io.StringIO(csv_text))
    # Fail LOUD on a mis-sliced log: a header without the expected columns
    # means the extraction picked the wrong block — silently emitting a
    # corrupt cost artifact is the worst failure mode for downstream
    # cost-unverified analyses.
    expected = {"provider_id", "id", "input_cost_per_1k", "output_cost_per_1k"}
    if not reader.fieldnames or not expected.issubset(set(reader.fieldnames)):
        print(
            f"ERROR: unexpected CSV header: {reader.fieldnames!r} — "
            "expected the price-snapshot columns (wrong log block?)",
            file=sys.stderr,
        )
        return 2
    rows = []
    for rec in reader:
        in_cost = to_float(rec.get("input_cost_per_1k", ""))
        out_cost = to_float(rec.get("output_cost_per_1k", ""))
        rows.append(
            {
                "provider_id": rec.get("provider_id", ""),
                "provider_name": rec.get("provider_name", ""),
                "model_id": rec.get("id", ""),
                "name": rec.get("name", ""),
                "status": rec.get("status", ""),
                "context_window": to_float(rec.get("context_window", "")),
                "input_cost_per_1k_usd": in_cost,
                "output_cost_per_1k_usd": out_cost,
                "last_synced_at": rec.get("last_synced_at", ""),
                "zero_price": (in_cost in (None, 0.0)) or (out_cost in (None, 0.0)),
            }
        )

    if not rows:
        print("ERROR: no CSV rows extracted — check markers/input", file=sys.stderr)
        return 2

    zero = sum(1 for r in rows if r["zero_price"])
    captured = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    artifact = {
        "schema": "a07-price-snapshot/v1",
        "captured_at_utc": captured,
        "ci_commit": args.ci_commit,
        "catalog_rows": len(rows),
        "zero_price_rows": zero,
        "rows": rows,
    }

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"a07-price-snapshot-{captured}.json"
    out.write_text(json.dumps(artifact, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {out}: {len(rows)} rows ({zero} zero_price -> cost UNVERIFIED)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
