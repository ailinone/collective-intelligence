# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""The pre-training launcher does not train on data it cannot use (audit P1-3).

`PreTokenizedDataset` used to fall back to random token ids, with a log warning,
when the data path did not exist or the dataset failed to load (the broad
`except Exception` swallowed the reason). It loaded `.npy` shards, logged that it
had, and then never read them: `__iter__` yielded random tokens whenever there
was no HuggingFace dataset. The validation set fell back the same way. A run
with a typo in `train_path` therefore trained, and checkpointed, on noise.

These tests pin the replacement: missing or unreadable data is a
PretrainDataError that says why, random tokens exist only behind an explicit
opt-in, and a run that used them says so in every checkpoint, in the W&B config
and in the resume guard.
"""

from __future__ import annotations

import importlib
import itertools
import json
import logging
import re
import signal
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import numpy as np
import pytest
import torch
from click.testing import CliRunner

REPO_CONFIG = Path(__file__).resolve().parents[1] / "configs" / "pretrain_1b.yaml"


@pytest.fixture(scope="module")
def launcher() -> Iterator[ModuleType]:
    """pretraining.launcher.train, imported without keeping its signal handlers.

    The module installs SIGINT and SIGTERM handlers when it is imported; left in
    place they would swallow Ctrl-C for the rest of the test session.
    """
    saved = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        module = importlib.import_module("pretraining.launcher.train")
    finally:
        for sig, handler in saved.items():
            if handler is not None:
                signal.signal(sig, handler)
    yield module


@pytest.fixture(scope="module")
def hf() -> Any:
    module = pytest.importorskip("datasets")
    if not hasattr(module, "Dataset"):
        pytest.skip("the HuggingFace `datasets` is not installed (the local datasets/ shadows it)")
    return module


def _save(hf: Any, path: Path, rows: list[list[int]]) -> str:
    hf.Dataset.from_dict({"input_ids": rows}).save_to_disk(str(path))
    return str(path)


def _config(launcher: ModuleType, tmp_path: Path, **overrides: Any) -> Any:
    values: dict[str, Any] = {
        "train_path": str(tmp_path / "train"),
        "val_path": str(tmp_path / "val"),
        "max_seq_length": 8,
        "micro_batch_size": 2,
        "num_workers": 0,
        "vocab_size": 50,
        "wandb_enabled": False,
        "tf32": False,
        "save_dir": str(tmp_path / "checkpoints"),
    }
    values.update(overrides)
    return launcher.TrainConfig(**values)


def _dataset(launcher: ModuleType, path: Path | str, **kwargs: Any) -> Any:
    return launcher.PreTokenizedDataset(str(path), 8, **kwargs)


# ---------------------------------------------------------------------------
# Data that cannot be used is an error, with the reason
# ---------------------------------------------------------------------------


class TestUnusableData:
    def test_a_missing_path_is_an_error_not_random_tokens(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        missing = tmp_path / "no-such-dir"
        with pytest.raises(launcher.PretrainDataError) as caught:
            _dataset(launcher, missing)
        message = str(caught.value)
        assert str(missing) in message and "does not exist" in message
        # The way out is named, so the fix is not a hunt through the source.
        assert "--allow-synthetic-data" in message

    def test_a_file_where_a_directory_is_expected(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        a_file = tmp_path / "data.bin"
        a_file.write_bytes(b"not a dataset")
        with pytest.raises(launcher.PretrainDataError, match="not a directory"):
            _dataset(launcher, a_file)

    def test_a_directory_that_is_not_a_dataset(self, launcher: ModuleType, tmp_path: Path) -> None:
        pytest.importorskip("datasets")
        with pytest.raises(launcher.PretrainDataError, match="does not load as a HuggingFace"):
            _dataset(launcher, tmp_path)

    def test_npy_shards_are_refused_not_silently_replaced_by_noise(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        # Before: "Loaded 1 memmap shards" was logged, nothing read them, and the
        # stream was random tokens.
        pytest.importorskip("datasets")
        np.save(tmp_path / "shard-0.npy", np.full((4, 8), 7, dtype=np.int64))
        with pytest.raises(launcher.PretrainDataError) as caught:
            _dataset(launcher, tmp_path)
        assert ".npy shards" in str(caught.value) and "save_to_disk" in str(caught.value)

    def test_a_corrupt_dataset_says_why(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        path = Path(_save(hf, tmp_path / "corrupt", [[1, 2, 3]]))
        (path / "state.json").write_text("{not json")
        with pytest.raises(launcher.PretrainDataError) as caught:
            _dataset(launcher, path)
        assert "JSONDecodeError" in str(caught.value), "the cause must not be swallowed"

    def test_a_dataset_without_input_ids(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        hf.Dataset.from_dict({"text": ["a", "b"]}).save_to_disk(str(tmp_path / "text"))
        with pytest.raises(launcher.PretrainDataError, match=r"no input_ids column.*text"):
            _dataset(launcher, tmp_path / "text")

    def test_a_dataset_with_no_examples(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        path = _save(hf, tmp_path / "empty", [])
        # How an empty dataset fails depends on the `datasets` version: 4.x loads it
        # with zero rows (the launcher says "has no examples"), 5.x cannot load it at
        # all (IndexError, reported as "does not load"). Either way it is refused.
        with pytest.raises(launcher.PretrainDataError, match=r"has no examples|IndexError"):
            _dataset(launcher, path)

    def test_a_dataset_dict_is_pointed_at_its_splits(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        split = hf.Dataset.from_dict({"input_ids": [[1, 2], [3, 4]]})
        hf.DatasetDict({"train": split}).save_to_disk(str(tmp_path / "splits"))
        with pytest.raises(launcher.PretrainDataError, match=r"DatasetDict.*train"):
            _dataset(launcher, tmp_path / "splits")


# ---------------------------------------------------------------------------
# Data that works is used as it is
# ---------------------------------------------------------------------------


class TestRealData:
    def test_examples_are_streamed_as_they_are_and_truncated(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        path = _save(hf, tmp_path / "real", [[1, 2, 3], list(range(10, 20))])
        dataset = launcher.PreTokenizedDataset(path, 4)
        examples = list(dataset)  # finite: one pass over the data
        assert [e["input_ids"].tolist() for e in examples] == [[1, 2, 3], [10, 11, 12, 13]]
        for example in examples:
            assert example["labels"].tolist() == example["input_ids"].tolist()
            assert example["attention_mask"].tolist() == [1] * len(example["input_ids"])
        assert dataset.synthetic is False
        assert dataset.provenance() == {"path": path, "synthetic": False, "examples": 2}

    def test_the_opt_in_does_not_replace_data_that_loads(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        path = _save(hf, tmp_path / "real", [[5, 6, 7]])
        dataset = launcher.PreTokenizedDataset(path, 8, allow_synthetic=True)
        assert dataset.synthetic is False
        assert next(iter(dataset))["input_ids"].tolist() == [5, 6, 7]


# ---------------------------------------------------------------------------
# Random tokens only when asked for, and loudly
# ---------------------------------------------------------------------------


class TestExplicitSyntheticOptIn:
    def test_random_tokens_when_asked_for_and_a_warning_that_says_so(
        self, launcher: ModuleType, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        missing = tmp_path / "no-such-dir"
        with caplog.at_level(logging.WARNING, logger=launcher.logger.name):
            dataset = _dataset(launcher, missing, allow_synthetic=True, vocab_size=50)
        assert dataset.synthetic is True
        warning = next(r.getMessage() for r in caplog.records if "SYNTHETIC DATA" in r.getMessage())
        assert str(missing) in warning, "the warning says what was missing"

        batch = list(itertools.islice(iter(dataset), 3))
        assert len(batch) == 3
        for example in batch:
            ids = example["input_ids"]
            assert ids.shape == (8,) and ids.dtype == torch.long
            assert int(ids.min()) >= 0 and int(ids.max()) < 50, "ids stay inside the vocabulary"
        assert dataset.provenance() == {"path": str(missing), "synthetic": True, "examples": None}

    def test_the_warning_carries_the_reason_a_dataset_was_not_used(
        self, launcher: ModuleType, hf: Any, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        path = Path(_save(hf, tmp_path / "corrupt", [[1, 2, 3]]))
        (path / "state.json").write_text("{not json")
        with caplog.at_level(logging.WARNING, logger=launcher.logger.name):
            dataset = _dataset(launcher, path, allow_synthetic=True)
        assert dataset.synthetic is True
        assert any("JSONDecodeError" in r.getMessage() for r in caplog.records)


# ---------------------------------------------------------------------------
# build_dataloaders: both sets are required
# ---------------------------------------------------------------------------


class TestBuildDataloaders:
    def test_a_missing_training_set_names_its_path(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        cfg = _config(launcher, tmp_path)
        with pytest.raises(launcher.PretrainDataError, match=re.escape(cfg.train_path)):
            launcher.build_dataloaders(cfg)

    def test_a_missing_validation_set_is_an_error_too(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        # Before, the validation stream was random tokens as well, so val_loss
        # sat near ln(vocab) and looked like a model that was not learning.
        cfg = _config(launcher, tmp_path, train_path=_save(hf, tmp_path / "train", [[1, 2, 3]]))
        with pytest.raises(launcher.PretrainDataError, match=re.escape(cfg.val_path)):
            launcher.build_dataloaders(cfg)

    def test_real_data_is_recorded_as_such(
        self, launcher: ModuleType, hf: Any, tmp_path: Path
    ) -> None:
        cfg = _config(
            launcher,
            tmp_path,
            train_path=_save(hf, tmp_path / "train", [[1, 2], [3, 4], [5, 6]]),
            val_path=_save(hf, tmp_path / "val", [[7, 8]]),
        )
        launcher.build_dataloaders(cfg)
        assert cfg.data_provenance == {
            "train": {"path": cfg.train_path, "synthetic": False, "examples": 3},
            "val": {"path": cfg.val_path, "synthetic": False, "examples": 1},
        }

    def test_the_opt_in_gives_batches_of_random_tokens_recorded_as_synthetic(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        cfg = _config(launcher, tmp_path, allow_synthetic_data=True)
        train_loader, val_loader = launcher.build_dataloaders(cfg)
        batch = next(iter(train_loader))
        assert tuple(batch["input_ids"].shape) == (2, 8)
        assert int(batch["input_ids"].max()) < cfg.vocab_size
        assert cfg.data_provenance["train"]["synthetic"] is True
        assert cfg.data_provenance["val"]["synthetic"] is True
        assert val_loader is not None


# ---------------------------------------------------------------------------
# The switch: off by default, in the config, on the command line
# ---------------------------------------------------------------------------


class TestTheSwitch:
    def test_off_by_default(self, launcher: ModuleType) -> None:
        assert launcher.TrainConfig().allow_synthetic_data is False

    def test_the_repositorys_pretraining_config_keeps_it_off(self, launcher: ModuleType) -> None:
        assert launcher.TrainConfig.from_yaml(str(REPO_CONFIG)).allow_synthetic_data is False

    def test_the_yaml_key_turns_it_on(self, launcher: ModuleType, tmp_path: Path) -> None:
        config = tmp_path / "smoke.yaml"
        config.write_text("data:\n  allow_synthetic_data: true\n")
        assert launcher.TrainConfig.from_yaml(str(config)).allow_synthetic_data is True

    def test_the_command_line_flag(
        self, launcher: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        seen: list[bool] = []

        def fake_train(cfg: Any, resume: bool = False) -> None:
            seen.append(cfg.allow_synthetic_data)

        monkeypatch.setattr(launcher, "train", fake_train)
        config = tmp_path / "config.yaml"
        config.write_text("run_name: switch-test\n")
        runner = CliRunner()
        assert runner.invoke(launcher.main, ["--config", str(config)]).exit_code == 0
        flagged = runner.invoke(launcher.main, ["--config", str(config), "--allow-synthetic-data"])
        assert flagged.exit_code == 0
        assert seen == [False, True]


# ---------------------------------------------------------------------------
# A run that used random tokens says so, and its checkpoints cannot pass for real
# ---------------------------------------------------------------------------


class _FakeAccelerator:
    """Stands in for accelerate.Accelerator and records what train() asks of it."""

    def __init__(self, **_kwargs: Any) -> None:
        self.is_main_process = True
        self.num_processes = 1
        self.trackers_started = False
        self.tracker_config: dict[str, Any] = {}
        self.state_loaded: str | None = None

    def init_trackers(self, **kwargs: Any) -> None:
        self.trackers_started = True
        self.tracker_config = kwargs["config"]

    def prepare(self, *objects: Any) -> tuple[Any, ...]:
        return objects

    def load_state(self, path: str) -> None:
        self.state_loaded = path

    def save_state(self, path: str) -> None:
        return None


def _fake_accelerator(
    launcher: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> list[_FakeAccelerator]:
    created: list[_FakeAccelerator] = []

    def factory(**kwargs: Any) -> _FakeAccelerator:
        created.append(_FakeAccelerator(**kwargs))
        return created[-1]

    monkeypatch.setattr(launcher, "Accelerator", factory)
    return created


def _metadata(directory: Path, step: int, data: Any) -> Path:
    checkpoint = directory / f"step-{step}"
    checkpoint.mkdir(parents=True)
    meta: dict[str, Any] = {"step": step, "metrics": {"val_loss": 5.0}}
    if data is not None:
        meta["data"] = data
    (checkpoint / "metadata.json").write_text(json.dumps(meta))
    return checkpoint


SYNTHETIC = {"train": {"path": "x", "synthetic": True}, "val": {"path": "y", "synthetic": True}}
REAL = {"train": {"path": "x", "synthetic": False}, "val": {"path": "y", "synthetic": False}}


class TestCheckpointProvenance:
    def test_every_checkpoint_records_what_it_was_trained_on(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        cfg = _config(launcher, tmp_path)
        cfg.data_provenance = SYNTHETIC
        launcher.save_checkpoint(_FakeAccelerator(), None, None, None, 7, cfg, {"val_loss": 1.5})
        meta = json.loads((Path(cfg.save_dir) / "step-7" / "metadata.json").read_text())
        assert meta["data"] == SYNTHETIC
        assert meta["step"] == 7 and meta["metrics"] == {"val_loss": 1.5}

    def test_a_synthetic_checkpoint_does_not_seed_a_real_run(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        checkpoint = _metadata(tmp_path, 5, SYNTHETIC)
        with pytest.raises(launcher.PretrainDataError, match="trained on synthetic"):
            launcher.refuse_synthetic_checkpoint(checkpoint, _config(launcher, tmp_path))

    def test_one_synthetic_half_is_enough(self, launcher: ModuleType, tmp_path: Path) -> None:
        mixed = {"train": REAL["train"], "val": SYNTHETIC["val"]}
        checkpoint = _metadata(tmp_path, 5, mixed)
        with pytest.raises(launcher.PretrainDataError):
            launcher.refuse_synthetic_checkpoint(checkpoint, _config(launcher, tmp_path))

    @pytest.mark.parametrize(
        ("data", "allow"),
        [
            pytest.param(REAL, False, id="real-checkpoint"),
            pytest.param(None, False, id="written-before-the-marker-existed"),
            pytest.param("not-a-dict", False, id="malformed-marker"),
            pytest.param(SYNTHETIC, True, id="smoke-run-resuming-a-smoke-run"),
        ],
    )
    def test_everything_else_is_accepted(
        self, launcher: ModuleType, tmp_path: Path, data: Any, allow: bool
    ) -> None:
        checkpoint = _metadata(tmp_path, 5, data)
        launcher.refuse_synthetic_checkpoint(
            checkpoint, _config(launcher, tmp_path, allow_synthetic_data=allow)
        )

    def test_a_checkpoint_without_metadata_is_not_this_guards_business(
        self, launcher: ModuleType, tmp_path: Path
    ) -> None:
        (tmp_path / "step-1").mkdir()
        launcher.refuse_synthetic_checkpoint(tmp_path / "step-1", _config(launcher, tmp_path))


class TestTrainOrder:
    """Through train(), with the accelerator and the model faked."""

    def test_missing_data_stops_the_run_before_wandb_and_before_the_model(
        self, launcher: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        created = _fake_accelerator(launcher, monkeypatch)

        def no_model(_cfg: Any) -> Any:
            raise AssertionError("the model was built before the data was checked")

        monkeypatch.setattr(launcher, "build_model", no_model)
        cfg = _config(launcher, tmp_path, wandb_enabled=True)
        with pytest.raises(launcher.PretrainDataError):
            launcher.train(cfg)
        assert created[0].trackers_started is False, "a W&B run was created for a doomed job"

    def test_the_wandb_config_says_what_data_the_run_uses(
        self, launcher: ModuleType, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        created = _fake_accelerator(launcher, monkeypatch)

        class StopHereError(Exception):
            pass

        def stop_at_the_model(_cfg: Any) -> Any:
            raise StopHereError

        monkeypatch.setattr(launcher, "build_model", stop_at_the_model)
        cfg = _config(launcher, tmp_path, wandb_enabled=True, allow_synthetic_data=True)
        with pytest.raises(StopHereError):
            launcher.train(cfg)
        assert created[0].tracker_config["data_provenance"]["train"]["synthetic"] is True

    def test_resume_refuses_a_synthetic_checkpoint_before_loading_its_state(
        self, launcher: ModuleType, hf: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        created = _fake_accelerator(launcher, monkeypatch)
        monkeypatch.setattr(launcher, "build_model", lambda _cfg: torch.nn.Linear(2, 2))
        cfg = _config(
            launcher,
            tmp_path,
            train_path=_save(hf, tmp_path / "train", [[1, 2, 3]]),
            val_path=_save(hf, tmp_path / "val", [[4, 5, 6]]),
        )
        _metadata(Path(cfg.save_dir), 5, SYNTHETIC)
        with pytest.raises(launcher.PretrainDataError, match="trained on synthetic"):
            launcher.train(cfg, resume=True)
        assert created[0].state_loaded is None, "the state was loaded before the check"
