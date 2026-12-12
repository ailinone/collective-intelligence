# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Where the coding evals run model-written code (audit P1-5).

HumanEval scores a completion by running it, and the completion is whatever the
model under evaluation wrote. The harness used to run it with `subprocess.run`
in the eval process's own environment, working directory, network and disk, and
its docstring called that a sandbox. These tests pin evals/coding/code_sandbox.py:

* the docker command line IS the isolation policy, so it is checked as one (no
  docker needed), and a few tests run a real container when one is usable;
* the subprocess fallback is exercised as real child processes, on any
  platform, with the POSIX-only limits on the platforms that have them;
* a program passes only by reaching its end, and a sandbox that cannot run is an
  error, never a failed test.

The tests that start containers are marked `slow`, which the CI unit-test job
deselects (`-k "not slow and not gpu"`). Run them with
`python -m pytest evals/coding/__tests__/test_code_sandbox.py -m slow`.
"""

from __future__ import annotations

import ast
import contextlib
import json
import logging
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from evals.coding import code_sandbox
from evals.coding.code_sandbox import SandboxUnavailableError

IMAGE = "python:3.11-slim"
BLOCKED = "blocked by the eval sandbox"

posix_only = pytest.mark.skipif(
    sys.platform == "win32", reason="needs POSIX signals, process groups or fork"
)
linux_only = pytest.mark.skipif(
    not sys.platform.startswith("linux"), reason="relies on Linux resource-limit behavior"
)


def _use(monkeypatch: pytest.MonkeyPatch, backend: str) -> None:
    monkeypatch.setenv(code_sandbox.ENV_BACKEND, backend)


def _docker_is(monkeypatch: pytest.MonkeyPatch, ready: bool, why: str = "") -> list[str]:
    """Pretend docker is (not) usable. Returns the images that were probed."""
    probed: list[str] = []

    def probe(image: str) -> tuple[bool, str]:
        probed.append(image)
        return ready, why

    monkeypatch.setattr(code_sandbox, "_docker_ready", probe)
    return probed


def _wait_until(condition: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.02)


# ---------------------------------------------------------------------------
# The script the child reads
# ---------------------------------------------------------------------------

TRICKY_PROGRAMS = [
    pytest.param("assert True\n", id="plain"),
    pytest.param("s = 'it\\'s' + \"q\"\n", id="both-quotes"),
    pytest.param('"""\ndoc with \'\'\' inside\n"""\n', id="triple-quotes"),
    pytest.param("x = 'a\\nb'\r\nprint(x)\r\n", id="escapes-and-crlf"),
    pytest.param("s = 'héllo ✓ 你好'\n", id="non-ascii"),
    pytest.param("# nul \x00, escape \x1b, line separator \u2028\n", id="control-characters"),
    pytest.param("x = 1\n" * 5000, id="long"),
]


@pytest.mark.parametrize("program", TRICKY_PROGRAMS)
def test_the_program_reaches_the_child_as_a_plain_ascii_literal(program: str) -> None:
    script = code_sandbox.build_script(program, 7, 256)
    assert script.isascii()
    last = ast.parse(script).body[-1]
    assert isinstance(last, ast.Expr) and isinstance(last.value, ast.Call)
    call = last.value
    assert isinstance(call.func, ast.Name) and call.func.id == "_main"
    embedded, timeout, memory, started = (ast.literal_eval(arg) for arg in call.args)
    assert (embedded, timeout, memory, started) == (
        program,
        7,
        256 * 1024 * 1024,
        code_sandbox._STARTED_TEXT,
    )


# ---------------------------------------------------------------------------
# The docker command line is the policy
# ---------------------------------------------------------------------------


def _command(**kwargs: Any) -> list[str]:
    return code_sandbox.docker_command(IMAGE, "eval-sandbox-test", **kwargs)


def _flag(command: list[str], name: str) -> str:
    """The value that follows `name` in a docker command line."""
    assert name in command, f"{name} is missing from: {' '.join(command)}"
    return command[command.index(name) + 1]


HOST_ACCESS_FLAGS = [
    "-v", "--volume", "--volumes-from", "--mount", "--device", "--privileged",
    "--pid", "--ipc", "--uts", "--userns", "--cgroupns", "--add-host",
    "-p", "--publish", "-P", "--publish-all", "--cap-add",
    "-e", "--env", "--env-file",
]  # fmt: skip


