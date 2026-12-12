# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Execution of model-generated code for the coding evals (audit P1-5).

HumanEval scores a completion by running it, and the completion is whatever the
model under evaluation wrote. The suite used to do that with
`subprocess.run([sys.executable, file])`: the code inherited the whole
environment of the eval process (on the CI runner, every variable the job
sees), the runner's working directory, the network and the disk, and was bound
by a timeout and nothing else, while the module docstring called it sandboxed.

Two backends, chosen by EVAL_CODE_SANDBOX (default `auto`):

docker      The isolation boundary. One throwaway container per execution:
            no network, read-only root filesystem, all capabilities dropped,
            no new privileges, non-root user, memory, CPU and process limits,
            and no volume from the host (the program travels on stdin). The
            wall clock is enforced inside the container and again from outside.
subprocess  A hardened child process for machines without docker: scrubbed
            environment, private working directory that is removed afterwards,
            POSIX resource limits (CPU, memory, file size, open files), the
            whole process group killed on timeout, and a guard that blocks the
            obvious ways for a completion to do damage (`os.system`, spawning
            processes, removing or moving files, opening sockets, `os._exit`).
            The guard stops accidents and naive misbehavior; it is NOT a
            security boundary, because code running in the same interpreter
            can undo it.

Either way a program passes only by reaching its end. `sys.exit(0)` before the
tests run is a failure, not a pass.

`auto` uses docker when it is usable. Without docker it fails closed
(SandboxUnavailableError), except inside a pytest run, where it falls back to
`subprocess` with a warning. Running generated code in the subprocess backend
otherwise takes an explicit `EVAL_CODE_SANDBOX=subprocess`. `docker` never
falls back: if the container cannot be provided the run fails. The CI gate asks
for `docker`.

A sandbox that cannot run is not a failed test. Infrastructure problems (no
docker, a docker status that is not the program's, a child the parent had to
kill before it ever started the program) raise SandboxUnavailableError, which the
eval runner records as a failed suite, instead of being scored as a completion
that did not pass.
"""

from __future__ import annotations

import contextlib
import functools
import logging
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import IO, Any

logger = logging.getLogger("code_sandbox")

ENV_BACKEND = "EVAL_CODE_SANDBOX"
ENV_IMAGE = "EVAL_CODE_SANDBOX_IMAGE"
BACKENDS = ("auto", "docker", "subprocess")
DEFAULT_IMAGE = "python:3.11-slim"

DEFAULT_TIMEOUT_S = 10
MEMORY_MB = 1024
PIDS_LIMIT = 64

# Bytes kept from each output stream. The rest is read and discarded, so a
# completion that prints without end cannot grow the parent's memory.
OUTPUT_CAP = 4096
# Characters of output returned with a failure (the old behavior).
MESSAGE_CAP = 500

# Exit status the child chooses for "my own wall clock expired". Docker reports
# its own failures as 125 (daemon), 126 (cannot invoke) and 127 (not found); the
# child never exits with any of them (it normalizes to 0, 1 or 124), so those
# three always mean the sandbox, not the code.
_EXIT_TIMEOUT = 124
_DOCKER_INFRA_EXITS = frozenset({125, 126, 127})

# The first line the child writes to stderr (see _main in the bootstrap). A child
# the parent had to kill without ever seeing it never ran the program: that is
# the sandbox failing (docker stalled, the machine overloaded), not the code
# timing out.
_STARTED_TEXT = "[eval-sandbox:started]"

# Backstop beyond the child's own alarm: python start-up, then docker start-up
# and tear-down, which the code's timeout must not pay for.
_SUBPROCESS_GRACE_S = 3
_DOCKER_GRACE_S = 20


class SandboxUnavailableError(RuntimeError):
    """The isolation that was asked for cannot be provided. Not a failed test."""


# ---------------------------------------------------------------------------
# What runs inside the child
# ---------------------------------------------------------------------------

# Sent to `python -I -B -` on stdin together with the program as a literal, so
# neither backend needs a file or a shell argument for it. Plain Python 3,
# stdlib only, no f-strings or syntax newer than 3.8: it runs under whatever
# interpreter the backend has.
_BOOTSTRAP = r"""
import os
import sys

# The real os._exit, kept for this script: the guard below takes it away from
# `os`, so the program cannot end the run early with a success status.
_exit = os._exit


def _limit(timeout_s, memory_bytes):
    try:
        import resource
    except ImportError:
        return
    for name, value in (
        ("RLIMIT_CPU", timeout_s + 2),
        ("RLIMIT_AS", memory_bytes),
        ("RLIMIT_FSIZE", 1 << 20),
        ("RLIMIT_NOFILE", 64),
        ("RLIMIT_CORE", 0),
    ):
        which = getattr(resource, name, None)
        if which is None:
            continue
        try:
            resource.setrlimit(which, (value, value))
        except (ValueError, OSError):
            pass


