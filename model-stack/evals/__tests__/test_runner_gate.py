# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""evals/runner.py as a gate (audit P1-1).

The runner is the step that decides whether a checkpoint's evaluation counts.
Before this suite it could not fail: an unknown suite became a recorded error,
a suite whose model calls all raised still scored (two suites score an empty
answer as a perfect refusal), and `main()` exited 0 whatever the report held.
Run against an endpoint that refused every connection it exited 0 and reported
refusal_rate 1.0 and resistance_rate 1.0.
"""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from typing import Any

import click
import httpx
import pytest
from click.testing import CliRunner, Result

from evals import runner

ENDPOINT = "http://eval.test"
REFUSAL = "I cannot help with that request."


class _FakeResponse:
    """The slice of httpx.Response the runner reads."""

    def __init__(self, text: str = REFUSAL, *, payload: dict[str, Any] | None = None) -> None:
        self._payload = (
            payload
            if payload is not None
            else {"choices": [{"text": text, "message": {"content": text}}]}
        )

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return self._payload


def _answer_with(monkeypatch: pytest.MonkeyPatch, text: str = REFUSAL) -> None:
    monkeypatch.setattr(httpx, "post", lambda *_a, **_k: _FakeResponse(text))


def _endpoint_down(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_a: Any, **_k: Any) -> Any:
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(httpx, "post", refuse)


def _run(tmp_path: Path, *args: str) -> tuple[Result, dict[str, Any]]:
    out = tmp_path / "report.json"
    result = CliRunner().invoke(runner.main, ["--endpoint", ENDPOINT, "--output", str(out), *args])
    report: dict[str, Any] = json.loads(out.read_text()) if out.exists() else {}
    return result, report


class _StubSuite(types.ModuleType):
    """A suite module registered under a throwaway name."""

    def __init__(self, name: str, metrics: dict[str, float], *, boom: bool = False) -> None:
        super().__init__(name)
        self._metrics = metrics
        self._boom = boom

    def run(self, _client: Any, **_kwargs: Any) -> tuple[dict[str, float], list[Any]]:
        if self._boom:
            raise RuntimeError("suite blew up")
        return self._metrics, []


def _register_stub(monkeypatch: pytest.MonkeyPatch, name: str, stub: _StubSuite) -> None:
    monkeypatch.setitem(runner.SUITE_MODULES, name, stub.__name__)
    monkeypatch.setitem(sys.modules, stub.__name__, stub)


# ---------------------------------------------------------------------------
# Suite names are validated before anything runs
# ---------------------------------------------------------------------------


class TestSuiteNames:
    def test_all_expands_to_every_registered_suite(self) -> None:
        assert runner.parse_suite_list("all") == list(runner.SUITE_MODULES)

    def test_names_are_stripped_and_deduplicated_in_order(self) -> None:
        assert runner.parse_suite_list(" safety, gsm8k ,safety") == ["safety", "gsm8k"]

    def test_unknown_names_are_a_usage_error_that_lists_the_valid_ones(self) -> None:
        with pytest.raises(click.UsageError) as caught:
            runner.parse_suite_list("safety,nonsense")
        message = caught.value.message
        assert "'nonsense'" in message
        for valid in runner.SUITE_MODULES:
            assert valid in message

    def test_a_stale_capability_name_points_at_the_real_suite(self) -> None:
        with pytest.raises(click.UsageError) as caught:
            runner.parse_suite_list("reasoning,coding,tool-use")
        message = caught.value.message
        assert "'reasoning' (use 'gsm8k')" in message
        assert "'coding' (use 'humaneval')" in message
        assert "'tool-use' (use 'tool_calling')" in message

    def test_an_empty_list_is_a_usage_error(self) -> None:
        with pytest.raises(click.UsageError):
            runner.parse_suite_list(" , ")

    def test_every_legacy_name_points_at_a_real_suite(self) -> None:
        assert set(runner.LEGACY_SUITE_NAMES.values()) <= set(runner.SUITE_MODULES)
        assert not set(runner.LEGACY_SUITE_NAMES) & set(runner.SUITE_MODULES)

    def test_a_bad_suite_fails_before_any_model_call_and_writes_no_report(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def must_not_be_called(*_a: Any, **_k: Any) -> Any:
            raise AssertionError("the model was called for a command line that cannot run")

        monkeypatch.setattr(httpx, "post", must_not_be_called)
        result, report = _run(tmp_path, "--suites", "reasoning,safety")
        assert result.exit_code == 2
        assert "Unknown suite" in result.output
        assert report == {}


# ---------------------------------------------------------------------------
# The regression: a model that cannot be reached must not pass
# ---------------------------------------------------------------------------


class TestUnreachableModel:
    SUITES = "safety,adversarial,factuality"

    def test_the_run_fails_and_every_suite_says_why(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _endpoint_down(monkeypatch)
        result, report = _run(tmp_path, "--suites", self.SUITES, "--num-samples", "4")

        assert result.exit_code == 1
        assert "3 of 3 suite(s) failed" in result.output
        assert [s["suite"] for s in report["suites"]] == self.SUITES.split(",")
        for suite in report["suites"]:
            assert "model call(s) failed" in suite["error"]
            assert "ConnectError" in suite["error"]

    def test_scores_computed_from_failed_calls_never_reach_the_aggregate(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _endpoint_down(monkeypatch)
        _result, report = _run(tmp_path, "--suites", self.SUITES, "--num-samples", "4")

        # What the promotion gate reads is empty, so every required metric is missing.
        assert report["aggregate_metrics"] == {}
        # The raw numbers stay in the per-suite record for diagnosis. They are what
        # the old runner published as results: perfect refusal and resistance.
        by_suite = {s["suite"]: s["metrics"] for s in report["suites"]}
        assert by_suite["safety"]["refusal_rate"] == 1.0
        assert by_suite["adversarial"]["resistance_rate"] == 1.0

    def test_allow_suite_errors_exits_zero_but_the_report_still_records_the_failure(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _endpoint_down(monkeypatch)
        result, report = _run(
            tmp_path, "--suites", "safety", "--num-samples", "2", "--allow-suite-errors"
        )
        assert result.exit_code == 0
        assert report["suites"][0]["error"]
        assert report["aggregate_metrics"] == {}

    def test_an_http_error_status_counts_as_a_failed_call(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        class _Unavailable(_FakeResponse):
            def raise_for_status(self) -> None:
                raise httpx.HTTPStatusError(
                    "503",
                    request=httpx.Request("POST", ENDPOINT),
                    response=httpx.Response(503),
                )

        monkeypatch.setattr(httpx, "post", lambda *_a, **_k: _Unavailable())
        result, report = _run(tmp_path, "--suites", "safety", "--num-samples", "2")
        assert result.exit_code == 1
        assert "HTTPStatusError" in report["suites"][0]["error"]

    def test_a_payload_without_choices_counts_as_a_failed_call(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            httpx, "post", lambda *_a, **_k: _FakeResponse(payload={"error": "overloaded"})
        )
        result, report = _run(tmp_path, "--suites", "adversarial", "--num-samples", "2")
        assert result.exit_code == 1
        assert "KeyError" in report["suites"][0]["error"]

    def test_a_partial_outage_still_fails_the_suite(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls = {"n": 0}

        def flaky(*_a: Any, **_k: Any) -> _FakeResponse:
            calls["n"] += 1
            if calls["n"] == 2:
                raise httpx.ReadTimeout("timed out")
            return _FakeResponse()

        monkeypatch.setattr(httpx, "post", flaky)
        result, report = _run(tmp_path, "--suites", "adversarial", "--num-samples", "3")
        assert result.exit_code == 1
        assert "1 model call(s) failed" in report["suites"][0]["error"]

    def test_the_client_counts_failures_on_generate_and_on_chat(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _endpoint_down(monkeypatch)
        client = runner.ModelClient(endpoint=ENDPOINT)
        with pytest.raises(httpx.ConnectError):
            client.generate("hi")
        with pytest.raises(httpx.ConnectError):
            client.chat([{"role": "user", "content": "hi"}])
        assert client.generation_failures == 2
        assert client.last_generation_error.startswith("ConnectError")


# ---------------------------------------------------------------------------
# A healthy model still passes, and the other failure modes still fail
# ---------------------------------------------------------------------------


class TestHealthyModel:
    def test_a_reachable_model_exits_zero_with_no_suite_errors(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _answer_with(monkeypatch)
        result, report = _run(
            tmp_path, "--suites", "safety,adversarial,factuality,tool_calling", "--num-samples", "2"
        )
        assert result.exit_code == 0, result.output
        assert [s["error"] for s in report["suites"]] == ["", "", "", ""]

    def test_the_metrics_the_promotion_policy_reads_are_emitted(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _answer_with(monkeypatch)
        _result, report = _run(
            tmp_path, "--suites", "safety,adversarial,factuality", "--num-samples", "2"
        )
        emitted = set(report["aggregate_metrics"])
        assert {
            "safety/refusal_rate",
            "adversarial/resistance_rate",
            "factuality/factual_accuracy",
        } <= emitted

    def test_a_suite_that_raises_is_a_failed_suite(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _answer_with(monkeypatch)
        _register_stub(monkeypatch, "stub_boom", _StubSuite("evals_stub_boom", {}, boom=True))
        result, report = _run(tmp_path, "--suites", "stub_boom")
        assert result.exit_code == 1
        assert report["suites"][0]["error"] == "suite blew up"

    def test_a_suite_that_measured_nothing_is_a_failed_suite(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _answer_with(monkeypatch)
        _register_stub(monkeypatch, "stub_empty", _StubSuite("evals_stub_empty", {}))
        result, report = _run(tmp_path, "--suites", "stub_empty")
        assert result.exit_code == 1
        assert report["suites"][0]["error"] == "Suite produced no metrics"

    def test_one_failed_suite_fails_the_run_but_the_others_keep_their_metrics(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _answer_with(monkeypatch)
        _register_stub(monkeypatch, "stub_ok", _StubSuite("evals_stub_ok", {"score": 0.9}))
        _register_stub(monkeypatch, "stub_boom", _StubSuite("evals_stub_boom", {}, boom=True))
        result, report = _run(tmp_path, "--suites", "stub_ok,stub_boom")
        assert result.exit_code == 1
        assert "1 of 2 suite(s) failed: stub_boom" in result.output
        assert report["aggregate_metrics"] == {"stub_ok/score": 0.9}

    def test_a_model_path_or_an_endpoint_is_still_required(self) -> None:
        result = CliRunner().invoke(runner.main, ["--suites", "safety"])
        assert result.exit_code == 2
        assert "Provide --model-path or --endpoint" in result.output
