# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Start and stop serve.py instances without an HTTP shutdown route.

serve.py used to expose an unauthenticated ``POST /shutdown``. Deploy and
rollback now pass ``--pid-file`` when they start an instance and stop it with
SIGTERM read from that file, so stopping a server needs access to the host,
not just to its port. Stdlib only.
"""

from __future__ import annotations

import contextlib
import os
import signal
from pathlib import Path

RUN_DIR_ENV = "SERVING_RUN_DIR"


def run_dir() -> Path:
    return Path(os.environ.get(RUN_DIR_ENV, ".serving-run"))


def pid_file_for_port(port: int) -> Path:
    return run_dir() / f"serve-{int(port)}.pid"


def write_pid_file(path: str | os.PathLike[str], pid: int | None = None) -> Path:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(f"{os.getpid() if pid is None else pid}\n", encoding="utf-8")
    return target


def read_pid(path: str | os.PathLike[str]) -> int | None:
    try:
        raw = Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return int(raw) if raw.isdigit() and int(raw) > 1 else None


def stop_instance(port: int, sig: int = signal.SIGTERM) -> bool:
    """Send ``sig`` to the instance recorded for ``port``. True if delivered."""
    path = pid_file_for_port(port)
    pid = read_pid(path)
    if pid is None:
        return False
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        with contextlib.suppress(OSError):
            path.unlink()
        return False
    with contextlib.suppress(OSError):
        path.unlink()
    return True