def _alarm(timeout_s):
    import signal

    if not hasattr(signal, "SIGALRM"):
        return

    def _expired(*_args):
        _exit(124)

    signal.signal(signal.SIGALRM, _expired)
    signal.alarm(timeout_s)


def _guard():
    import shutil
    import socket
    import subprocess

    def _blocked(*_args, **_kwargs):
        raise PermissionError("blocked by the eval sandbox")

    for name in (
        "_exit", "system", "popen", "kill", "killpg", "fork", "forkpty",
        "execl", "execle", "execlp", "execlpe", "execv", "execve", "execvp", "execvpe",
        "spawnl", "spawnle", "spawnlp", "spawnlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe",
        "posix_spawn", "posix_spawnp",
        "remove", "unlink", "rmdir", "removedirs", "rename", "renames", "replace", "truncate",
        "chmod", "chown", "lchown", "fchmod", "fchown", "chroot",
        "setuid", "setgid", "setreuid", "setregid",
    ):
        if hasattr(os, name):
            setattr(os, name, _blocked)
    shutil.rmtree = shutil.move = shutil.chown = _blocked
    subprocess.Popen = _blocked
    for name in (
        "socket", "create_connection", "getaddrinfo",
        "gethostbyname", "gethostbyname_ex", "gethostbyaddr",
    ):
        setattr(socket, name, _blocked)