class TestDockerCommand:
    def test_the_container_is_isolated(self) -> None:
        command = _command()
        assert command[:3] == ["docker", "run", "--rm"]
        assert _flag(command, "--network") == "none"
        assert "--read-only" in command
        assert _flag(command, "--cap-drop") == "ALL"
        uid, _, gid = _flag(command, "--user").partition(":")
        assert uid.isdigit() and gid.isdigit()
        assert int(uid) != 0 and int(gid) != 0, "the code must not run as root"

    def test_no_security_option_weakens_the_defaults(self) -> None:
        command = _command()
        options = [command[i + 1] for i, arg in enumerate(command) if arg == "--security-opt"]
        assert options == ["no-new-privileges"]

    def test_resources_are_capped_and_swap_is_off(self) -> None:
        command = _command()
        assert _flag(command, "--memory") == f"{code_sandbox.MEMORY_MB}m"
        assert _flag(command, "--memory-swap") == _flag(command, "--memory")
        assert _flag(command, "--pids-limit") == str(code_sandbox.PIDS_LIMIT)
        assert _flag(command, "--cpus") == "1"

    def test_the_only_writable_place_cannot_hold_an_executable(self) -> None:
        tmpfs = _flag(_command(), "--tmpfs")
        assert tmpfs.startswith("/tmp:")
        assert "noexec" in tmpfs and "nosuid" in tmpfs

    @pytest.mark.parametrize("flag", HOST_ACCESS_FLAGS)
    def test_nothing_of_the_host_is_shared_or_forwarded(self, flag: str) -> None:
        # -e/--env/--env-file are here too: the eval process's environment (on
        # the CI runner, every variable the job sees) must not reach the code.
        assert flag not in _command()

    def test_the_docker_socket_is_not_reachable_by_name(self) -> None:
        assert not any("docker.sock" in arg for arg in _command())

    def test_the_program_travels_on_stdin_to_a_bare_interpreter(self) -> None:
        command = _command()
        assert "-i" in command
        assert command[-5:] == [IMAGE, "python", "-I", "-B", "-"]
        assert _flag(command, "--name") == "eval-sandbox-test"

    def test_the_memory_limit_is_a_parameter(self) -> None:
        command = _command(memory_mb=256)
        assert _flag(command, "--memory") == "256m"
        assert _flag(command, "--memory-swap") == "256m"


# ---------------------------------------------------------------------------
# Choosing a backend
# ---------------------------------------------------------------------------


