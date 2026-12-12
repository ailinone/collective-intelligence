# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Load policy for Hub artifacts: no remote code by default, revisions by SHA."""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from registry import hub_pins
from registry.hub_pins import (
    UnpinnedModelError,
    hub_load_kwargs,
    load_allowlist,
    resolve_revision,
)

MODEL_STACK = Path(__file__).resolve().parents[2]
SHA = "0123456789abcdef0123456789abcdef01234567"


@pytest.fixture
def empty_registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    monkeypatch.delenv(hub_pins.ALLOWLIST_ENV, raising=False)
    allow = tmp_path / "allow.txt"
    pins = tmp_path / "pins.yaml"
    allow.write_text("# none\n", encoding="utf-8")
    pins.write_text("revisions: {}\n", encoding="utf-8")
    return allow, pins


def test_local_checkpoint_loads_without_remote_code_or_revision(
    tmp_path: Path, empty_registry: tuple[Path, Path]
) -> None:
    allow, pins = empty_registry
    ckpt = tmp_path / "ckpt"
    ckpt.mkdir()
    assert hub_load_kwargs(str(ckpt), allowlist_path=allow, pins_path=pins) == {
        "trust_remote_code": False
    }


def test_unpinned_hub_id_is_refused(empty_registry: tuple[Path, Path]) -> None:
    allow, pins = empty_registry
    with pytest.raises(UnpinnedModelError, match="no pinned revision"):
        hub_load_kwargs("some-org/some-model", allowlist_path=allow, pins_path=pins)


@pytest.mark.parametrize("ref", ["main", "v1.0", "0123abc", SHA[:-1] + "Z"])
def test_moving_or_short_revision_is_refused(ref: str, empty_registry: tuple[Path, Path]) -> None:
    _, pins = empty_registry
    with pytest.raises(UnpinnedModelError):
        resolve_revision("some-org/some-model", ref, pins_path=pins)


def test_explicit_sha_is_used(empty_registry: tuple[Path, Path]) -> None:
    allow, pins = empty_registry
    kwargs = hub_load_kwargs(
        "some-org/some-model", SHA.upper(), allowlist_path=allow, pins_path=pins
    )
    assert kwargs == {"trust_remote_code": False, "revision": SHA}


def test_pinned_sha_is_used(tmp_path: Path, empty_registry: tuple[Path, Path]) -> None:
    allow, _ = empty_registry
    pins = tmp_path / "pinned.yaml"
    pins.write_text(f"revisions:\n  some-org/some-model: {SHA}\n", encoding="utf-8")
    assert (
        hub_load_kwargs("some-org/some-model", allowlist_path=allow, pins_path=pins)["revision"]
        == SHA
    )


def test_bad_pin_file_entry_fails_loudly(tmp_path: Path) -> None:
    pins = tmp_path / "bad.yaml"
    pins.write_text("revisions:\n  some-org/some-model: main\n", encoding="utf-8")
    with pytest.raises(ValueError, match="40-hex"):
        hub_pins.load_revision_pins(pins)


def test_remote_code_only_for_allowlisted_model(
    tmp_path: Path, empty_registry: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    _, pins = empty_registry
    allow = tmp_path / "allow2.txt"
    allow.write_text(
        "reviewed-org/reviewed-model  # reviewed at the pinned SHA\n", encoding="utf-8"
    )
    assert hub_load_kwargs(
        "reviewed-org/reviewed-model", SHA, allowlist_path=allow, pins_path=pins
    )["trust_remote_code"]
    assert not hub_load_kwargs("other-org/other-model", SHA, allowlist_path=allow, pins_path=pins)[
        "trust_remote_code"
    ]
    monkeypatch.setenv(hub_pins.ALLOWLIST_ENV, "other-org/other-model")
    assert "other-org/other-model" in load_allowlist(allow)


def test_shipped_registry_files_are_empty_and_valid() -> None:
    assert load_allowlist() == frozenset()
    assert hub_pins.load_revision_pins() == {}


# ---------------------------------------------------------------------------
# Repository guard: every from_pretrained call goes through hub_load_kwargs and
# nothing hard-codes trust_remote_code=True.
# ---------------------------------------------------------------------------


def _production_sources() -> list[Path]:
    out: list[Path] = []
    for path in MODEL_STACK.rglob("*.py"):
        rel = path.relative_to(MODEL_STACK)
        if "__tests__" in rel.parts or rel.parts[0] in {"smoke-run", ".venv"}:
            continue
        out.append(path)
    return out


def _from_pretrained_calls(tree: ast.AST) -> list[ast.Call]:
    return [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "from_pretrained"
    ]


def test_no_hard_coded_trust_remote_code_true() -> None:
    offenders: list[str] = []
    for path in _production_sources():
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (
                isinstance(node, ast.keyword)
                and node.arg == "trust_remote_code"
                and isinstance(node.value, ast.Constant)
                and node.value.value is True
            ):
                offenders.append(f"{path.relative_to(MODEL_STACK)}:{node.value.lineno}")
    assert offenders == []


def test_every_from_pretrained_uses_hub_load_kwargs() -> None:
    offenders: list[str] = []
    calls = 0
    for path in _production_sources():
        for call in _from_pretrained_calls(ast.parse(path.read_text(encoding="utf-8"))):
            calls += 1
            spread = [
                kw.value
                for kw in call.keywords
                if kw.arg is None
                and isinstance(kw.value, ast.Call)
                and isinstance(kw.value.func, ast.Name)
                and kw.value.func.id == "hub_load_kwargs"
            ]
            if not spread:
                offenders.append(f"{path.relative_to(MODEL_STACK)}:{call.lineno}")
    assert calls >= 30, "the guard must actually see the loaders"
    assert offenders == []