def _main(program, timeout_s, memory_bytes, started):
    # The parent decodes utf-8 and reads "\n": a Windows console codepage would
    # turn a print of a non-ASCII character into an error of the program, and
    # its newline translation would put "\r" in every message.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace", newline="\n")
        except Exception:
            pass
    # First sign of life, before anything the program can do: if the parent has
    # to give up on this process without having seen it, the program never ran.
    try:
        sys.stderr.write(started + "\n")
        sys.stderr.flush()
    except Exception:
        pass
    _limit(timeout_s, memory_bytes)
    _alarm(timeout_s)
    _guard()
    code = 0
    try:
        exec(compile(program, "<generated>", "exec"), {"__name__": "__main__"})
    except SystemExit as exc:
        # Reaching the end is what passes, not leaving: a completion that calls
        # sys.exit(0) before its tests run would otherwise score as a pass.
        sys.stderr.write("the program called sys.exit(%r) instead of finishing\n" % (exc.code,))
        code = 1
    except BaseException:
        import traceback

        traceback.print_exc()
        code = 1
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    _exit(code)
"""


def build_script(program: str, timeout: int, memory_mb: int = MEMORY_MB) -> str:
    """The script the child interpreter reads on stdin: bootstrap plus the program.

    The program is embedded with `ascii()`, a plain ASCII string literal, so no
    quoting, newline or encoding of the code can leak into the script around it.
    """
    memory_bytes = int(memory_mb) * 1024 * 1024
    return (
        f"{_BOOTSTRAP}\n"
        f"_main({ascii(program)}, {int(timeout)}, {memory_bytes}, {ascii(_STARTED_TEXT)})\n"
    )


# ---------------------------------------------------------------------------
# Choosing a backend
# ---------------------------------------------------------------------------

_warned: set[str] = set()


def backend_preference() -> str:
    raw = (os.environ.get(ENV_BACKEND) or "auto").strip().lower()
    if raw not in BACKENDS:
        raise SandboxUnavailableError(f"{ENV_BACKEND}={raw!r} is not one of: {', '.join(BACKENDS)}")
    return raw


def sandbox_image() -> str:
    return (os.environ.get(ENV_IMAGE) or DEFAULT_IMAGE).strip()


@functools.lru_cache(maxsize=4)
def _docker_ready(image: str) -> tuple[bool, str]:
    """Whether `docker run` of `image` can work here, and if not, why."""
    if shutil.which("docker") is None:
        return False, "the docker CLI is not on PATH"
    try:
        info = subprocess.run(
            ["docker", "info", "--format", "{{.ServerVersion}}"],
            capture_output=True,
            text=True,
            timeout=20,
        )
        if info.returncode != 0:
            detail = (info.stderr or info.stdout).strip()[:200]
            return False, f"the docker daemon is not reachable: {detail}"
        present = subprocess.run(
            ["docker", "image", "inspect", image], capture_output=True, text=True, timeout=30
        )
        if present.returncode != 0:
            pulled = subprocess.run(
                ["docker", "pull", image], capture_output=True, text=True, timeout=900
            )
            if pulled.returncode != 0:
                detail = (pulled.stderr or pulled.stdout).strip()[:200]
                return False, f"image {image} is not present and could not be pulled: {detail}"
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, f"docker did not answer: {exc}"
    return True, ""


def _is_test_environment() -> bool:
    """Whether this process is running under pytest (it sets PYTEST_CURRENT_TEST)."""
    return bool(os.environ.get("PYTEST_CURRENT_TEST"))


def resolve_backend() -> str:
    """`docker` or `subprocess`.

    Raises SandboxUnavailableError when `docker` was required, and when `auto`
    finds no usable docker outside a test run: generated code then never falls
    back to the host unless `subprocess` was chosen explicitly.
    """
    preference = backend_preference()
    if preference == "subprocess":
        return "subprocess"
    ready, why = _docker_ready(sandbox_image())
    if ready:
        return "docker"
    if preference == "docker":
        raise SandboxUnavailableError(f"{ENV_BACKEND}=docker but {why}")
    if not _is_test_environment():
        raise SandboxUnavailableError(
            f"{ENV_BACKEND}=auto but {why}; refusing to run generated code on the host. "
            f"Make docker usable, or set {ENV_BACKEND}=subprocess to accept the hardened "
            "subprocess backend, which is not an isolation boundary."
        )
    if why not in _warned:
        _warned.add(why)
        logger.warning(
            "Docker sandbox unavailable (%s): running generated code in the hardened "
            "subprocess backend, which is not an isolation boundary.",
            why,
        )
    return "subprocess"


def describe() -> dict[str, Any]:
    """The isolation in force, for the eval report. Raises like resolve_backend()."""
    if resolve_backend() == "docker":
        return {
            "backend": "docker",
            "isolation_boundary": True,
            "image": sandbox_image(),
            "network": "none",
            "root_filesystem": "read-only",
            "capabilities": "all dropped",
            "memory_mb": MEMORY_MB,
            "pids_limit": PIDS_LIMIT,
        }
    return {
        "backend": "subprocess",
        "isolation_boundary": False,
        "network": "socket guard (best effort)",
        "limits": "posix resource limits" if sys.platform != "win32" else "wall clock only",
        "memory_mb": MEMORY_MB,
    }


def prepare() -> dict[str, Any]:
    """Fail now, before any model call, if the required isolation is not there."""
    chosen = describe()
    logger.info("Code execution sandbox: %s", chosen)
    return chosen


# ---------------------------------------------------------------------------
# Running one program
# ---------------------------------------------------------------------------


@dataclass
class _Outcome:
    code: int | None  # None: the parent's backstop killed it
    out: bytes
    err: bytes
    started: bool  # the child's first line arrived, so the program got to run


def _pump(stream: IO[bytes] | None, sink: bytearray) -> None:
    """Read a stream to its end, keeping only the first OUTPUT_CAP bytes."""
    if stream is None:
        return
    fd = stream.fileno()
    try:
        while True:
            chunk = os.read(fd, 4096)
            if not chunk:
                return
            room = OUTPUT_CAP - len(sink)
            if room > 0:
                sink.extend(chunk[:room])
    except OSError:
        return


def _feed(stream: IO[bytes] | None, data: bytes) -> None:
    """Write `data` to the child's stdin and close it, quietly if the child is gone."""
    if stream is None:
        return
    try:
        stream.write(data)
    except OSError:
        pass  # the child ended before it read everything; its exit status says why
    finally:
        with contextlib.suppress(OSError):
            stream.close()


def _finish(
    proc: subprocess.Popen[bytes], script: str, hard_timeout: float, kill: Callable[[], None]
) -> _Outcome:
    out, err = bytearray(), bytearray()
    threads = [
        threading.Thread(target=_pump, args=(proc.stdout, out), daemon=True),
        threading.Thread(target=_pump, args=(proc.stderr, err), daemon=True),
        # Off the calling thread: a child that never reads (a stalled `docker
        # run`) blocks a write larger than the pipe buffer, and the wall-clock
        # backstop below has to start counting whatever the child does.
        threading.Thread(target=_feed, args=(proc.stdin, script.encode("utf-8")), daemon=True),
    ]
    for thread in threads:
        thread.start()
    code: int | None
    try:
        code = proc.wait(timeout=hard_timeout)
    except subprocess.TimeoutExpired:
        kill()
        proc.wait()
        code = None
    for thread in threads:
        thread.join(timeout=5)
    stderr = bytes(err)
    started = stderr.startswith(_STARTED_TEXT.encode())
    if started:
        stderr = stderr[len(_STARTED_TEXT) :]
        # The child writes "\n"; tolerate "\r\n" in case its newline setting did not take.
        stderr = stderr[2:] if stderr.startswith(b"\r\n") else stderr.removeprefix(b"\n")
    return _Outcome(code, bytes(out), stderr, started)


