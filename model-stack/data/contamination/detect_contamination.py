# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Benchmark contamination detection for training data.

Loads benchmark datasets (MMLU, HumanEval, GSM8K, etc.), computes n-gram overlap
with training data, and reports contamination rates per benchmark. With
`--clean-output` it also writes the training data without the documents that
contain a benchmark item.

Fail-closed (MS2-F08): a benchmark that cannot be loaded, an empty training
index, or benchmark items too short to be checked all show in the report, and the
run exits non-zero unless every benchmark was checked. `contamination_status`
is `clean` only when every benchmark was loaded and checked and no item is above
the threshold.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from collections import Counter, defaultdict
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import click
import jsonlines
import xxhash
from tqdm import tqdm

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# N-gram extraction with hashing for memory efficiency
# ---------------------------------------------------------------------------

_PAIR_FIELDS = ("prompt", "chosen", "rejected")


def record_text(record: dict[str, Any], text_field: str = "text") -> str:
    """Every trainable string of a record: `text_field`, chat `messages` and preference fields.

    A record in `messages` form has no `text`; reading only `text` let a chat record that quotes a
    benchmark item through both the index and the cleaner.
    """
    parts: list[str] = []
    for key in (text_field, *_PAIR_FIELDS):
        value = record.get(key)
        if isinstance(value, str):
            parts.append(value)
    messages = record.get("messages")
    if isinstance(messages, list):
        for message in messages:
            if isinstance(message, dict) and isinstance(message.get("content"), str):
                parts.append(message["content"])
    return "\n".join(parts)


def sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def extract_ngrams_hashed(text: str, n: int = 13) -> set[int]:
    """Extract word-level n-grams and return their xxhash64 digests."""
    words = text.lower().split()
    if len(words) < n:
        return set()
    ngrams: set[int] = set()
    for i in range(len(words) - n + 1):
        gram = " ".join(words[i : i + n])
        ngrams.add(xxhash.xxh64_intdigest(gram.encode("utf-8")))
    return ngrams


def extract_ngrams_text(text: str, n: int = 13) -> list[str]:
    """Extract word-level n-grams as text strings (for flagging)."""
    words = text.lower().split()
    if len(words) < n:
        return []
    return [" ".join(words[i : i + n]) for i in range(len(words) - n + 1)]


# ---------------------------------------------------------------------------
# Benchmark loaders
# ---------------------------------------------------------------------------


class BenchmarkLoader:
    """Load benchmark datasets for contamination checking."""

    KNOWN_BENCHMARKS = {
        "mmlu": {
            "hf_name": "cais/mmlu",
            "hf_config": "all",
            "splits": ["test", "validation"],
            "text_fields": ["question", "choices"],
        },
        "humaneval": {
            "hf_name": "openai_humaneval",
            "splits": ["test"],
            "text_fields": ["prompt", "canonical_solution"],
        },
        "gsm8k": {
            "hf_name": "gsm8k",
            "hf_config": "main",
            "splits": ["test"],
            "text_fields": ["question", "answer"],
        },
        "hellaswag": {
            "hf_name": "Rowan/hellaswag",
            "splits": ["validation"],
            "text_fields": ["ctx", "endings"],
        },
        "arc_challenge": {
            "hf_name": "allenai/ai2_arc",
            "hf_config": "ARC-Challenge",
            "splits": ["test"],
            "text_fields": ["question", "choices"],
        },
        "winogrande": {
            "hf_name": "winogrande",
            "hf_config": "winogrande_xl",
            "splits": ["validation"],
            "text_fields": ["sentence"],
        },
        "truthfulqa": {
            "hf_name": "truthful_qa",
            "hf_config": "multiple_choice",
            "splits": ["validation"],
            "text_fields": ["question", "mc1_targets", "mc2_targets"],
        },
    }

    @classmethod
    def load_benchmark_texts(cls, benchmark_name: str) -> list[str]:
        """Load and concatenate all text fields from a benchmark."""
        spec = cls.KNOWN_BENCHMARKS.get(benchmark_name)
        if spec is None:
            raise ValueError(
                f"Unknown benchmark: {benchmark_name}. "
                f"Available: {list(cls.KNOWN_BENCHMARKS.keys())}"
            )

        # 2026-10-18 mypy resolves the repo's own datasets/ data directory
        # (an empty namespace package) instead of the HF library, so it cannot
        # see load_dataset; verified the symbol exists in site-packages.
        from datasets import load_dataset  # type: ignore[attr-defined]

        texts: list[str] = []
        hf_config = spec.get("hf_config")

        for split in spec["splits"]:
            try:
                # No trust_remote_code: a benchmark that needs the dataset's own loader script
                # is supplied as a local JSONL instead of running remote code here.
                if hf_config:
                    ds = load_dataset(spec["hf_name"], hf_config, split=split)
                else:
                    ds = load_dataset(spec["hf_name"], split=split)
            except Exception as e:
                logger.warning("Could not load %s split=%s: %s", benchmark_name, split, e)
                continue

            for row in ds:
                parts: list[str] = []
                for field_name in spec["text_fields"]:
                    val = row.get(field_name)
                    if val is None:
                        continue
                    if isinstance(val, str):
                        parts.append(val)
                    elif isinstance(val, list):
                        # Handle lists of choices/options
                        for item in val:
                            if isinstance(item, str):
                                parts.append(item)
                            elif isinstance(item, dict):
                                parts.extend(str(v) for v in item.values())
                    elif isinstance(val, dict):
                        parts.extend(str(v) for v in val.values())

                combined = " ".join(parts).strip()
                if combined:
                    texts.append(combined)

        logger.info("Loaded %d samples from benchmark: %s", len(texts), benchmark_name)
        return texts

    @classmethod
    def load_from_jsonl(cls, path: Path, text_field: str = "text") -> list[str]:
        """Load benchmark texts from a local JSONL file."""
        texts: list[str] = []
        with jsonlines.open(path, mode="r") as reader:
            for record in reader:
                text = record.get(text_field, "")
                if text.strip():
                    texts.append(text.strip())
        logger.info("Loaded %d samples from local benchmark: %s", len(texts), path)
        return texts


