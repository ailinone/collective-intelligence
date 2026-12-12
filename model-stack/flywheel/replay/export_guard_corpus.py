#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Write the guard corpus of the gated suites whose items are not in the repository.

gsm8k and humaneval load their test split from the Hugging Face Hub (evals/reasoning/gsm8k.py,
evals/coding/humaneval.py). The replay builder needs those items as a guard and does not reach the
Hub, so this script writes them once, as JSONL rows `{"suite": ..., "text": ...}`:

    python flywheel/replay/export_guard_corpus.py --output ./guard/gated-suites.jsonl

It needs `datasets` and network access to the Hub (or a populated HF cache). The texts are the
fields the suites prompt with and grade against, so a replay example that copies a question, a
solution or a test is caught.
"""

from __future__ import annotations

import json
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import click

# suite -> (dataset id, config, split, fields that become guard text)
SOURCES: dict[str, tuple[str, str | None, str, tuple[str, ...]]] = {
    "gsm8k": ("gsm8k", "main", "test", ("question", "answer")),
    "humaneval": ("openai_humaneval", None, "test", ("prompt", "canonical_solution", "test")),
}


def guard_rows(suite: str, records: Iterable[dict[str, Any]]) -> list[dict[str, str]]:
    """One row per non-empty field of each record of `suite`."""
    fields = SOURCES[suite][3]
    rows: list[dict[str, str]] = []
    for record in records:
        for name in fields:
            value = record.get(name)
            if isinstance(value, str) and value.strip():
                rows.append({"suite": suite, "text": value})
    return rows


def _load(suite: str) -> list[dict[str, Any]]:
    from datasets import load_dataset  # type: ignore[attr-defined]

    name, config, split, _ = SOURCES[suite]
    dataset = load_dataset(name, config, split=split) if config else load_dataset(name, split=split)
    return [dict(row) for row in dataset]


@click.command()
@click.option("--output", type=click.Path(), required=True)
def main(output: str) -> None:
    """Write the gsm8k and humaneval test items as a replay guard corpus."""
    rows: list[dict[str, str]] = []
    for suite in sorted(SOURCES):
        suite_rows = guard_rows(suite, _load(suite))
        if not suite_rows:
            raise click.ClickException(f"{suite}: no items loaded")
        rows.extend(suite_rows)
        click.echo(f"{suite}: {len(suite_rows)} guard texts")
    path = Path(output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    click.echo(f"wrote {len(rows)} rows to {path}")


if __name__ == "__main__":
    main()
