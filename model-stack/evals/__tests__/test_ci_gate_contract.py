# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Every caller of the eval runner and the promotion script, pinned to the real CLI.

The Model Stack CI gates (`eval-full`, `promote`) are `workflow_dispatch` only,
so a wrong flag or suite name in them is never exercised by a pull request. The
workflow passed `--model` (the CLI has `--model-path`), six capability names of
which only one is a suite, and read a `decision` key the promotion script never
wrote; none of it could fail until somebody dispatched a run, and nobody had.
The Makefile and the README carried the same command lines.

These tests read the command lines out of the workflow, the Makefile and the
README and check them against the click commands themselves, so the next drift
fails in a pull request.
"""

from __future__ import annotations

import os
import re
import shlex
import subprocess
import sys
from pathlib import Path
from typing import Any

import click
import pytest
import yaml

from evals import runner
from evals.coding import code_sandbox
from flywheel.promotion import promote

MODEL_STACK = Path(__file__).resolve().parents[2]
REPO_ROOT = MODEL_STACK.parent
WORKFLOW = REPO_ROOT / ".github" / "workflows" / "model-stack-ci.yml"
MAKEFILE = MODEL_STACK / "Makefile"
README = MODEL_STACK / "README.md"

# A command line, not prose that mentions the script: it starts with the
# interpreter (or make's $(PYTHON)) and names the script.
_COMMAND = r"^\s*(?:python3?|\$\(PYTHON\))\s+\S*{script}(?:\s|$)"


def _commands(text: str, script: str) -> list[list[str]]:
    """Argument lists of every command line that runs `script`, continuations joined."""
    joined = re.sub(r"\\\r?\n\s*", " ", text)
    pattern = re.compile(_COMMAND.format(script=re.escape(script)))
    commands: list[list[str]] = []
    for line in joined.splitlines():
        if not pattern.match(line):
            continue
        tokens = shlex.split(re.sub(r"\$\{\{[^}]*\}\}", "X", line))
        position = next(i for i, token in enumerate(tokens) if token.endswith(script))
        commands.append(tokens[position + 1 :])
    return commands


def _options(command: click.Command) -> dict[str, click.Parameter]:
    declared: dict[str, click.Parameter] = {}
    for param in command.params:
        for opt in [*param.opts, *param.secondary_opts]:
            declared[opt] = param
    return declared


def _check_against(command: click.Command, args: list[str], where: str) -> dict[str, str | None]:
    """Fail if `args` uses an option the CLI does not declare. Returns option -> value."""
    declared = _options(command)
    seen: dict[str, str | None] = {}
    index = 0
    while index < len(args):
        token = args[index]
        if token.startswith("--"):
            name, _, inline = token.partition("=")
            assert name in declared, (
                f"{where}: '{name}' is not an option of {command.name} "
                f"(valid: {', '.join(sorted(declared))})"
            )
            param = declared[name]
            takes_value = not (isinstance(param, click.Option) and (param.is_flag or param.count))
            if takes_value and not inline and index + 1 < len(args):
                seen[name] = args[index + 1]
                index += 1
            else:
                seen[name] = inline or None
        index += 1
    return seen


def _suites_value(value: str | None) -> str | None:
    """The --suites value when it is a literal, None when it is a shell/make variable."""
    return None if value is None or "$" in value else value


def _read(path: Path) -> str:
    if not path.exists():
        pytest.skip(f"{path.name} is not part of this checkout")
    return path.read_text(encoding="utf-8")


def _workflow() -> dict[str, Any]:
    loaded = yaml.safe_load(_read(WORKFLOW))
    assert isinstance(loaded, dict)
    return loaded


def _run_scripts(job: dict[str, Any]) -> list[str]:
    return [step["run"] for step in job["steps"] if "run" in step]


def _job_commands(job: dict[str, Any], script: str) -> list[list[str]]:
    return [args for run in _run_scripts(job) for args in _commands(run, script)]


CALLERS = [
    pytest.param(WORKFLOW, 1, 1, id="model-stack-ci.yml"),
    pytest.param(MAKEFILE, 2, 1, id="Makefile"),
    pytest.param(README, 1, 0, id="README.md"),
]


@pytest.mark.parametrize(("path", "runner_calls", "promote_calls"), CALLERS)
class TestCallersMatchTheCli:
    def test_the_runner_is_called_with_flags_and_suites_it_has(
        self, path: Path, runner_calls: int, promote_calls: int
    ) -> None:
        commands = _commands(_read(path), "evals/runner.py")
        # Guards the extractor: finding nothing would make every check below vacuous.
        assert len(commands) >= runner_calls, f"{path.name}: expected a runner command line"
        for args in commands:
            seen = _check_against(runner.main, args, path.name)
            assert "--model-path" in seen or "--endpoint" in seen, (
                f"{path.name}: the runner needs --model-path or --endpoint"
            )
            suites = _suites_value(seen.get("--suites"))
            if suites is not None:
                # The same function the CLI uses, so an unknown name fails here too.
                runner.parse_suite_list(suites)

    def test_the_promotion_script_is_called_with_flags_it_has(
        self, path: Path, runner_calls: int, promote_calls: int
    ) -> None:
        commands = _commands(_read(path), "flywheel/promotion/promote.py")
        assert len(commands) >= promote_calls, f"{path.name}: expected a promote command line"
        for args in commands:
            seen = _check_against(promote.main, args, path.name)
            assert "--candidate-report" in seen and "--champion-report" in seen


class TestWorkflowGateJobs:
    def test_eval_full_covers_the_suites_the_default_promotion_policy_needs(self) -> None:
        job = _workflow()["jobs"]["eval-full"]
        (args,) = _job_commands(job, "evals/runner.py")
        suites = _suites_value(_check_against(runner.main, args, "eval-full")["--suites"])
        assert suites is not None
        needed = {metric.split("/")[0] for metric in _default_policy_metrics()}
        assert needed <= set(runner.parse_suite_list(suites))

    def test_eval_full_runs_humaneval_in_the_docker_sandbox(self) -> None:
        # humaneval executes what the model wrote. Asking for `docker` fails the
        # suite when the container cannot be provided; the default (`auto`) would
        # run the code in a subprocess on the shared runner's own host instead.
        job = _workflow()["jobs"]["eval-full"]
        steps = [step for step in job["steps"] if "evals/runner.py" in step.get("run", "")]
        assert len(steps) == 1
        # Job-level env reaches every step; a step's own env wins over it.
        env = {**job.get("env", {}), **steps[0].get("env", {})}
        assert env.get(code_sandbox.ENV_BACKEND) == "docker"
        assert "docker" in code_sandbox.BACKENDS

    def test_the_sandbox_is_checked_before_the_suites_use_the_checkpoint(self) -> None:
        steps = _workflow()["jobs"]["eval-full"]["steps"]
        check = next(i for i, s in enumerate(steps) if "code_sandbox.prepare()" in s.get("run", ""))
        run = next(i for i, s in enumerate(steps) if "evals/runner.py" in s.get("run", ""))
        assert check < run

    def test_the_code_sandbox_check_runs_as_written(self) -> None:
        # Executes the workflow's own command, with the subprocess backend since
        # there is no docker to rely on here, and its failure path: a backend it
        # refuses must end the step with a non-zero status and say why.
        steps = _workflow()["jobs"]["eval-full"]["steps"]
        run = next(s["run"] for s in steps if "code_sandbox.prepare()" in s.get("run", ""))
        argv = shlex.split(run.strip())
        assert argv[:2] == ["python", "-c"], run
        command = [sys.executable, *argv[1:]]

        def execute(backend: str) -> subprocess.CompletedProcess[str]:
            env = {**os.environ, code_sandbox.ENV_BACKEND: backend}
            return subprocess.run(
                command, cwd=MODEL_STACK, env=env, capture_output=True, text=True, timeout=120
            )

        ok = execute("subprocess")
        assert ok.returncode == 0, ok.stderr
        assert "subprocess" in ok.stdout
        refused = execute("not-a-backend")
        assert refused.returncode != 0
        assert code_sandbox.ENV_BACKEND in refused.stderr

    def test_promote_reads_the_report_eval_full_wrote(self) -> None:
        jobs = _workflow()["jobs"]
        (eval_args,) = _job_commands(jobs["eval-full"], "evals/runner.py")
        (promote_args,) = _job_commands(jobs["promote"], "flywheel/promotion/promote.py")
        written = _check_against(runner.main, eval_args, "eval-full")["--output"]
        read = _check_against(promote.main, promote_args, "promote")["--candidate-report"]
        assert written == read

    def test_the_report_crosses_jobs_as_an_artifact(self) -> None:
        # Each job starts from a clean checkout: without the download the promote
        # job finds no candidate report on disk.
        jobs = _workflow()["jobs"]
        uploads = [
            s["with"] for s in jobs["eval-full"]["steps"] if "upload-artifact" in s.get("uses", "")
        ]
        downloads = [
            s["with"] for s in jobs["promote"]["steps"] if "download-artifact" in s.get("uses", "")
        ]
        assert len(uploads) == 1 and len(downloads) == 1
        assert downloads[0]["name"] == uploads[0]["name"]
        assert downloads[0]["path"].rstrip("/") == uploads[0]["path"].rstrip("/")

    def test_the_download_happens_before_the_comparison(self) -> None:
        steps = _workflow()["jobs"]["promote"]["steps"]
        download = next(i for i, s in enumerate(steps) if "download-artifact" in s.get("uses", ""))
        compare = next(
            i for i, s in enumerate(steps) if "flywheel/promotion/promote.py" in s.get("run", "")
        )
        assert download < compare

    def test_no_step_reads_a_decision_key_the_promotion_script_does_not_write(self) -> None:
        jobs = _workflow()["jobs"]
        for name in ("eval-full", "promote"):
            for script in _run_scripts(jobs[name]):
                assert "['decision']" not in script and '["decision"]' not in script

    def test_dispatch_inputs_are_checked_before_they_are_used(self) -> None:
        jobs = _workflow()["jobs"]
        assert 'if [ -z "$CHECKPOINT_PATH" ]' in "\n".join(_run_scripts(jobs["eval-full"]))
        assert 'if [ -z "$CHAMPION_PATH" ]' in "\n".join(_run_scripts(jobs["promote"]))


def _default_policy_metrics() -> list[str]:
    return [t.metric for t in promote.PromotionPolicy.default().thresholds]