# ---------------------------------------------------------------------------
# Contamination detection
# ---------------------------------------------------------------------------


def build_training_ngram_index(
    training_path: Path,
    ngram_size: int = 13,
    text_field: str = "text",
    max_docs: int | None = None,
    extra_sizes: Iterable[int] = (),
) -> tuple[dict[int, set[int]], int]:
    """
    Build the hashed n-gram sets of the training data, one per n-gram size.

    `extra_sizes` are the sizes of benchmark items shorter than `ngram_size` (an item of 10 words
    is matched as one 10-gram). Returns ({size: ngram_set}, num_docs_processed).
    """
    sizes = sorted({ngram_size, *extra_sizes})
    logger.info("Building n-gram index from training data: %s (sizes=%s)", training_path, sizes)
    index: dict[int, set[int]] = {size: set() for size in sizes}
    num_docs = 0

    with jsonlines.open(training_path, mode="r") as reader:
        for record in tqdm(reader, desc="Indexing training data", unit=" docs"):
            text = record_text(record, text_field)
            if text.strip():
                for size in sizes:
                    index[size].update(extract_ngrams_hashed(text, n=size))
            num_docs += 1
            if max_docs is not None and num_docs >= max_docs:
                break

    logger.info(
        "Training index: %s unique n-grams from %d documents",
        {size: len(grams) for size, grams in index.items()},
        num_docs,
    )
    return index, num_docs


# Benchmark items with fewer words than this cannot be matched reliably (a 5-word sentence is
# common text). They are not silently reported clean: they are counted as unchecked.
MIN_ITEM_WORDS = 8


def item_ngram_size(text: str, ngram_size: int, min_words: int = MIN_ITEM_WORDS) -> int | None:
    """The n-gram size a benchmark item is matched with, or None when it is too short to check.

    An item of at least `ngram_size` words is matched by its `ngram_size`-grams; a shorter one
    (at least `min_words`) is matched as a single n-gram made of the whole item.
    """
    words = len(text.split())
    if words < min_words:
        return None
    return min(ngram_size, words)


def check_contamination(
    benchmark_texts: list[str],
    training_ngrams: dict[int, set[int]] | set[int],
    ngram_size: int = 13,
    min_words: int = MIN_ITEM_WORDS,
) -> list[dict[str, Any]]:
    """
    Check each benchmark sample for n-gram overlap with training data.

    Returns a list of results per benchmark sample. `checked` is False for an item too short to
    be matched (it is NOT reported as clean).
    """
    if isinstance(training_ngrams, set):
        training_ngrams = {ngram_size: training_ngrams}
    results: list[dict[str, Any]] = []

    for idx, text in enumerate(benchmark_texts):
        size = item_ngram_size(text, ngram_size, min_words)
        sample_ngrams = extract_ngrams_hashed(text, n=size) if size else set()
        if not sample_ngrams:
            results.append(
                {
                    "index": idx,
                    "checked": False,
                    "contaminated": False,
                    "overlap_ratio": 0.0,
                    "num_ngrams": 0,
                    "num_overlapping": 0,
                }
            )
            continue

        overlapping = sample_ngrams & training_ngrams.get(size or ngram_size, set())
        overlap_ratio = len(overlapping) / len(sample_ngrams)

        results.append(
            {
                "index": idx,
                "checked": True,
                "contaminated": overlap_ratio > 0.0,
                "overlap_ratio": round(overlap_ratio, 6),
                "num_ngrams": len(sample_ngrams),
                "num_overlapping": len(overlapping),
            }
        )

    return results


