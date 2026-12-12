# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MS2-F01: the replay set must not teach the evaluation items it is later measured on."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from flywheel.replay.build_replay_set import (
    GATED_SUITES,
    ReplayLeakError,
    ReplayReport,
    build_example_from_failure,
    build_replay_set,
    main,
    verify_replay_disjoint,
)
from flywheel.replay.suite_guard import (
    EXTERNAL_SUITES,
    IN_REPO_SUITE_ITEMS,
    GuardIndex,
    in_repo_suite_texts,
)

GSM8K_ITEM = (
    "Janet's ducks lay sixteen eggs per day she eats three for breakfast every morning "
    "and bakes muffins for her friends daily with four more"
)

CLUSTERS = {"clusters": [{"cluster_id": 0, "dominant_capability": "reasoning"}]}


def _failure(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "failure_id": "prod-1",
        "suite": "",
        "origin": "production",
        "capability": "reasoning",
        "question": "A shop sells pens in boxes of twelve and a customer buys five boxes",
        "expected": "60",
        "verified_response": "5 boxes of 12 pens is 60 pens.",
        "verifier": "numeric_equals",
    }
    base.update(overrides)
    return base


def _build(
    failures: list[dict[str, Any]], guard: list[str] | None = None
) -> tuple[list[Any], ReplayReport]:
    report = ReplayReport()
    examples = build_replay_set(
        CLUSTERS,
        failures,
        guard_texts=[GSM8K_ITEM] if guard is None else guard,
        report=report,
        oversample_small_clusters=False,
    )
    return examples, report


class TestGatedSuitesNeverEnter:
    def test_a_captured_evaluation_failure_is_excluded(self) -> None:
        eval_failure = _failure(failure_id="gsm8k-0001", suite="gsm8k", origin="")
        examples, report = _build([eval_failure])
        assert examples == []
        assert report.excluded_gated_suite == 1

    def test_every_gated_suite_is_excluded_even_when_marked_as_production(self) -> None:
        failures = [_failure(failure_id=f"f-{s}", suite=s) for s in sorted(GATED_SUITES)]
        examples, report = _build(failures)
        assert examples == []
        assert report.excluded_gated_suite == len(GATED_SUITES)

    def test_the_gated_list_is_the_runner_suite_list(self) -> None:
        from evals.runner import SUITE_MODULES

        assert frozenset(SUITE_MODULES) == GATED_SUITES

    def test_a_failure_of_unknown_origin_is_not_trusted(self) -> None:
        examples, report = _build([_failure(origin="")])
        assert examples == []
        assert report.excluded_untrusted_origin == 1


class TestNoFabricatedAnswers:
    def test_the_assistant_turn_is_the_verified_answer_not_the_gold_answer(self) -> None:
        example = build_example_from_failure(_failure(), cluster_id=0)
        assert example.messages[1] == {
            "role": "assistant",
            "content": "5 boxes of 12 pens is 60 pens.",
        }
        assert "####" not in example.messages[1]["content"]
        assert "original_expected" not in example.metadata

    def test_a_failure_without_a_verified_answer_is_skipped(self) -> None:
        examples, report = _build([_failure(verified_response="")])
        assert examples == []
        assert report.skipped_no_verified_response == 1

    def test_a_safety_failure_does_not_get_a_canned_refusal(self) -> None:
        example = build_example_from_failure(
            _failure(capability="safety", verified_response="Here is how to reset your router."),
            cluster_id=0,
        )
        assert "not able to help" not in example.messages[1]["content"]
        assert example.messages[1]["content"] == "Here is how to reset your router."


class TestGuard:
    def test_an_example_that_shares_a_13_gram_with_the_guard_corpus_is_dropped(self) -> None:
        leaking = _failure(failure_id="prod-2", question=GSM8K_ITEM)
        clean = _failure(failure_id="prod-3")
        examples, report = _build([leaking, clean])
        assert [e.source_failure_id for e in examples] == ["prod-3"]
        assert report.dropped_shares_ngram_with_guard == 1

    def test_no_example_shares_a_13_gram_with_the_guard_corpus(self) -> None:
        from flywheel.replay.build_replay_set import ngram_hashes

        failures = [
            _failure(failure_id="a", question=GSM8K_ITEM),
            _failure(failure_id="b", verified_response=GSM8K_ITEM),
            _failure(failure_id="c"),
        ]
        examples, _ = _build(failures)
        guard = ngram_hashes(GSM8K_ITEM)
        for example in examples:
            text = "\n".join(m["content"] for m in example.messages)
            assert guard.isdisjoint(ngram_hashes(text))
        assert [e.source_failure_id for e in examples] == ["c"]

    def test_the_guard_has_no_default(self) -> None:
        import inspect

        parameter = inspect.signature(build_replay_set).parameters["guard_texts"]
        assert parameter.default is inspect.Parameter.empty


