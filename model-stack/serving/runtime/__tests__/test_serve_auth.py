# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""serve.py: bearer token on every route but /health, no /shutdown, CORS closed."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
from collections.abc import AsyncGenerator, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from serving.runtime import process_control, serve

TOKEN = "-".join(["serve", "test", "value"])


async def _fake_start(self: serve.VLLMEngine) -> None:
    self._ready = True


async def _fake_generate(self: serve.VLLMEngine, **_: Any) -> AsyncGenerator[dict[str, Any], None]:
    yield {
        "text": "hi",
        "delta": "hi",
        "finish_reason": "stop",
        "prompt_tokens": 1,
        "completion_tokens": 1,
        "finished": True,
    }


async def _fake_shutdown(self: serve.VLLMEngine) -> None:
    self._ready = False


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setattr(serve.VLLMEngine, "start", _fake_start)
    monkeypatch.setattr(serve.VLLMEngine, "generate", _fake_generate)
    monkeypatch.setattr(serve.VLLMEngine, "shutdown", _fake_shutdown)
    monkeypatch.setenv(serve.AUTH_TOKEN_ENV, TOKEN)
    monkeypatch.delenv(serve.ALLOWED_ORIGINS_ENV, raising=False)
    app = serve.create_app(serve.EngineConfig(model_path="/models/local-ckpt"))
    with TestClient(app) as c:
        yield c


CHAT = {"messages": [{"role": "user", "content": "hello"}], "max_tokens": 4}

PROTECTED = [
    ("get", "/ready", None),
    ("get", "/metrics", None),
    ("get", "/v1/models", None),
    ("post", "/v1/chat/completions", CHAT),
    ("post", "/v1/completions", {"prompt": "hello", "max_tokens": 4}),
    ("post", "/shutdown", None),
    ("get", "/does-not-exist", None),
]


def test_health_is_open(client: TestClient) -> None:
    assert client.get("/health").status_code == 200


@pytest.mark.parametrize(("method", "path", "body"), PROTECTED)
def test_every_other_route_needs_the_token(
    client: TestClient, method: str, path: str, body: dict[str, Any] | None
) -> None:
    for headers in (
        {},
        {"Authorization": "Bearer not-the-value"},
        {"Authorization": f"Basic {TOKEN}"},
    ):
        r = client.request(method.upper(), path, json=body, headers=headers)
        assert r.status_code == 401, (path, headers)


def test_token_opens_the_routes(client: TestClient) -> None:
    auth = {"Authorization": f"Bearer {TOKEN}"}
    assert client.get("/ready", headers=auth).status_code == 200
    assert client.get("/v1/models", headers=auth).status_code == 200
    r = client.post("/v1/chat/completions", json=CHAT, headers=auth)
    assert r.status_code == 200
    assert r.json()["choices"][0]["message"]["content"] == "hi"


def test_shutdown_route_is_gone(client: TestClient) -> None:
    auth = {"Authorization": f"Bearer {TOKEN}"}
    assert client.post("/shutdown", headers=auth).status_code in (404, 405)


def test_cors_closed_by_default(client: TestClient) -> None:
    r = client.options(
        "/v1/chat/completions",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
    )
    assert "access-control-allow-origin" not in {k.lower() for k in r.headers}


def test_refuses_to_start_without_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(serve.AUTH_TOKEN_ENV, raising=False)
    monkeypatch.delenv(serve.ALLOW_UNAUTHENTICATED_ENV, raising=False)
    with pytest.raises(RuntimeError, match="refusing to start"):
        serve.create_app(serve.EngineConfig(model_path="/models/local-ckpt"))


def test_explicit_opt_out_runs_open(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(serve.AUTH_TOKEN_ENV, raising=False)
    monkeypatch.setenv(serve.ALLOW_UNAUTHENTICATED_ENV, "true")
    assert serve.resolve_auth_token() == ""


def test_trust_remote_code_flag_needs_allowlist() -> None:
    with pytest.raises(SystemExit, match="refused"):
        serve._checked_trust_remote_code("some-org/some-model", True)  # noqa: SLF001
    assert serve._checked_trust_remote_code("some-org/some-model", False) is False  # noqa: SLF001


def test_default_bind_is_loopback(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "argv", ["serve.py", "--model-path", "/models/local-ckpt"])
    assert serve.parse_args().host == "127.0.0.1"


def test_stop_instance_signals_the_recorded_pid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(process_control.RUN_DIR_ENV, str(tmp_path))
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
    try:
        process_control.write_pid_file(process_control.pid_file_for_port(18001), proc.pid)
        assert process_control.stop_instance(18001) is True
        assert proc.wait(timeout=10) == -signal.SIGTERM
        assert not process_control.pid_file_for_port(18001).exists()
        assert process_control.stop_instance(18001) is False
    finally:
        if proc.poll() is None:
            proc.kill()


def test_stop_instance_without_pid_file_is_false(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(process_control.RUN_DIR_ENV, str(tmp_path))
    assert process_control.stop_instance(18002) is False
    assert os.listdir(tmp_path) == []