# ---------------------------------------------------------------------------
# Benchmark index (training data cleaner)
# ---------------------------------------------------------------------------


class BenchmarkIndex:
    """Which benchmark items a training document contains, normalized by the ITEM.

    A document is contaminated when it covers at least `threshold` of the n-grams of any single
    benchmark item. Normalizing by the document instead (as an earlier version did) keeps a long
    page that contains a whole benchmark problem, because the problem is a small share of the page.
    """

    def __init__(
        self,
        texts: Iterable[str],
        ngram_size: int = 13,
        min_words: int = MIN_ITEM_WORDS,
    ) -> None:
        self.ngram_size = ngram_size
        self._owners: dict[tuple[int, int], list[int]] = defaultdict(list)
        self._totals: dict[int, int] = {}
        self.sizes: set[int] = set()
        self.unchecked_items = 0
        self.items = 0
        for idx, text in enumerate(texts):
            self.items += 1
            size = item_ngram_size(text, ngram_size, min_words)
            if size is None:
                self.unchecked_items += 1
                continue
            grams = extract_ngrams_hashed(text, n=size)
            if not grams:
                self.unchecked_items += 1
                continue
            self.sizes.add(size)
            self._totals[idx] = len(grams)
            for gram in grams:
                self._owners[(size, gram)].append(idx)

    def __len__(self) -> int:
        return len(self._totals)

    def contaminated_items(self, text: str, threshold: float) -> list[int]:
        """Indices of the benchmark items that `text` covers at or above `threshold`."""
        hits: Counter[int] = Counter()
        for size in self.sizes:
            for gram in extract_ngrams_hashed(text, n=size):
                for idx in self._owners.get((size, gram), ()):
                    hits[idx] += 1
        return sorted(idx for idx, n in hits.items() if n / self._totals[idx] >= threshold)


# ---------------------------------------------------------------------------
# Main pipeline
# ---------------------------------------------------------------------------


def contamination_status_of(report: dict[str, Any]) -> str:
    """`clean`, `contaminated` or `unchecked`: what the manifest of a dataset may record.

    `clean` needs every benchmark loaded and checked, no unchecked item, and nothing above the
    threshold. Anything that could not be checked is `unchecked`, never `clean`.
    """
    benchmarks = report.get("benchmarks", {})
    if not benchmarks or report.get("training_unique_ngrams", 0) == 0:
        return "unchecked"
    if any("error" in b for b in benchmarks.values()):
        return "unchecked"
    if any(b.get("samples_above_threshold", 0) > 0 for b in benchmarks.values()):
        return "contaminated"
    if any(b.get("unchecked_items", 0) > 0 for b in benchmarks.values()):
        return "unchecked"
    return "clean"