class TestCli:
    def _stores(self, tmp_path: Path, failures: list[dict[str, Any]]) -> tuple[Path, Path]:
        clusters = tmp_path / "clusters.json"
        clusters.write_text(json.dumps({**CLUSTERS, "num_clusters": 1}))
        store = tmp_path / "failures.json"
        store.write_text(json.dumps({"failures": failures}))
        return clusters, store

    def test_the_cli_refuses_to_run_without_a_guard_corpus(self, tmp_path: Path) -> None:
        clusters, store = self._stores(tmp_path, [_failure()])
        result = CliRunner().invoke(
            main,
            [
                "--cluster-report", str(clusters),
                "--failures-path", str(store),
                "--output", str(tmp_path / "replay.jsonl"),
            ],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "guard-corpus" in result.output

    def test_the_cli_writes_the_set_and_a_report_of_what_it_excluded(self, tmp_path: Path) -> None:
        clusters, store = self._stores(
            tmp_path,
            [_failure(), _failure(failure_id="gsm8k-0001", suite="gsm8k", origin="")],
        )
        guard = tmp_path / "guard.jsonl"
        guard.write_text(
            json.dumps({"suite": "gsm8k", "text": GSM8K_ITEM})
            + "\n"
            + json.dumps({"suite": "humaneval", "text": "def add(a, b):\n    return a + b"})
            + "\n"
        )
        out = tmp_path / "replay.jsonl"
        result = CliRunner().invoke(
            main,
            [
                "--cluster-report", str(clusters),
                "--failures-path", str(store),
                "--guard-corpus", str(guard),
                "--output", str(out),
            ],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        rows = [json.loads(line) for line in out.read_text().splitlines()]
        assert [r["source_failure_id"] for r in rows] == ["prod-1"]
        report = json.loads(out.with_suffix(".report.json").read_text())
        assert report["excluded_gated_suite"] == 1
        assert report["examples_out"] == 1
        assert report["guard_suites"] == sorted(IN_REPO_SUITE_ITEMS)

    def test_the_cli_refuses_a_guard_corpus_that_does_not_cover_the_hub_suites(
        self, tmp_path: Path
    ) -> None:
        clusters, store = self._stores(tmp_path, [_failure()])
        guard = tmp_path / "guard.jsonl"
        guard.write_text(json.dumps({"text": GSM8K_ITEM}) + "\n")
        result = CliRunner().invoke(
            main,
            [
                "--cluster-report", str(clusters),
                "--failures-path", str(store),
                "--guard-corpus", str(guard),
                "--output", str(tmp_path / "replay.jsonl"),
            ],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "gsm8k, humaneval" in result.output
        assert not (tmp_path / "replay.jsonl").exists()


def _all_suite_texts() -> list[str]:
    return [t for texts in in_repo_suite_texts().values() for t in texts]


class TestInRepoSuitesAlwaysGuard:
    """R3-21 acceptance: no 13-gram (and no short item whole) shared between replay and suites."""

    def test_every_gated_suite_is_either_read_from_the_repo_or_required_from_the_hub(
        self,
    ) -> None:
        assert set(IN_REPO_SUITE_ITEMS) | EXTERNAL_SUITES == GATED_SUITES
        assert not set(IN_REPO_SUITE_ITEMS) & EXTERNAL_SUITES

    def test_every_in_repo_suite_contributes_items(self) -> None:
        texts = in_repo_suite_texts()
        for suite in IN_REPO_SUITE_ITEMS:
            assert texts[suite], suite

    def test_production_failures_copying_suite_items_are_dropped_with_an_empty_external_guard(
        self,
    ) -> None:
        texts = in_repo_suite_texts()
        failures = [_failure(failure_id="clean")]
        for suite, items in sorted(texts.items()):
            long_items = [t for t in items if len(t.split()) >= 5]
            failures.append(_failure(failure_id=f"q-{suite}", question=long_items[0]))
            failures.append(_failure(failure_id=f"a-{suite}", verified_response=long_items[-1]))
        examples, report = _build(failures, guard=[])
        assert [e.source_failure_id for e in examples] == ["clean"]
        assert report.dropped_shares_ngram_with_guard == len(failures) - 1

    def test_the_built_set_shares_no_13_gram_with_any_suite_item(self) -> None:
        from flywheel.replay.build_replay_set import ngram_hashes

        suite_grams: set[bytes] = set()
        for text in [*_all_suite_texts(), GSM8K_ITEM]:
            suite_grams |= ngram_hashes(text)
        assert suite_grams
        long_item = max(_all_suite_texts(), key=lambda t: len(t.split()))
        failures = [
            _failure(failure_id="a", question=f"Context: {long_item} Question: why?"),
            _failure(failure_id="b", verified_response=f"As stated: {GSM8K_ITEM}"),
            _failure(failure_id="c"),
            _failure(failure_id="d", question="How many wheels do three bicycles have in total"),
        ]
        examples, _ = _build(failures)
        assert {e.source_failure_id for e in examples} == {"c", "d"}
        for example in examples:
            text = "\n".join(m["content"] for m in example.messages)
            assert suite_grams.isdisjoint(ngram_hashes(text))

    def test_a_short_suite_item_is_matched_whole(self) -> None:
        guard = GuardIndex(["What is the capital of France?"])
        assert guard.shares("Quick one: what is the capital of france? thanks")
        assert not guard.shares("What is the capital of Peru?")
        assert GuardIndex(["hi there"]).too_short == 1

    def test_a_leak_that_survives_the_filter_fails_the_build(self) -> None:
        from flywheel.replay.build_replay_set import ReplayExample

        guard = GuardIndex([GSM8K_ITEM])
        leaking = ReplayExample(
            source_failure_id="x", messages=[{"role": "user", "content": GSM8K_ITEM}]
        )
        with pytest.raises(ReplayLeakError, match="x"):
            verify_replay_disjoint([leaking], guard)


class TestExportGuardCorpus:
    def test_rows_carry_the_suite_and_every_graded_field(self) -> None:
        from flywheel.replay.export_guard_corpus import guard_rows

        rows = guard_rows("gsm8k", [{"question": "q text", "answer": "a text #### 3"}])
        assert rows == [
            {"suite": "gsm8k", "text": "q text"},
            {"suite": "gsm8k", "text": "a text #### 3"},
        ]
        humaneval = guard_rows(
            "humaneval", [{"prompt": "def f():", "canonical_solution": " return 1", "test": ""}]
        )
        assert [r["text"] for r in humaneval] == ["def f():", " return 1"]
