# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""HumanEval scores completions through the code sandbox (audit P1-5).

`evals.coding.humaneval` is imported here against a stub `datasets`, so the tests
need neither the download nor the heavy dependency, and always run.

What they pin, from the suite's side: a completion is scored by the sandbox and
only by reaching its end; a sandbox that cannot run stops the suite (before the
first model call when it is known up front) instead of being scored as failed
completions; the report says which isolation produced the numbers; and the eval
runner turns that stop into a failed suite and a non-zero exit, so the CI gate
goes red rather than green with a score.
"""

from __future__ import annotations

import importlib
import json
import sys
import types
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from evals import runner
from evals.coding import code_sandbox
from evals.coding.code_sandbox import SandboxUnavailableError

ADD: dict[str, str] = {
    "task_id": "Fake/0",
    "prompt": 'def add(a, b):\n    """Add two numbers."""\n',
    "test": (
        "def check(candidate):\n    assert candidate(1, 2) == 3\n    assert candidate(-1, 1) == 0\n"
    ),
    "entry_point": "add",
}
CORRECT = "    return a + b\n"
WRONG = "    return a - b\n"


class _StubDatasets(types.ModuleType):
    """Stands in for the `datasets` package: the suite imports `load_dataset` from it."""

    def __init__(self) -> None:
        super().__init__("datasets")

    @staticmethod
    def load_dataset(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("the test must provide its own dataset")


class _Dataset(list[dict[str, str]]):
    """The slice of a HuggingFace dataset the suite uses: iteration, len and select()."""

    def select(self, indices: Any) -> _Dataset:
        return _Dataset(self[i] for i in indices)


class _ScriptedClient(runner.ModelClient):
    """Answers the n-th prompt with the n-th answer (the last one repeats)."""

    def __init__(self, *answers: str) -> None:
        super().__init__()
        self.answers = answers
        self.prompts: list[str] = []

    def generate(
        self,
        prompt: str,
        max_tokens: int = 512,
        temperature: float = 0.0,
        stop: list[str] | None = None,
    ) -> str:
        self.prompts.append(prompt)
        return self.answers[min(len(self.prompts), len(self.answers)) - 1]


@pytest.fixture
def humaneval(monkeypatch: pytest.MonkeyPatch) -> Iterator[types.ModuleType]:
    monkeypatch.setitem(sys.modules, "datasets", _StubDatasets())
    monkeypatch.delitem(sys.modules, "evals.coding.humaneval", raising=False)
    module = importlib.import_module("evals.coding.humaneval")
    yield module
    sys.modules.pop("evals.coding.humaneval", None)  # it is bound to the stub


def _serve(
    monkeypatch: pytest.MonkeyPatch, humaneval: types.ModuleType, *problems: dict[str, str]
) -> None:
    monkeypatch.setattr(humaneval, "load_dataset", lambda *_a, **_k: _Dataset(problems))


def _backend(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    monkeypatch.setenv(code_sandbox.ENV_BACKEND, name)


def _no_docker(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        code_sandbox, "_docker_ready", lambda _image: (False, "the docker daemon is not reachable")
    )


class TestExecuteCode:
    def _check(
        self, humaneval: types.ModuleType, completion: str, tail: str = ""
    ) -> tuple[bool, str]:
        result: tuple[bool, str] = humaneval.execute_code(
            ADD["prompt"] + completion + tail, ADD["test"] + "\ncheck(add)\n"
        )
        return result

    def test_a_correct_completion_passes(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "subprocess")
        assert self._check(humaneval, CORRECT) == (True, "")

    def test_a_wrong_completion_fails_with_the_assertion(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "subprocess")
        passed, message = self._check(humaneval, WRONG)
        assert not passed
        assert "AssertionError" in message

    @pytest.mark.parametrize(
        "tail",
        [
            pytest.param("\nimport sys\nsys.exit(0)\n", id="sys.exit(0)"),
            pytest.param("\nexit()\n", id="exit()"),
            pytest.param("\nimport os\nos._exit(0)\n", id="os._exit(0)"),
        ],
    )
    def test_a_completion_that_quits_before_the_tests_run_does_not_pass(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch, tail: str
    ) -> None:
        # The wrong function plus an exit with status 0: the harness used to read
        # the status and call it a pass.
        _backend(monkeypatch, "subprocess")
        passed, _message = self._check(humaneval, WRONG, tail)
        assert passed is False


class TestRun:
    def test_it_reports_the_metrics_and_the_isolation_that_produced_them(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "subprocess")
        _serve(monkeypatch, humaneval, ADD, {**ADD, "task_id": "Fake/1"})
        # Two samples per problem: both right for the first, both wrong for the second.
        client = _ScriptedClient(CORRECT, CORRECT, WRONG, WRONG)

        metrics, details = humaneval.run(client, n_completions=2)

        assert metrics == {
            "pass_at_1": 0.5,
            "pass_at_5": 0.5,
            "total_problems": 2,
            "n_completions": 2,
        }
        per_problem, last = details[:-1], details[-1]
        assert [d["task_id"] for d in per_problem] == ["Fake/0", "Fake/1"]
        assert per_problem[0]["passed"] == [True, True]
        assert per_problem[1]["passed"] == [False, False]
        assert last == {"sandbox": code_sandbox.describe()}
        assert last["sandbox"]["backend"] == "subprocess"
        assert last["sandbox"]["isolation_boundary"] is False

    def test_it_stops_before_the_dataset_and_the_model_when_the_required_sandbox_is_missing(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "docker")
        _no_docker(monkeypatch)

        def untouched(*_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("the dataset was loaded before the sandbox was checked")

        monkeypatch.setattr(humaneval, "load_dataset", untouched)
        client = _ScriptedClient(CORRECT)
        with pytest.raises(SandboxUnavailableError, match="EVAL_CODE_SANDBOX=docker"):
            humaneval.run(client, n_completions=1)
        assert client.prompts == [], "a model call was spent on a run that could not be scored"

    def test_a_sandbox_that_fails_mid_run_is_not_scored_as_failed_completions(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "subprocess")
        _serve(monkeypatch, humaneval, ADD)

        def dies(_program: str, _timeout: int = 10) -> tuple[bool, str]:
            raise SandboxUnavailableError("docker run failed with status 125: the daemon went away")

        monkeypatch.setattr(code_sandbox, "execute", dies)
        with pytest.raises(SandboxUnavailableError, match="status 125"):
            humaneval.run(_ScriptedClient(CORRECT), n_completions=1)


class TestTheGate:
    """Through the eval runner, which is what the CI job calls."""

    def test_the_runner_records_the_missing_sandbox_as_a_failed_suite(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _backend(monkeypatch, "docker")
        _no_docker(monkeypatch)
        result = runner.run_suite("humaneval", runner.ModelClient(endpoint="http://eval.test"))
        assert "EVAL_CODE_SANDBOX=docker" in result.error
        assert result.metrics == {}

    def test_the_job_exits_non_zero_and_reports_no_humaneval_metric(
        self, humaneval: types.ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        # No docker where `eval-full` asked for docker: the job must go red, and the
        # report the promotion step reads must not carry a humaneval number.
        _backend(monkeypatch, "docker")
        _no_docker(monkeypatch)
        out = tmp_path / "report.json"
        result = CliRunner().invoke(
            runner.main,
            ["--endpoint", "http://eval.test", "--suites", "humaneval", "--output", str(out)],
        )
        assert result.exit_code == 1
        report = json.loads(out.read_text())
        assert "EVAL_CODE_SANDBOX=docker" in report["suites"][0]["error"]
        assert report["aggregate_metrics"] == {}