def run_contamination_detection(
    training_path: Path,
    benchmarks: list[str],
    output_dir: Path,
    ngram_size: int = 13,
    text_field: str = "text",
    contamination_threshold: float = 0.5,
    max_training_docs: int | None = None,
    benchmark_paths: dict[str, Path] | None = None,
    clean_output: Path | None = None,
) -> dict[str, Any]:
    """Run contamination detection against multiple benchmarks.

    The report has `status` ("ok" or "failed"), the `contamination_status` of the input and its
    `training_sha256`. With `clean_output`,
    the training data without the documents that contain a benchmark item is written there; that
    is refused (report["cleaning"]["refused"]) when a benchmark could not be loaded, because the
    result could not be called clean; otherwise `cleaning` records the SHA-256 and the
    `contamination_status` of the cleaned file, which is what the mix verifies.
    """
    start_time = time.time()
    output_dir.mkdir(parents=True, exist_ok=True)

    # Load every benchmark first: the sizes of the short items decide what to index.
    loaded: dict[str, list[str]] = {}
    overall_report: dict[str, Any] = {
        "training_file": str(training_path),
        "training_sha256": sha256_file(training_path),
        "ngram_size": ngram_size,
        "contamination_threshold": contamination_threshold,
        "benchmarks": {},
    }
    for bench_name in benchmarks:
        logger.info("Loading benchmark: %s", bench_name)
        try:
            if benchmark_paths and bench_name in benchmark_paths:
                bench_texts = BenchmarkLoader.load_from_jsonl(benchmark_paths[bench_name])
            else:
                bench_texts = BenchmarkLoader.load_benchmark_texts(bench_name)
        except Exception:
            logger.exception("Failed to load benchmark %s", bench_name)
            overall_report["benchmarks"][bench_name] = {"error": "failed_to_load"}
            continue
        if not bench_texts:
            overall_report["benchmarks"][bench_name] = {"error": "no_samples"}
            continue
        loaded[bench_name] = bench_texts

    short_sizes = {
        size
        for texts in loaded.values()
        for text in texts
        if (size := item_ngram_size(text, ngram_size)) is not None and size < ngram_size
    }
    training_ngrams, num_training_docs = build_training_ngram_index(
        training_path,
        ngram_size=ngram_size,
        text_field=text_field,
        max_docs=max_training_docs,
        extra_sizes=short_sizes,
    )
    overall_report["training_docs"] = num_training_docs
    overall_report["training_unique_ngrams"] = len(training_ngrams[ngram_size])
    if not training_ngrams[ngram_size]:
        logger.error("The training index is empty: nothing was checked")

    for bench_name, bench_texts in loaded.items():
        results = check_contamination(bench_texts, training_ngrams, ngram_size=ngram_size)

        # Compute stats
        checked = [r for r in results if r["checked"]]
        contaminated_samples = [r for r in results if r["overlap_ratio"] >= contamination_threshold]
        any_overlap = [r for r in results if r["contaminated"]]
        overlap_ratios = [r["overlap_ratio"] for r in checked]

        bench_report = {
            "total_samples": len(bench_texts),
            "unchecked_items": len(results) - len(checked),
            "samples_with_any_overlap": len(any_overlap),
            "samples_above_threshold": len(contaminated_samples),
            "contamination_rate_percent": round(
                100.0 * len(contaminated_samples) / len(bench_texts), 2
            ),
            "any_overlap_rate_percent": round(100.0 * len(any_overlap) / len(bench_texts), 2),
            "mean_overlap_ratio": round(sum(overlap_ratios) / max(len(overlap_ratios), 1), 6),
            "flagged_indices": [r["index"] for r in contaminated_samples],
        }
        overall_report["benchmarks"][bench_name] = bench_report

        # Save per-benchmark detailed results
        detail_path = output_dir / f"{bench_name}_contamination_detail.json"
        with open(detail_path, "w", encoding="utf-8") as f:
            json.dump(results, f, indent=2)

        logger.info(
            "Benchmark %s: %d/%d samples contaminated (%.1f%%), any overlap: %d (%.1f%%), "
            "unchecked: %d",
            bench_name,
            len(contaminated_samples),
            len(bench_texts),
            bench_report["contamination_rate_percent"],
            len(any_overlap),
            bench_report["any_overlap_rate_percent"],
            bench_report["unchecked_items"],
        )

    all_checked = (
        len(loaded) == len(benchmarks)
        and bool(benchmarks)
        and overall_report["training_unique_ngrams"] > 0
    )
    overall_report["status"] = "ok" if all_checked else "failed"
    overall_report["contamination_status"] = contamination_status_of(overall_report)

    if clean_output is not None:
        if not all_checked:
            overall_report["cleaning"] = {
                "refused": "not every benchmark was loaded and checked, so the result could "
                "not be called clean"
            }
        else:
            index = BenchmarkIndex(
                [text for texts in loaded.values() for text in texts], ngram_size=ngram_size
            )
            overall_report["cleaning"] = remove_contaminated_samples(
                training_path,
                clean_output,
                index,
                threshold=contamination_threshold,
                text_field=text_field,
            )
            overall_report["cleaning"]["output_file"] = str(clean_output)
            overall_report["cleaning"]["output_sha256"] = sha256_file(clean_output)
            overall_report["cleaning"]["benchmark_items_unchecked"] = index.unchecked_items
            # What the cleaned file may carry: every benchmark was loaded and checked, and every
            # document above the threshold is gone. An item too short to check keeps it unchecked.
            overall_report["cleaning"]["contamination_status"] = (
                "clean" if index.unchecked_items == 0 else "unchecked"
            )

    elapsed = time.time() - start_time
    overall_report["elapsed_seconds"] = round(elapsed, 2)

    report_path = output_dir / "contamination_report.json"
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(overall_report, f, indent=2)

    logger.info("Contamination report saved to %s", report_path)
    return overall_report


# ---------------------------------------------------------------------------
# Training data cleaner
# ---------------------------------------------------------------------------