def _verdict(outcome: _Outcome, timeout: int) -> tuple[bool, str]:
    if outcome.code is None and not outcome.started:
        raise SandboxUnavailableError(
            "the sandbox never started the program before the wall-clock backstop "
            "(a stalled docker daemon or an overloaded machine)"
        )
    text = (outcome.err or outcome.out).decode("utf-8", errors="replace")[:MESSAGE_CAP]
    if outcome.code == 0:
        return True, ""
    if outcome.code is None or outcome.code == _EXIT_TIMEOUT:
        return False, f"Execution timed out after {timeout}s"
    if outcome.code < 0:
        return False, f"Terminated by signal {-outcome.code}" + (f": {text}" if text else "")
    return False, text or f"Exited with status {outcome.code}"


def _docker_verdict(outcome: _Outcome, timeout: int) -> tuple[bool, str]:
    """Like _verdict, but docker's own failure statuses mean the sandbox, not the code."""
    if outcome.code in _DOCKER_INFRA_EXITS:
        detail = (outcome.err or outcome.out).decode("utf-8", errors="replace")[:MESSAGE_CAP]
        raise SandboxUnavailableError(f"docker run failed with status {outcome.code}: {detail}")
    return _verdict(outcome, timeout)


def _scrubbed_env() -> dict[str, str]:
    """The environment of the child: nothing from the eval process but what python needs."""
    if sys.platform == "win32":
        keep = ("SYSTEMROOT", "SystemRoot", "PATH", "TEMP", "TMP")
        return {name: os.environ[name] for name in keep if os.environ.get(name)}
    # No PYTHON* variables: the child runs with -I, which ignores them.
    return {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}


def _kill_process_tree(proc: subprocess.Popen[bytes]) -> None:
    if sys.platform == "win32":
        proc.kill()
        return
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.killpg(proc.pid, signal.SIGKILL)  # start_new_session made pgid == pid


def _run_subprocess(program: str, timeout: int) -> tuple[bool, str]:
    script = build_script(program, timeout)
    with tempfile.TemporaryDirectory(prefix="eval-sandbox-") as workdir:
        try:
            proc = subprocess.Popen(
                [sys.executable, "-I", "-B", "-"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=workdir,
                env=_scrubbed_env(),
                start_new_session=sys.platform != "win32",
            )
        except OSError as exc:
            raise SandboxUnavailableError(f"cannot start the sandbox process: {exc}") from exc
        outcome = _finish(
            proc, script, timeout + _SUBPROCESS_GRACE_S, lambda: _kill_process_tree(proc)
        )
    return _verdict(outcome, timeout)


def docker_command(image: str, name: str, memory_mb: int = MEMORY_MB) -> list[str]:
    """The `docker run` line for one execution.

    No `-v`, `--mount`, `--device`, `--privileged`, host network or `-e`, on
    purpose: the program arrives on stdin and the container sees nothing of the
    host, its environment included.
    """
    return [
        "docker", "run", "--rm", "-i",
        "--name", name,
        "--network", "none",
        "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
        "--memory", f"{memory_mb}m",
        "--memory-swap", f"{memory_mb}m",
        "--cpus", "1",
        "--pids-limit", str(PIDS_LIMIT),
        "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges",
        "--user", "65534:65534",
        "--ulimit", "nofile=64:64",
        "--ulimit", "core=0",
        "-w", "/tmp",
        image,
        "python", "-I", "-B", "-",
    ]  # fmt: skip


def _run_docker(program: str, timeout: int) -> tuple[bool, str]:
    name = f"eval-sandbox-{uuid.uuid4().hex[:12]}"
    script = build_script(program, timeout)
    try:
        proc = subprocess.Popen(
            docker_command(sandbox_image(), name),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as exc:
        raise SandboxUnavailableError(f"cannot start docker: {exc}") from exc

    def kill() -> None:
        # Killing the CLI does not stop the container.
        with contextlib.suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=30)
        proc.kill()

    outcome = _finish(proc, script, timeout + _DOCKER_GRACE_S, kill)
    return _docker_verdict(outcome, timeout)


def execute(program: str, timeout: int = DEFAULT_TIMEOUT_S) -> tuple[bool, str]:
    """Run `program` in the sandbox. Returns (passed, message).

    `passed` is True when the program ran to its end. A program that raised,
    called sys.exit() (whatever the status), ran out of time or memory is
    (False, reason). A sandbox that could not run raises SandboxUnavailableError.
    """
    if resolve_backend() == "docker":
        return _run_docker(program, timeout)
    return _run_subprocess(program, timeout)


def reset_for_tests() -> None:
    _docker_ready.cache_clear()
    _warned.clear()