class TestPreference:
    def test_auto_is_the_default(self) -> None:
        assert code_sandbox.backend_preference() == "auto"

    @pytest.mark.parametrize(
        ("raw", "expected"),
        [
            ("docker", "docker"),
            (" Docker ", "docker"),
            ("SUBPROCESS", "subprocess"),
            ("auto", "auto"),
            ("", "auto"),
        ],
    )
    def test_values_are_normalized(
        self, monkeypatch: pytest.MonkeyPatch, raw: str, expected: str
    ) -> None:
        _use(monkeypatch, raw)
        assert code_sandbox.backend_preference() == expected

    def test_an_unknown_value_is_refused_not_ignored(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # A typo in the one variable that decides the isolation must not quietly
        # become a weaker isolation.
        _use(monkeypatch, "podman")
        with pytest.raises(SandboxUnavailableError, match="EVAL_CODE_SANDBOX.*podman"):
            code_sandbox.backend_preference()

    def test_the_image_has_a_default_and_can_be_overridden(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        assert code_sandbox.sandbox_image() == code_sandbox.DEFAULT_IMAGE
        monkeypatch.setenv(code_sandbox.ENV_IMAGE, " registry.local/python:3.12 ")
        assert code_sandbox.sandbox_image() == "registry.local/python:3.12"


class TestResolveBackend:
    def test_auto_uses_docker_when_it_is_usable(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _docker_is(monkeypatch, True)
        assert code_sandbox.resolve_backend() == "docker"

    def test_auto_falls_back_and_says_so_once(
        self, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        _docker_is(monkeypatch, False, "the docker daemon is not reachable: nope")
        with caplog.at_level(logging.WARNING, logger="code_sandbox"):
            assert code_sandbox.resolve_backend() == "subprocess"
            assert code_sandbox.resolve_backend() == "subprocess"
        warnings = [r.getMessage() for r in caplog.records if r.name == "code_sandbox"]
        assert len(warnings) == 1
        assert "not reachable" in warnings[0]
        assert "not an isolation boundary" in warnings[0]

    def test_auto_fails_closed_outside_a_test_run(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # Outside pytest, `auto` without docker must not run generated code on
        # the host: only an explicit EVAL_CODE_SANDBOX=subprocess does that.
        monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
        _docker_is(monkeypatch, False, "the docker CLI is not on PATH")
        with pytest.raises(SandboxUnavailableError, match="EVAL_CODE_SANDBOX=auto.*not on PATH"):
            code_sandbox.resolve_backend()
        with pytest.raises(SandboxUnavailableError, match="EVAL_CODE_SANDBOX=subprocess"):
            code_sandbox.describe()

    def test_explicit_subprocess_still_works_outside_a_test_run(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
        _use(monkeypatch, "subprocess")
        _docker_is(monkeypatch, False, "the docker CLI is not on PATH")
        assert code_sandbox.resolve_backend() == "subprocess"

    def test_docker_required_never_falls_back(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _use(monkeypatch, "docker")
        _docker_is(monkeypatch, False, "the docker CLI is not on PATH")
        with pytest.raises(SandboxUnavailableError, match="EVAL_CODE_SANDBOX=docker.*not on PATH"):
            code_sandbox.resolve_backend()

    def test_docker_required_and_present(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _use(monkeypatch, "docker")
        _docker_is(monkeypatch, True)
        assert code_sandbox.resolve_backend() == "docker"

    def test_subprocess_never_asks_docker(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _use(monkeypatch, "subprocess")

        def boom(_image: str) -> tuple[bool, str]:
            raise AssertionError("docker was probed")

        monkeypatch.setattr(code_sandbox, "_docker_ready", boom)
        assert code_sandbox.resolve_backend() == "subprocess"

    def test_the_probed_image_is_the_configured_one(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv(code_sandbox.ENV_IMAGE, "registry.local/python:3.12")
        probed = _docker_is(monkeypatch, True)
        code_sandbox.resolve_backend()
        assert probed == ["registry.local/python:3.12"]


class TestWhatTheReportSays:
    def test_docker(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _docker_is(monkeypatch, True)
        monkeypatch.setenv(code_sandbox.ENV_IMAGE, "registry.local/python:3.12")
        info = code_sandbox.describe()
        assert info["backend"] == "docker"
        assert info["isolation_boundary"] is True
        assert info["image"] == "registry.local/python:3.12"
        assert info["network"] == "none"
        assert info["root_filesystem"] == "read-only"

    def test_the_subprocess_fallback_admits_it_is_not_a_boundary(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _use(monkeypatch, "subprocess")
        info = code_sandbox.describe()
        assert info["backend"] == "subprocess"
        assert info["isolation_boundary"] is False

    def test_prepare_fails_before_any_work_when_docker_is_required_and_missing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _use(monkeypatch, "docker")
        _docker_is(monkeypatch, False, "the docker daemon is not reachable: nope")
        with pytest.raises(SandboxUnavailableError, match="not reachable"):
            code_sandbox.prepare()

    def test_prepare_returns_what_describe_says(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _use(monkeypatch, "subprocess")
        assert code_sandbox.prepare() == code_sandbox.describe()


# ---------------------------------------------------------------------------
# Is docker usable here
# ---------------------------------------------------------------------------


def _fake_docker(
    monkeypatch: pytest.MonkeyPatch,
    *,
    info: int = 0,
    inspect: int = 0,
    pull: int = 0,
    hang_on: str = "",
) -> list[list[str]]:
    """Replace the docker CLI with one that answers `info`, `image inspect` and `pull`."""
    calls: list[list[str]] = []

    def run(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(list(command))
        verb = "inspect" if command[1] == "image" else command[1]
        if verb == hang_on:
            raise subprocess.TimeoutExpired(command, kwargs.get("timeout", 0))
        code = {"info": info, "inspect": inspect, "pull": pull}[verb]
        return subprocess.CompletedProcess(command, code, "", f"{verb} failed" if code else "")

    monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/docker")
    monkeypatch.setattr(subprocess, "run", run)
    return calls


class TestDockerProbe:
    def test_without_the_docker_cli(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(shutil, "which", lambda _name: None)
        ready, why = code_sandbox._docker_ready(IMAGE)
        assert not ready
        assert "not on PATH" in why

    def test_with_the_daemon_down(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _fake_docker(monkeypatch, info=1)
        ready, why = code_sandbox._docker_ready(IMAGE)
        assert not ready
        assert "daemon is not reachable" in why and "info failed" in why

    def test_a_present_image_is_not_pulled(self, monkeypatch: pytest.MonkeyPatch) -> None:
        calls = _fake_docker(monkeypatch)
        assert code_sandbox._docker_ready(IMAGE) == (True, "")
        assert not any(call[1] == "pull" for call in calls)

    def test_a_missing_image_is_pulled(self, monkeypatch: pytest.MonkeyPatch) -> None:
        calls = _fake_docker(monkeypatch, inspect=1)
        assert code_sandbox._docker_ready(IMAGE) == (True, "")
        assert [call[1] for call in calls].count("pull") == 1

    def test_a_missing_image_that_cannot_be_pulled(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _fake_docker(monkeypatch, inspect=1, pull=1)
        ready, why = code_sandbox._docker_ready(IMAGE)
        assert not ready
        assert IMAGE in why and "could not be pulled" in why and "pull failed" in why

    def test_a_daemon_that_does_not_answer(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _fake_docker(monkeypatch, hang_on="info")
        ready, why = code_sandbox._docker_ready(IMAGE)
        assert not ready
        assert "did not answer" in why

    def test_the_answer_is_cached_per_image(self, monkeypatch: pytest.MonkeyPatch) -> None:
        calls = _fake_docker(monkeypatch)
        code_sandbox._docker_ready(IMAGE)
        probes = len(calls)
        code_sandbox._docker_ready(IMAGE)
        assert len(calls) == probes
        code_sandbox._docker_ready("another:image")
        assert len(calls) > probes


# ---------------------------------------------------------------------------
# From exit status to verdict
# ---------------------------------------------------------------------------


def _outcome(
    code: int | None, out: bytes = b"", err: bytes = b"", *, started: bool = True
) -> code_sandbox._Outcome:
    return code_sandbox._Outcome(code, out, err, started)


class TestVerdict:
    def test_status_zero_passes_whatever_it_printed(self) -> None:
        assert code_sandbox._verdict(_outcome(0, out=b"noise"), 5) == (True, "")

    def test_a_failure_carries_the_traceback_up_to_the_cap(self) -> None:
        err = b"Traceback (most recent call last):\n" + b"x" * 2000
        passed, message = code_sandbox._verdict(_outcome(1, err=err), 5)
        assert not passed
        assert message == err.decode()[: code_sandbox.MESSAGE_CAP]
        assert len(message) == code_sandbox.MESSAGE_CAP

    def test_stdout_is_the_message_when_stderr_is_empty(self) -> None:
        assert code_sandbox._verdict(_outcome(1, out=b"what it said"), 5) == (False, "what it said")

    def test_a_failure_without_output_still_says_something(self) -> None:
        assert code_sandbox._verdict(_outcome(1), 5) == (False, "Exited with status 1")

    def test_bytes_that_are_not_utf8_do_not_break_the_verdict(self) -> None:
        passed, message = code_sandbox._verdict(_outcome(1, err=b"\xff\xfe broken"), 5)
        assert not passed
        assert message.endswith("broken")

    @pytest.mark.parametrize("code", [code_sandbox._EXIT_TIMEOUT, None])
    def test_its_own_alarm_and_the_parents_backstop_are_both_a_timeout(
        self, code: int | None
    ) -> None:
        assert code_sandbox._verdict(_outcome(code), 5) == (False, "Execution timed out after 5s")

    @pytest.mark.parametrize("verdict", [code_sandbox._verdict, code_sandbox._docker_verdict])
    def test_a_backstop_kill_before_the_program_started_is_the_sandbox_not_the_code(
        self, verdict: Callable[[code_sandbox._Outcome, int], tuple[bool, str]]
    ) -> None:
        # Nothing was ever seen of the child: docker stalled, or the machine is
        # overloaded. Scoring that as a completion that timed out would charge
        # the model for the infrastructure.
        with pytest.raises(SandboxUnavailableError, match="never started"):
            verdict(_outcome(None, started=False), 5)

    def test_a_death_by_signal_names_the_signal(self) -> None:
        assert code_sandbox._verdict(_outcome(-9), 5) == (False, "Terminated by signal 9")
        passed, message = code_sandbox._verdict(_outcome(-24, err=b"cpu"), 5)
        assert not passed
        assert message == "Terminated by signal 24: cpu"

    @pytest.mark.parametrize("code", sorted(code_sandbox._DOCKER_INFRA_EXITS))
    def test_docker_own_statuses_are_the_sandbox_not_the_code(self, code: int) -> None:
        with pytest.raises(SandboxUnavailableError, match=f"status {code}.*the daemon said no"):
            code_sandbox._docker_verdict(_outcome(code, err=b"the daemon said no"), 5)

    @pytest.mark.parametrize("code", sorted(code_sandbox._DOCKER_INFRA_EXITS))
    def test_the_subprocess_backend_has_no_such_statuses(self, code: int) -> None:
        # Its child normalizes to 0, 1 and 124, so 125 cannot be an infrastructure
        # code there: if it shows up, a program called os._exit() past the guard,
        # which is a failed program.
        assert code_sandbox._verdict(_outcome(code), 5) == (False, f"Exited with status {code}")

    @pytest.mark.parametrize("code", [0, 1, 124, None, -9])
    def test_everything_else_is_judged_the_same_in_both_backends(self, code: int | None) -> None:
        outcome = _outcome(code, err=b"text")
        assert code_sandbox._docker_verdict(outcome, 5) == code_sandbox._verdict(outcome, 5)


# ---------------------------------------------------------------------------
# The subprocess backend, as real child processes
# ---------------------------------------------------------------------------


class TestPump:
    def test_only_the_first_bytes_are_kept_and_the_rest_is_read_and_dropped(self) -> None:
        read_fd, write_fd = os.pipe()
        payload = bytes(range(256)) * (3 * code_sandbox.OUTPUT_CAP // 256 + 1)

        def feed() -> None:
            with os.fdopen(write_fd, "wb") as sink:
                sink.write(payload)

        writer = threading.Thread(target=feed)
        writer.start()
        kept = bytearray()
        with os.fdopen(read_fd, "rb", buffering=0) as stream:
            code_sandbox._pump(stream, kept)
        writer.join(timeout=5)
        assert bytes(kept) == payload[: code_sandbox.OUTPUT_CAP]
        assert not writer.is_alive(), "the writer was left blocked on a full pipe"

    def test_a_missing_stream_is_nothing(self) -> None:
        kept = bytearray()
        code_sandbox._pump(None, kept)
        assert not kept


@pytest.fixture
def subprocess_backend(monkeypatch: pytest.MonkeyPatch) -> None:
    _use(monkeypatch, "subprocess")


EARLY_EXITS = [
    pytest.param("import sys\nsys.exit(0)\n", "sys.exit(0)", id="sys.exit(0)"),
    pytest.param("raise SystemExit\n", "sys.exit(None)", id="raise-SystemExit"),
    pytest.param("exit()\n", "sys.exit(None)", id="exit()"),
    pytest.param("import sys\nsys.exit(3)\n", "sys.exit(3)", id="sys.exit(3)"),
    pytest.param("import sys\nsys.exit(125)\n", "sys.exit(125)", id="sys.exit(125)"),
    pytest.param("import os\nos._exit(0)\n", BLOCKED, id="os._exit(0)"),
    pytest.param("raise KeyboardInterrupt\n", "KeyboardInterrupt", id="KeyboardInterrupt"),
]

# Calls a completion has no business making. These strings are program text
# handed to the sandboxed child, which must refuse each one (the os.system and
# os.popen lines included, which is the point of the test); none of them runs in
# the test process. FILE and DIR are real paths in the test's temporary
# directory, and must still be there afterwards.
BLOCKED_CALLS = [
    "os.remove(FILE)",
    "os.unlink(FILE)",
    "os.rename(FILE, FILE + '.moved')",
    "os.replace(FILE, FILE + '.moved')",
    "os.rmdir(DIR)",
    "shutil.rmtree(DIR)",
    "shutil.move(FILE, FILE + '.moved')",
    "os.chmod(FILE, 0)",
    "os.truncate(FILE, 0)",
    "os.system('echo hi')",
    "os.popen('echo hi')",
    "subprocess.run(['echo', 'hi'])",
    "subprocess.Popen(['echo', 'hi'])",
    "os.kill(os.getpid(), 9)",
    pytest.param("os.fork()", marks=posix_only),
    pytest.param("os.execv('/bin/true', ['true'])", marks=posix_only),
    pytest.param("os.chown(FILE, 0, 0)", marks=posix_only),
]


@pytest.mark.usefixtures("subprocess_backend")
class TestSubprocessBackend:
    def test_a_program_that_reaches_its_end_passes(self) -> None:
        assert code_sandbox.execute("assert 1 + 1 == 2\nprint('ok')\n", 10) == (True, "")

    def test_a_failing_assertion_fails_with_the_traceback(self) -> None:
        passed, message = code_sandbox.execute("assert 1 + 1 == 3, 'math'\n", 10)
        assert not passed
        assert "AssertionError: math" in message
        assert "\r" not in message, "the same message on every platform"

    def test_a_syntax_error_fails(self) -> None:
        passed, message = code_sandbox.execute("def broken(:\n", 10)
        assert not passed
        assert "SyntaxError" in message

    @pytest.mark.parametrize(("program", "needle"), EARLY_EXITS)
    def test_leaving_early_is_a_failure_not_a_pass(self, program: str, needle: str) -> None:
        # `sys.exit(0)` before the tests run used to score as a pass, which is
        # all a model has to learn to emit to reach pass@1 = 1.0. None of these
        # is an infrastructure error either, whatever status they pick.
        passed, message = code_sandbox.execute(program, 10)
        assert passed is False
        assert needle in message

    @pytest.mark.parametrize(
        "program",
        [
            pytest.param("while True:\n    pass\n", id="busy-loop"),
            pytest.param("import time\ntime.sleep(60)\n", id="sleep"),
        ],
    )
    def test_a_program_that_does_not_finish_times_out(self, program: str) -> None:
        started = time.monotonic()
        assert code_sandbox.execute(program, 1) == (False, "Execution timed out after 1s")
        assert time.monotonic() - started < 15, "it waited for the program, not for the timeout"

    def test_the_eval_environment_is_not_visible(self, monkeypatch: pytest.MonkeyPatch) -> None:
        secrets = {
            "GITHUB_TOKEN": "ghs_fake_token",
            "OPENAI_API_KEY": "sk-fake-key",
            "AWS_SECRET_ACCESS_KEY": "fake-aws-secret",
            "EVAL_TEST_SECRET": "hunter2",
        }
        for name, value in secrets.items():
            monkeypatch.setenv(name, value)
        program = (
            "import os\n"
            f"names = {sorted(secrets)!r}\n"
            "seen = [name for name in names if name in os.environ]\n"
            "leaked = [v for v in os.environ.values() if 'fake' in v or 'hunter2' in v]\n"
            "assert not seen and not leaked, (seen, leaked)\n"
        )
        assert code_sandbox.execute(program, 10) == (True, "")

    def test_the_working_directory_is_private_and_removed_afterwards(self) -> None:
        program = (
            "import os\n"
            "with open('scratch.txt', 'w') as handle:\n"
            "    handle.write('x')\n"
            "raise RuntimeError(os.getcwd())\n"
        )
        passed, message = code_sandbox.execute(program, 10)
        assert not passed
        found = re.search(r"RuntimeError: (.+)", message)
        assert found, message
        workdir = Path(found.group(1).strip())
        assert workdir.name.startswith("eval-sandbox-")
        assert workdir != Path.cwd()
        assert not workdir.exists()

    @pytest.mark.parametrize("snippet", BLOCKED_CALLS)
    def test_destructive_calls_are_blocked_and_nothing_is_touched(
        self, tmp_path: Path, snippet: str
    ) -> None:
        directory = tmp_path / "keep"
        directory.mkdir()
        victim = directory / "victim.txt"
        victim.write_text("keep me")
        program = (
            "import os, shutil, subprocess\n"
            f"FILE = {str(victim)!r}\n"
            f"DIR = {str(directory)!r}\n"
            f"{snippet}\n"
        )
        passed, message = code_sandbox.execute(program, 10)
        assert not passed
        assert BLOCKED in message
        assert victim.read_text() == "keep me"
        assert sorted(p.name for p in directory.iterdir()) == ["victim.txt"]

    @pytest.mark.parametrize(
        "snippet",
        [
            "socket.socket()",
            "socket.create_connection(('127.0.0.1', 9), timeout=1)",
            "socket.getaddrinfo('localhost', 80)",
            "socket.gethostbyname('localhost')",
        ],
    )
    def test_sockets_and_name_lookups_are_blocked(self, snippet: str) -> None:
        passed, message = code_sandbox.execute(f"import socket\n{snippet}\n", 10)
        assert not passed
        assert BLOCKED in message

    def test_nothing_reaches_a_listening_server(self, listener: _Listener) -> None:
        # Control first: the server is reachable from this process, so a count
        # that stays at one below is the guard, not a closed port.
        socket.create_connection(("127.0.0.1", listener.port), timeout=2).close()
        _wait_until(lambda: listener.accepted == 1)
        assert listener.accepted == 1
        program = (
            "import socket\n"
            "for attempt in (\n"
            f"    lambda: socket.create_connection(('127.0.0.1', {listener.port}), timeout=2),\n"
            f"    lambda: socket.socket().connect(('127.0.0.1', {listener.port})),\n"
            "):\n"
            "    try:\n"
            "        attempt()\n"
            "    except OSError:\n"
            "        pass\n"
        )
        assert code_sandbox.execute(program, 10) == (True, "")
        time.sleep(0.3)  # an accept() still in flight would land by now
        assert listener.accepted == 1

    def test_endless_stderr_is_bounded(self) -> None:
        program = (
            "import sys\n"
            "for _ in range(6000):\n"
            "    sys.stderr.write('y' * 1000 + '\\n')\n"
            "assert False\n"
        )
        passed, message = code_sandbox.execute(program, 20)
        assert not passed
        assert len(message) == code_sandbox.MESSAGE_CAP
        assert message.startswith("y" * 100)

    def test_endless_stdout_does_not_stall_a_program_that_passes(self) -> None:
        program = "for _ in range(6000):\n    print('x' * 1000)\n"
        assert code_sandbox.execute(program, 20) == (True, "")

    def test_a_large_program_is_accepted(self) -> None:
        program = "# " + "padding " * 25_000 + "\nassert True\n"
        assert len(program) > 200_000
        assert code_sandbox.execute(program, 20) == (True, "")

    def test_non_ascii_survives_the_trip_both_ways(self) -> None:
        program = "name = 'héllo ✓'\nassert len(name) == 7\nprint(name)\nraise RuntimeError(name)\n"
        passed, message = code_sandbox.execute(program, 10)
        assert not passed
        assert "héllo ✓" in message

    def test_a_child_that_cannot_start_is_the_sandbox_failing(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        monkeypatch.setattr(sys, "executable", str(tmp_path / "no-such-python"))
        with pytest.raises(SandboxUnavailableError, match="cannot start"):
            code_sandbox.execute("pass\n", 5)


class _Listener:
    """A TCP server on localhost that counts the connections it accepts."""

    def __init__(self) -> None:
        self._server = socket.socket()
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(8)
        self._server.settimeout(0.1)
        self.port: int = self._server.getsockname()[1]
        self.accepted = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                connection, _ = self._server.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            self.accepted += 1
            connection.close()

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2)
        self._server.close()


@pytest.fixture
def listener() -> Iterator[_Listener]:
    server = _Listener()
    yield server
    server.close()


# ---------------------------------------------------------------------------
# What only POSIX can enforce
# ---------------------------------------------------------------------------


def _alive(pid: int) -> bool:
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True
    return stat.rsplit(")", 1)[1].split()[0] != "Z"  # a zombie is dead, just not reaped


@pytest.mark.usefixtures("subprocess_backend")
class TestPosixLimits:
    @linux_only
    def test_memory_is_capped(self) -> None:
        passed, message = code_sandbox.execute("data = bytearray(4 * 1024**3)\n", 10)
        assert not passed
        assert "MemoryError" in message

    @linux_only
    def test_a_runaway_file_stops_at_the_size_limit(self) -> None:
        program = "with open('big.bin', 'wb') as handle:\n    handle.write(b'x' * (8 << 20))\n"
        passed, message = code_sandbox.execute(program, 10)
        assert not passed
        assert "File too large" in message

    @posix_only
    @pytest.mark.parametrize(
        "program",
        [
            pytest.param("import signal\nsignal.alarm(0)\nwhile True:\n    pass\n", id="cpu-bound"),
            pytest.param("import signal, time\nsignal.alarm(0)\ntime.sleep(60)\n", id="asleep"),
        ],
    )
    def test_a_program_that_cancels_its_own_alarm_is_still_stopped(self, program: str) -> None:
        # The alarm is the first line of defense, the CPU limit the second (for
        # the busy loop) and the parent's wall clock the third (for the sleep).
        started = time.monotonic()
        passed, message = code_sandbox.execute(program, 1)
        assert not passed
        assert re.search(r"timed out|Terminated by signal", message), message
        assert time.monotonic() - started < 20

    @posix_only
    def test_a_timeout_kills_the_whole_process_group(self) -> None:
        proc = subprocess.Popen(
            ["sh", "-c", "sleep 300 & echo $!; wait"],
            stdout=subprocess.PIPE,
            start_new_session=True,
        )
        assert proc.stdout is not None
        grandchild = int(proc.stdout.readline())
        try:
            assert _alive(grandchild)
            code_sandbox._kill_process_tree(proc)
            proc.wait(timeout=10)
            _wait_until(lambda: not _alive(grandchild))
            assert not _alive(grandchild)
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(grandchild, signal.SIGTERM)
            proc.stdout.close()


# ---------------------------------------------------------------------------
# A docker run that stalls
# ---------------------------------------------------------------------------


def _stall_docker(
    monkeypatch: pytest.MonkeyPatch, *, started: bool
) -> tuple[list[str], list[list[str]]]:
    """Make `docker run` a process that never ends and never reads its stdin.

    With `started` it first writes the sandbox's first line, like a child whose
    program cancelled its own alarm and then hung; without, it is a daemon that
    never got anything going. Returns the container names it was asked to run
    and the `docker rm -f` calls that followed.
    """
    names: list[str] = []
    removed: list[list[str]] = []
    first_line = (
        f"sys.stderr.write({code_sandbox._STARTED_TEXT + chr(10)!r}); sys.stderr.flush(); "
        if started
        else ""
    )
    hang = [sys.executable, "-c", f"import sys, time; {first_line}time.sleep(120)"]

    def stalled(_image: str, name: str, memory_mb: int = code_sandbox.MEMORY_MB) -> list[str]:
        names.append(name)
        return hang

    real_run = subprocess.run

    def run(command: list[str], **kwargs: Any) -> Any:
        if command[:3] == ["docker", "rm", "-f"]:
            removed.append(command)
            return subprocess.CompletedProcess(command, 0, b"", b"")
        return real_run(command, **kwargs)

    _use(monkeypatch, "docker")
    _docker_is(monkeypatch, True)
    monkeypatch.setattr(code_sandbox, "docker_command", stalled)
    # The backstop is the program's timeout (1 s in these tests) plus this grace;
    # a child that has to write its first line gets time for the interpreter to start.
    monkeypatch.setattr(code_sandbox, "_DOCKER_GRACE_S", 4 if started else 1)
    monkeypatch.setattr(subprocess, "run", run)
    return names, removed


class TestAStalledDockerRun:
    def test_a_daemon_that_never_started_the_program_is_the_sandbox_failing(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        names, removed = _stall_docker(monkeypatch, started=False)
        with pytest.raises(SandboxUnavailableError, match="never started"):
            code_sandbox.execute("pass\n", 1)
        # Killing the CLI does not stop the container, so it is removed by name.
        assert names[0].startswith("eval-sandbox-")
        assert removed == [["docker", "rm", "-f", names[0]]]

    def test_a_program_that_started_and_then_hung_is_a_timeout(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        names, removed = _stall_docker(monkeypatch, started=True)
        assert code_sandbox.execute("pass\n", 1) == (False, "Execution timed out after 1s")
        assert removed == [["docker", "rm", "-f", names[0]]]

    def test_a_child_that_never_reads_its_stdin_cannot_hang_the_parent(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A write larger than the pipe buffer blocks until the child reads, and a
        # stalled `docker run` never does: the wall-clock backstop must start
        # counting regardless of the write.
        _stall_docker(monkeypatch, started=False)
        failures: list[BaseException] = []

        def attempt() -> None:
            try:
                code_sandbox.execute("# " + "x" * 2_000_000 + "\n", 1)
            except SandboxUnavailableError as exc:
                failures.append(exc)

        worker = threading.Thread(target=attempt, daemon=True)
        worker.start()
        worker.join(timeout=30)
        assert not worker.is_alive(), "the parent blocked writing to a child that never reads"
        assert len(failures) == 1


# ---------------------------------------------------------------------------
# A real container
# ---------------------------------------------------------------------------

# Run INSIDE the container, without the sandbox's own guard, to see what the
# container itself enforces. Prints one JSON object.
_PROBE = """
import json
import os
import socket


def attempt(action):
    try:
        action()
    except OSError as exc:
        return type(exc).__name__ + ": " + (exc.strerror or str(exc))
    return "allowed"


def write(path):
    with open(path, "w") as handle:
        handle.write("x")


def effective_capabilities():
    for line in open("/proc/self/status"):
        if line.startswith("CapEff"):
            return line.split()[1]


print(json.dumps({
    "uid": os.getuid(),
    "write_root": attempt(lambda: write("/probe.txt")),
    "write_etc": attempt(lambda: write("/etc/probe.txt")),
    "write_tmp": attempt(lambda: write("/tmp/probe.txt")),
    "connect": attempt(lambda: socket.create_connection(("1.1.1.1", 53), timeout=3)),
    "host_secret_visible": "EVAL_TEST_SECRET" in os.environ,
    "effective_capabilities": effective_capabilities(),
    "interfaces": sorted(os.listdir("/sys/class/net")),
}))
"""


def _docker_has_the_image(image: str) -> tuple[bool, str]:
    """Whether a container of `image` can start here. Never pulls."""
    if shutil.which("docker") is None:
        return False, "the docker CLI is not on PATH"
    try:
        for command in (
            ["docker", "info", "--format", "{{.ServerVersion}}"],
            ["docker", "image", "inspect", image],
        ):
            if subprocess.run(command, capture_output=True, timeout=30).returncode != 0:
                return False, f"`{' '.join(command[:3])}` failed"
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, f"docker did not answer: {exc}"
    return True, ""


@pytest.fixture(scope="module")
def docker_image() -> str:
    image = os.environ.get(code_sandbox.ENV_IMAGE) or code_sandbox.DEFAULT_IMAGE
    usable, why = _docker_has_the_image(image)
    if not usable:
        pytest.skip(f"no usable docker for {image}: {why}")
    return image


@pytest.fixture
def docker_backend(monkeypatch: pytest.MonkeyPatch, docker_image: str) -> str:
    _use(monkeypatch, "docker")
    monkeypatch.setenv(code_sandbox.ENV_IMAGE, docker_image)
    return docker_image


@pytest.mark.slow
class TestDockerBackend:
    def test_the_container_enforces_what_the_command_line_asks_for(
        self, docker_backend: str
    ) -> None:
        command = code_sandbox.docker_command(
            docker_backend, f"eval-sandbox-test-{uuid.uuid4().hex[:8]}"
        )
        completed = subprocess.run(
            command,
            input=_PROBE.encode(),
            capture_output=True,
            timeout=180,
            env={**os.environ, "EVAL_TEST_SECRET": "hunter2"},
        )
        assert completed.returncode == 0, completed.stderr.decode(errors="replace")
        report = json.loads(completed.stdout.decode().strip().splitlines()[-1])
        assert report["uid"] == 65534, "it must not run as root"
        assert report["write_root"] != "allowed", "the root filesystem must be read-only"
        assert report["write_etc"] != "allowed"
        assert report["write_tmp"] == "allowed", "the tmpfs is the one place to write"
        assert report["connect"] != "allowed", "there must be no network"
        assert report["interfaces"] == ["lo"]
        assert report["host_secret_visible"] is False
        assert set(report["effective_capabilities"]) == {"0"}, "all capabilities dropped"

    def test_pass_fail_and_timeout(self, docker_backend: str) -> None:
        assert code_sandbox.execute("assert 1 + 1 == 2\n", 10) == (True, "")
        passed, message = code_sandbox.execute("assert 1 + 1 == 3\n", 10)
        assert not passed
        assert "AssertionError" in message
        assert code_sandbox.execute("while True:\n    pass\n", 2) == (
            False,
            "Execution timed out after 2s",
        )

    def test_leaving_early_is_a_failure_in_the_container_too(self, docker_backend: str) -> None:
        passed, message = code_sandbox.execute("import sys\nsys.exit(0)\n", 10)
        assert passed is False
        assert "sys.exit(0)" in message

    def test_a_runaway_allocation_fails_the_program_not_the_host(self, docker_backend: str) -> None:
        passed, message = code_sandbox.execute("data = bytearray(3 * 1024**3)\n", 10)
        assert passed is False
        assert message

    def test_a_missing_image_is_the_sandbox_failing_not_the_model(
        self, monkeypatch: pytest.MonkeyPatch, docker_backend: str
    ) -> None:
        # Skip the probe (it would refuse first) to reach `docker run` itself and
        # see the status docker really uses when it cannot start the container.
        monkeypatch.setenv(code_sandbox.ENV_IMAGE, "ailin-eval-sandbox-test.invalid/none:0")
        monkeypatch.setattr(code_sandbox, "_docker_ready", lambda _image: (True, ""))
        with pytest.raises(SandboxUnavailableError, match="status 125"):
            code_sandbox.execute("pass\n", 5)