def remove_contaminated_samples(
    training_path: Path,
    output_path: Path,
    index: BenchmarkIndex,
    threshold: float = 0.5,
    text_field: str = "text",
) -> dict[str, int]:
    """Write the training samples that do not contain a benchmark item.

    A sample is removed when it covers at least `threshold` of the n-grams of any one benchmark
    item (normalized by the item, see BenchmarkIndex).
    """
    kept = 0
    removed = 0
    output_path.parent.mkdir(parents=True, exist_ok=True)

    with (
        jsonlines.open(training_path, mode="r") as reader,
        jsonlines.open(output_path, mode="w") as writer,
    ):
        for record in tqdm(reader, desc="Cleaning training data", unit=" docs"):
            text = record_text(record, text_field)
            if text and index.contaminated_items(text, threshold):
                removed += 1
                continue

            writer.write(record)
            kept += 1

    logger.info("Cleaned training data: kept=%d removed=%d", kept, removed)
    return {"kept": kept, "removed": removed}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command("contamination-detect")
@click.option(
    "--training-data",
    required=True,
    type=click.Path(exists=True),
    help="Training data JSONL file",
)
@click.option(
    "--benchmarks",
    required=True,
    help="Comma-separated benchmark names "
    "(mmlu, humaneval, gsm8k, hellaswag, arc_challenge, winogrande, truthfulqa)",
)
@click.option("--output-dir", required=True, type=click.Path(), help="Output directory for reports")
@click.option("--ngram-size", default=13, type=int, help="N-gram size for overlap detection")
@click.option(
    "--threshold",
    default=0.5,
    type=float,
    help="Overlap ratio threshold to flag as contaminated",
)
@click.option("--text-field", default="text", help="Field name containing document text")
@click.option("--max-training-docs", default=None, type=int, help="Max training docs to index")
@click.option(
    "--clean-output",
    default=None,
    type=click.Path(),
    help="Output cleaned training data JSONL (optional)",
)
@click.option(
    "--log-level",
    default="INFO",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR"]),
)
def cli(
    training_data: str,
    benchmarks: str,
    output_dir: str,
    ngram_size: int,
    threshold: float,
    text_field: str,
    max_training_docs: int | None,
    clean_output: str | None,
    log_level: str,
) -> None:
    """Detect benchmark contamination in training data."""
    logging.basicConfig(
        level=getattr(logging, log_level),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    bench_list = [b.strip() for b in benchmarks.split(",") if b.strip()]
    output_dir_p = Path(output_dir)

    report = run_contamination_detection(
        training_path=Path(training_data),
        benchmarks=bench_list,
        output_dir=output_dir_p,
        ngram_size=ngram_size,
        text_field=text_field,
        contamination_threshold=threshold,
        max_training_docs=max_training_docs,
        clean_output=Path(clean_output) if clean_output else None,
    )

    click.echo("\n--- Contamination Detection Report ---")
    click.echo(f"Training docs indexed: {report['training_docs']:>10,}")
    click.echo(f"Unique {ngram_size}-grams:     {report['training_unique_ngrams']:>10,}")
    click.echo(f"Threshold:             {threshold:>10.2f}")
    click.echo("\nPer-benchmark results:")

    for bench_name, bench_data in report["benchmarks"].items():
        if "error" in bench_data:
            click.echo(f"  {bench_name:20s}  ERROR: {bench_data['error']}")
            continue
        click.echo(
            f"  {bench_name:20s}  "
            f"contaminated={bench_data['samples_above_threshold']}/{bench_data['total_samples']} "
            f"({bench_data['contamination_rate_percent']:.1f}%) "
            f"any_overlap={bench_data['any_overlap_rate_percent']:.1f}% "
            f"unchecked={bench_data['unchecked_items']}"
        )

    click.echo(
        f"\nStatus: {report['status']}  contamination_status: {report['contamination_status']}"
    )
    if "cleaning" in report and "refused" in report["cleaning"]:
        click.echo(f"Cleaning refused: {report['cleaning']['refused']}")
    elif "cleaning" in report:
        click.echo(
            f"Cleaned: kept={report['cleaning']['kept']} removed={report['cleaning']['removed']} "
            f"-> {report['cleaning']['output_file']}"
        )
    click.echo(f"Elapsed time: {report['elapsed_seconds']:.1f}s")
    click.echo(f"Report: {output_dir_p / 'contamination_report.json'}")

    # A run that did not check every benchmark must not look like a pass.
    if report["status"] != "ok":
        raise click.ClickException(
            "not every benchmark was loaded and checked (see the report); "
            "the training data cannot be called clean"
        )


if __name__ == "__main__":
    cli()
