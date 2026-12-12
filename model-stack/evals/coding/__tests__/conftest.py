# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""State the code sandbox tests must not share.

The backend and the image come from the environment, and the docker probe is
cached per image for the life of the process. A test that sets one or primes the
other must not decide what the next test sees.
"""

from __future__ import annotations

from collections.abc import Iterator

import pytest

from evals.coding import code_sandbox


@pytest.fixture(autouse=True)
def _isolated_sandbox_state(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.delenv(code_sandbox.ENV_BACKEND, raising=False)
    monkeypatch.delenv(code_sandbox.ENV_IMAGE, raising=False)
    code_sandbox.reset_for_tests()
    yield
    # A test may have replaced _docker_ready; put the real one back before
    # clearing its cache.
    monkeypatch.undo()
    code_sandbox.reset_for_tests()
