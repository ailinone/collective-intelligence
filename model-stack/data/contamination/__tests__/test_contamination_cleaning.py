# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MS2-F08: contamination detection must remove, and must not pass what it did not check."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from click.testing import CliRunner

from data.contamination.detect_contamination import (
    BenchmarkIndex,
    check_contamination,
    contamination_status_of,
    remove_contaminated_samples,
    run_contamination_detection,
)
from data.contamination.detect_contamination import cli as detect_cli

PROBLEM = (
    "Janet's ducks lay sixteen eggs per day she eats three for breakfast every morning "
    "and bakes muffins for her friends daily with four more"
)
SHORT_ITEM = "the quick brown fox jumps over the lazy dog today"  # 10 words
TOO_SHORT = "the cat sat"  # 3 words
FILLER = " ".join(f"unrelated{i}" for i in range(400))


def _write(path: Path, rows: list[dict[str, Any]]) -> Path:
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return path


def _read(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


class TestShortItems:
    def test_an_item_of_ten_words_is_matched_as_one_ten_gram(self) -> None:
        from data.contamination.detect_contamination import extract_ngrams_hashed

        training = {10: extract_ngrams_hashed(f"intro {SHORT_ITEM} outro", n=10), 13: set()}
        results = check_contamination([SHORT_ITEM], training, ngram_size=13)
        assert results[0]["checked"] is True
        assert results[0]["contaminated"] is True
        assert results[0]["overlap_ratio"] == 1.0

    def test_an_item_too_short_to_match_is_unchecked_not_clean(self) -> None:
        results = check_contamination([TOO_SHORT], {13: set()}, ngram_size=13)
        assert results[0]["checked"] is False
        assert results[0]["contaminated"] is False


class TestCleaning:
    def test_a_long_page_containing_a_whole_benchmark_problem_is_removed(
        self, tmp_path: Path
    ) -> None:
        training = _write(
            tmp_path / "train.jsonl",
            [
                {
                    "text": f"{FILLER} {PROBLEM} {FILLER}"
                },  # the problem is a small share of the page
                {"text": FILLER},
            ],
        )
        out = tmp_path / "clean.jsonl"
        index = BenchmarkIndex([PROBLEM], ngram_size=13)
        summary = remove_contaminated_samples(training, out, index, threshold=0.5)
        assert summary == {"kept": 1, "removed": 1}
        assert _read(out) == [{"text": FILLER}]

    def test_a_chat_record_quoting_the_item_is_removed(self, tmp_path: Path) -> None:
        chat = {
            "messages": [
                {"role": "user", "content": f"please solve {PROBLEM}"},
                {"role": "assistant", "content": "ok"},
            ]
        }
        training = _write(tmp_path / "train.jsonl", [chat, {"text": FILLER}])
        out = tmp_path / "clean.jsonl"
        summary = remove_contaminated_samples(
            training, out, BenchmarkIndex([PROBLEM], ngram_size=13), threshold=0.5
        )
        assert summary == {"kept": 1, "removed": 1}
        assert _read(out) == [{"text": FILLER}]

    def test_a_preference_pair_quoting_the_item_is_removed(self, tmp_path: Path) -> None:
        pair = {"prompt": PROBLEM, "chosen": "a", "rejected": "b"}
        training = _write(tmp_path / "train.jsonl", [pair])
        out = tmp_path / "clean.jsonl"
        summary = remove_contaminated_samples(
            training, out, BenchmarkIndex([PROBLEM], ngram_size=13), threshold=0.5
        )
        assert summary["removed"] == 1

    def test_a_document_with_only_a_fragment_of_the_item_is_kept(self) -> None:
        fragment = " ".join(PROBLEM.split()[:14])  # one 13-gram window of a 25-word item
        index = BenchmarkIndex([PROBLEM], ngram_size=13)
        assert index.contaminated_items(f"{FILLER} {fragment}", 0.5) == []

    def test_unchecked_items_are_counted(self) -> None:
        index = BenchmarkIndex([PROBLEM, TOO_SHORT], ngram_size=13)
        assert index.unchecked_items == 1
        assert len(index) == 1


class TestPipeline:
    def _run(self, tmp_path: Path, benchmarks: dict[str, Path], **kwargs: Any) -> dict[str, Any]:
        training = _write(
            tmp_path / "train.jsonl",
            [{"text": f"{FILLER} {PROBLEM} {FILLER}"}, {"text": FILLER}],
        )
        return run_contamination_detection(
            training_path=training,
            benchmarks=list(benchmarks),
            output_dir=tmp_path / "report",
            benchmark_paths=benchmarks,
            **kwargs,
        )

    def test_clean_output_is_written_and_reported(self, tmp_path: Path) -> None:
        bench = _write(tmp_path / "bench.jsonl", [{"text": PROBLEM}])
        out = tmp_path / "clean.jsonl"
        report = self._run(tmp_path, {"local": bench}, clean_output=out)

        assert report["status"] == "ok"
        assert report["contamination_status"] == "contaminated"
        assert report["cleaning"]["removed"] == 1
        assert _read(out) == [{"text": FILLER}]
        # the report ties both statuses to the bytes they describe, which the mix verifies
        assert (
            report["training_sha256"]
            == hashlib.sha256((tmp_path / "train.jsonl").read_bytes()).hexdigest()
        )
        assert report["cleaning"]["output_sha256"] == hashlib.sha256(out.read_bytes()).hexdigest()
        assert report["cleaning"]["contamination_status"] == "clean"

    def test_a_clean_corpus_is_the_only_one_reported_clean(self, tmp_path: Path) -> None:
        bench = _write(
            tmp_path / "bench.jsonl", [{"text": "an entirely different benchmark item " * 3}]
        )
        report = self._run(tmp_path, {"local": bench})
        assert report["status"] == "ok"
        assert report["contamination_status"] == "clean"

    def test_a_benchmark_that_cannot_be_loaded_fails_the_run_and_blocks_cleaning(
        self, tmp_path: Path
    ) -> None:
        out = tmp_path / "clean.jsonl"
        report = self._run(
            tmp_path, {"missing": tmp_path / "does-not-exist.jsonl"}, clean_output=out
        )
        assert report["status"] == "failed"
        assert report["benchmarks"]["missing"] == {"error": "failed_to_load"}
        assert report["contamination_status"] == "unchecked"
        assert "refused" in report["cleaning"]
        assert not out.exists()

    def test_one_good_and_one_missing_benchmark_is_still_failed(self, tmp_path: Path) -> None:
        good = _write(
            tmp_path / "bench.jsonl", [{"text": "an entirely different benchmark item " * 3}]
        )
        report = self._run(tmp_path, {"good": good, "missing": tmp_path / "nope.jsonl"})
        assert report["status"] == "failed"
        assert report["contamination_status"] == "unchecked"

    def test_an_empty_training_index_fails_the_run(self, tmp_path: Path) -> None:
        bench = _write(tmp_path / "bench.jsonl", [{"text": PROBLEM}])
        empty = _write(tmp_path / "empty.jsonl", [{"text": "too short"}])
        report = run_contamination_detection(
            training_path=empty,
            benchmarks=["local"],
            output_dir=tmp_path / "report",
            benchmark_paths={"local": bench},
        )
        assert report["status"] == "failed"
        assert report["contamination_status"] == "unchecked"

    def test_items_too_short_to_check_keep_the_status_unchecked(self, tmp_path: Path) -> None:
        bench = _write(
            tmp_path / "bench.jsonl",
            [{"text": "an entirely different benchmark item " * 3}, {"text": TOO_SHORT}],
        )
        report = self._run(tmp_path, {"local": bench})
        assert report["benchmarks"]["local"]["unchecked_items"] == 1
        assert report["contamination_status"] == "unchecked"


class TestCli:
    def test_exit_status_is_non_zero_when_a_benchmark_was_not_checked(self, tmp_path: Path) -> None:
        training = _write(tmp_path / "train.jsonl", [{"text": FILLER}])
        result = CliRunner().invoke(
            detect_cli,
            [
                "--training-data", str(training),
                "--benchmarks", "definitely_unknown_benchmark",
                "--output-dir", str(tmp_path / "report"),
            ],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "failed_to_load" in result.output

    def test_status_helper_never_calls_an_empty_report_clean(self) -> None:
        assert contamination_status_of({}) == "unchecked"
        assert (
            contamination_status_of({"benchmarks": {}, "training_unique_ngrams": 5}) == "unchecked"
        )
