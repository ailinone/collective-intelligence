# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""End-to-end oracle flow tests: golden generation, fail-loud parity, tampering.

These prove the operational contract of K3-TR-01:

- generation is byte-deterministic (two runs write identical fixtures);
- parity against the committed goldens passes within budget;
- a missing fixture fails loud (never a silent pass);
- a tampered golden fails with a tier-classified diff;
- ``--update-golden`` regenerates explicitly.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import numpy as np
import pytest
from click.testing import CliRunner, Result

pytest.importorskip("safetensors")

from evals.numerical_parity.oracle_runner import main as oracle_main  # noqa: E402
from evals.numerical_parity.oracle_runner import tensor_sha256  # noqa: E402
from evals.numerical_parity.parity_check import main as parity_main  # noqa: E402

SMOKE_CHECKPOINT = Path(__file__).resolve().parents[3] / "smoke-run" / "checkpoint"
FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


def _combined(result: Result) -> str:
    out = result.output or ""
    try:
        err = result.stderr or ""
    except ValueError:  # stderr not captured separately
        err = ""
    return out + err


class TestGoldenGeneration:
    def test_generate_into_tmp_dir(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            oracle_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--dtypes",
                "float32",
                "--backend",
                "numpy",
                "--fixtures-dir",
                str(tmp_path),
                "--report",
                str(tmp_path / "parity_report.json"),
                "--write-golden",
            ],
        )
        assert result.exit_code == 0, _combined(result)
        fixture = tmp_path / "golden_float32.json"
        assert fixture.is_file()
        doc = json.loads(fixture.read_text(encoding="utf-8"))
        assert doc["kind"] == "golden-fixture"
        assert doc["dtype"] == "float32"
        assert len(doc["cases"]) >= 5
        assert doc["ops"], "numpy backend must record the per-op trail"

    def test_generation_is_byte_deterministic(self, tmp_path: Path) -> None:
        """Two full generations must produce identical fixture bytes."""
        dirs = [tmp_path / "a", tmp_path / "b"]
        for d in dirs:
            result = CliRunner().invoke(
                oracle_main,
                [
                    "--checkpoint",
                    str(SMOKE_CHECKPOINT),
                    "--dtypes",
                    "float32",
                    "--backend",
                    "numpy",
                    "--fixtures-dir",
                    str(d),
                    "--report",
                    str(d / "report.json"),
                    "--write-golden",
                ],
            )
            assert result.exit_code == 0, _combined(result)
        left = (dirs[0] / "golden_float32.json").read_bytes()
        right = (dirs[1] / "golden_float32.json").read_bytes()
        assert left == right

    def test_no_write_flag_leaves_fixture_missing_failure(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            oracle_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--dtypes",
                "float32",
                "--backend",
                "numpy",
                "--fixtures-dir",
                str(tmp_path),
                "--report",
                str(tmp_path / "report.json"),
            ],
        )
        assert result.exit_code == 1  # refuse to "pass" without an oracle
        assert "missing" in _combined(result).lower()


class TestParityCheck:
    def test_committed_goldens_pass(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--backend",
                "numpy",
                "--fixtures-dir",
                str(FIXTURES),
                "--report",
                str(tmp_path / "parity_check.json"),
            ],
        )
        assert result.exit_code == 0, _combined(result)
        report = json.loads((tmp_path / "parity_check.json").read_text(encoding="utf-8"))
        assert report["passed"] is True
        for dtype in ("float32", "float16", "bfloat16"):
            assert report["dtypes"][dtype]["checkpoint"]["passed"] is True
            assert report["dtypes"][dtype]["checkpoint"]["determinism"] == "bitwise"

    def test_missing_golden_fails_loud(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--backend",
                "numpy",
                "--dtypes",
                "float32",
                "--fixtures-dir",
                str(tmp_path),  # empty dir
                "--report",
                str(tmp_path / "report.json"),
            ],
        )
        assert result.exit_code == 1
        combined = _combined(result)
        assert "GOLDEN MISSING" in combined or "missing" in combined.lower()
        assert "--update-golden" in combined

    def test_tampered_golden_fails_with_classified_diff(self, tmp_path: Path) -> None:
        fixtures = tmp_path / "fixtures"
        fixtures.mkdir()
        doc = json.loads((FIXTURES / "golden_float32.json").read_text(encoding="utf-8"))
        logits = doc["cases"]["uniform_l4"]["logits"]
        arr = np.asarray(logits["values"], dtype=np.float32)
        arr[0][0] += 1.0  # far beyond any budget
        logits["values"] = arr.tolist()
        # keep the fixture internally consistent so the *numeric* gate fires
        # (tampering without fixing the sha hits the corruption gate first,
        # which is covered by its own test below)
        logits["sha256"] = tensor_sha256(arr)
        (fixtures / "golden_float32.json").write_text(json.dumps(doc), encoding="utf-8")

        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--backend",
                "numpy",
                "--dtypes",
                "float32",
                "--fixtures-dir",
                str(fixtures),
                "--report",
                str(tmp_path / "report.json"),
            ],
        )
        assert result.exit_code == 1
        assert "out of budget" in _combined(result)
        report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
        assert report["passed"] is False
        assert report["dtypes"]["float32"]["checkpoint"]["passed"] is False

    def test_corrupt_golden_sha_fails_loud(self, tmp_path: Path) -> None:
        fixtures = tmp_path / "fixtures"
        fixtures.mkdir()
        doc = json.loads((FIXTURES / "golden_float32.json").read_text(encoding="utf-8"))
        doc["cases"]["uniform_l4"]["logits"]["sha256"] = "0" * 64
        (fixtures / "golden_float32.json").write_text(json.dumps(doc), encoding="utf-8")

        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--backend",
                "numpy",
                "--dtypes",
                "float32",
                "--fixtures-dir",
                str(fixtures),
                "--report",
                str(tmp_path / "report.json"),
            ],
        )
        assert result.exit_code == 1
        assert "sha256 mismatch" in _combined(result)

    def test_update_golden_regenerates(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--backend",
                "numpy",
                "--dtypes",
                "float32",
                "--fixtures-dir",
                str(tmp_path),
                "--report",
                str(tmp_path / "report.json"),
                "--update-golden",
            ],
        )
        assert result.exit_code == 0, _combined(result)
        assert (tmp_path / "golden_float32.json").is_file()

    def test_second_checkpoint_against_same_goldens(self, tmp_path: Path) -> None:
        """A copy of the smoke checkpoint must also pass (byte-identical)."""
        copy_dir = tmp_path / "checkpoint-copy"
        shutil.copytree(SMOKE_CHECKPOINT, copy_dir)
        result = CliRunner().invoke(
            parity_main,
            [
                "--checkpoint",
                str(SMOKE_CHECKPOINT),
                "--checkpoint-b",
                str(copy_dir),
                "--backend",
                "numpy",
                "--dtypes",
                "float32",
                "--fixtures-dir",
                str(FIXTURES),
                "--report",
                str(tmp_path / "report.json"),
            ],
        )
        assert result.exit_code == 0, _combined(result)
        report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
        assert report["dtypes"]["float32"]["checkpoint_b"]["passed"] is True
