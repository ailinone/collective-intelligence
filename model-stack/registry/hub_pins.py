# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Load arguments for Hugging Face artifacts: no remote code, revisions by SHA.

Every ``from_pretrained`` call in the model-stack takes its
``trust_remote_code`` and ``revision`` from :func:`hub_load_kwargs`, so the
two policies live in one place:

* ``trust_remote_code`` is ``False`` unless the model id is on the allowlist
  (``registry/trust_remote_code_allowlist.txt`` or the comma-separated
  ``MODEL_STACK_TRUST_REMOTE_CODE_ALLOWLIST``). A model that needs its own
  Python code runs that code on the training runner, so it is a reviewed,
  explicit decision per model.
* A Hub id must resolve to a full 40-character commit SHA: passed explicitly,
  or pinned in ``registry/hub_revisions.yaml``. Branch and tag names are
  refused because they move. Local checkpoint directories need no revision.

Stdlib and PyYAML only, so linting and the unit tests run without torch.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

import yaml

_REGISTRY_DIR = Path(__file__).resolve().parent
DEFAULT_ALLOWLIST_PATH = _REGISTRY_DIR / "trust_remote_code_allowlist.txt"
DEFAULT_REVISIONS_PATH = _REGISTRY_DIR / "hub_revisions.yaml"
ALLOWLIST_ENV = "MODEL_STACK_TRUST_REMOTE_CODE_ALLOWLIST"

_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_HUB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)?$")


class UnpinnedModelError(ValueError):
    """A Hub model was requested without a commit SHA."""


def is_local_reference(model_ref: str | os.PathLike[str]) -> bool:
    """True for a filesystem path (existing, or written as a path)."""
    ref = str(model_ref)
    if ref.startswith(("/", "./", "../", "~")) or os.sep in ref.replace("/", "", 1):
        return True
    return Path(ref).expanduser().exists()


def load_allowlist(path: Path = DEFAULT_ALLOWLIST_PATH) -> frozenset[str]:
    entries: set[str] = set()
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            item = line.split("#", 1)[0].strip()
            if item:
                entries.add(item)
    for item in os.environ.get(ALLOWLIST_ENV, "").split(","):
        if item.strip():
            entries.add(item.strip())
    return frozenset(entries)


def load_revision_pins(path: Path = DEFAULT_REVISIONS_PATH) -> dict[str, str]:
    if not path.exists():
        return {}
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    pins = raw.get("revisions", {}) if isinstance(raw, dict) else {}
    if not isinstance(pins, dict):
        raise ValueError(f"{path}: 'revisions' must be a mapping of model id to SHA")
    out: dict[str, str] = {}
    for model_id, sha in pins.items():
        value = str(sha).strip().lower()
        if not _SHA_RE.match(value):
            raise ValueError(f"{path}: revision for {model_id!r} is not a 40-hex commit SHA")
        out[str(model_id)] = value
    return out


def resolve_revision(
    model_ref: str | os.PathLike[str],
    revision: str | None = None,
    *,
    pins_path: Path = DEFAULT_REVISIONS_PATH,
) -> str | None:
    """Commit SHA to load ``model_ref`` at, or None for a local directory."""
    ref = str(model_ref)
    if is_local_reference(ref):
        return None
    if not _HUB_ID_RE.match(ref):
        raise UnpinnedModelError(f"{ref!r} is neither a local path nor a Hub model id")
    candidate = (revision or "").strip().lower() or load_revision_pins(pins_path).get(ref)
    if not candidate:
        raise UnpinnedModelError(
            f"Hub model {ref!r} has no pinned revision: pass a 40-hex commit SHA or add it "
            f"to {pins_path.name}"
        )
    if not _SHA_RE.match(candidate):
        raise UnpinnedModelError(
            f"revision {candidate!r} for {ref!r} is not a commit SHA (branches and tags move)"
        )
    return candidate


def trust_remote_code_for(
    model_ref: str | os.PathLike[str], *, allowlist_path: Path = DEFAULT_ALLOWLIST_PATH
) -> bool:
    return str(model_ref) in load_allowlist(allowlist_path)


def hub_load_kwargs(
    model_ref: str | os.PathLike[str],
    revision: str | None = None,
    *,
    allowlist_path: Path = DEFAULT_ALLOWLIST_PATH,
    pins_path: Path = DEFAULT_REVISIONS_PATH,
) -> dict[str, Any]:
    """``trust_remote_code`` and ``revision`` kwargs for ``from_pretrained``."""
    kwargs: dict[str, Any] = {
        "trust_remote_code": trust_remote_code_for(model_ref, allowlist_path=allowlist_path)
    }
    resolved = resolve_revision(model_ref, revision, pins_path=pins_path)
    if resolved is not None:
        kwargs["revision"] = resolved
    return kwargs
