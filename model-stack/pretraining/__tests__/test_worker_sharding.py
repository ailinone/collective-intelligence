# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Each DataLoader worker reads its own block of the pre-training data.

`PreTokenizedDataset.__iter__` ignored `get_worker_info()` when it streamed real
data: every worker iterated the whole dataset, so one epoch with N workers handed
the model each example N times (4 examples and 2 workers came out as 8, each
twice). `pretrain_1b.yaml` asks for 8 workers.

The split is by worker only. The process axis of a distributed run belongs to
accelerate, which dispatches batches from the main process for an IterableDataset
or wraps the dataset in IterableDatasetShard.
"""

from __future__ import annotations

import importlib
import signal
from collections.abc import Callable, Iterator
from types import ModuleType, SimpleNamespace
from typing import Any

import pytest
import torch
from torch.utils.data import DataLoader

# `launcher` and `hf` are the same fixtures as in test_data_fail_closed.py; they move
# to a conftest.py once both test files are in main.


@pytest.fixture(scope="module")
def launcher() -> Iterator[ModuleType]:
    """pretraining.launcher.train, imported without keeping its signal handlers."""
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


@pytest.fixture(scope="module")
def on_disk(hf: Any, tmp_path_factory: pytest.TempPathFactory) -> Callable[[int], str]:
    """A dataset of `n` examples, saved once per n. Example i is `[i, i, i]`."""
    saved: dict[int, str] = {}

    def make(n: int) -> str:
        if n not in saved:
            path = tmp_path_factory.mktemp(f"rows{n}") / "dataset"
            rows = [[i, i, i] for i in range(n)]
            hf.Dataset.from_dict({"input_ids": rows}).save_to_disk(str(path))
            saved[n] = str(path)
        return saved[n]

    return make


@pytest.fixture
def as_worker(monkeypatch: pytest.MonkeyPatch) -> Callable[[int, int], None]:
    """Make the next iteration run as DataLoader worker `worker_id` of `num_workers`."""

    def activate(worker_id: int, num_workers: int) -> None:
        info = SimpleNamespace(id=worker_id, num_workers=num_workers)
        monkeypatch.setattr(torch.utils.data, "get_worker_info", lambda: info)

    return activate


def _ids(dataset: Any) -> list[int]:
    return [int(example["input_ids"][0]) for example in dataset]


# ---------------------------------------------------------------------------
# The arithmetic of the blocks
# ---------------------------------------------------------------------------


class TestWorkerBlock:
    def test_the_blocks_partition_the_examples_for_every_size_and_worker_count(
        self, launcher: ModuleType
    ) -> None:
        for size in range(40):
            for workers in range(1, 12):
                blocks = [launcher.worker_block(size, w, workers) for w in range(workers)]
                covered = [i for block in blocks for i in block]
                assert covered == list(range(size)), "in order, each example once"
                lengths = [len(block) for block in blocks]
                assert max(lengths) - min(lengths) <= 1, f"balanced for {size} over {workers}"
                assert lengths == sorted(lengths, reverse=True), "the longer blocks come first"

    def test_ten_examples_over_three_workers(self, launcher: ModuleType) -> None:
        blocks = [launcher.worker_block(10, w, 3) for w in range(3)]
        assert blocks == [range(0, 4), range(4, 7), range(7, 10)]

    def test_more_workers_than_examples_leaves_the_extra_workers_empty(
        self, launcher: ModuleType
    ) -> None:
        blocks = [launcher.worker_block(3, w, 8) for w in range(8)]
        assert [len(block) for block in blocks] == [1, 1, 1, 0, 0, 0, 0, 0]

    @pytest.mark.parametrize(("worker_id", "workers"), [(3, 3), (-1, 3), (0, 0)])
    def test_a_worker_outside_the_pool_is_refused(
        self, launcher: ModuleType, worker_id: int, workers: int
    ) -> None:
        with pytest.raises(ValueError, match="worker_id"):
            launcher.worker_block(10, worker_id, workers)


# ---------------------------------------------------------------------------
# What the dataset yields to each worker
# ---------------------------------------------------------------------------


class TestWhatEachWorkerReads:
    def test_without_workers_everything_is_read(
        self, launcher: ModuleType, on_disk: Callable[[int], str]
    ) -> None:
        assert _ids(launcher.PreTokenizedDataset(on_disk(10), 8)) == list(range(10))

    def test_a_single_worker_reads_everything(
        self,
        launcher: ModuleType,
        on_disk: Callable[[int], str],
        as_worker: Callable[[int, int], None],
    ) -> None:
        as_worker(0, 1)
        assert _ids(launcher.PreTokenizedDataset(on_disk(10), 8)) == list(range(10))

    def test_each_worker_reads_its_own_contiguous_block(
        self,
        launcher: ModuleType,
        on_disk: Callable[[int], str],
        as_worker: Callable[[int, int], None],
    ) -> None:
        dataset = launcher.PreTokenizedDataset(on_disk(10), 8)
        seen = []
        for worker in range(3):
            as_worker(worker, 3)
            seen.append(_ids(dataset))
        assert seen == [[0, 1, 2, 3], [4, 5, 6], [7, 8, 9]]

    @pytest.mark.parametrize("workers", [2, 3, 4, 7, 8, 16])
    def test_the_workers_together_read_every_example_exactly_once(
        self,
        launcher: ModuleType,
        on_disk: Callable[[int], str],
        as_worker: Callable[[int, int], None],
        workers: int,
    ) -> None:
        dataset = launcher.PreTokenizedDataset(on_disk(11), 8)
        everything: list[int] = []
        for worker in range(workers):
            as_worker(worker, workers)
            everything += _ids(dataset)
        assert sorted(everything) == list(range(11))

    def test_more_workers_than_examples_is_not_an_error(
        self,
        launcher: ModuleType,
        on_disk: Callable[[int], str],
        as_worker: Callable[[int, int], None],
    ) -> None:
        # Dataset.shard() raises IndexError for the empty trailing shards. A worker
        # with nothing to read has to finish, not crash the loader.
        dataset = launcher.PreTokenizedDataset(on_disk(3), 8)
        per_worker = []
        for worker in range(8):
            as_worker(worker, 8)
            per_worker.append(_ids(dataset))
        assert per_worker == [[0], [1], [2], [], [], [], [], []]

    def test_the_synthetic_stream_is_not_split(
        self,
        launcher: ModuleType,
        tmp_path: Any,
        as_worker: Callable[[int, int], None],
    ) -> None:
        # Random tokens have no examples to divide: each worker draws its own
        # stream, seeded by its id, as before.
        dataset = launcher.PreTokenizedDataset(
            str(tmp_path / "none"), 8, allow_synthetic=True, vocab_size=50
        )
        as_worker(0, 2)
        first = next(iter(dataset))["input_ids"].tolist()
        as_worker(1, 2)
        second = next(iter(dataset))["input_ids"].tolist()
        assert first != second


# ---------------------------------------------------------------------------
# Through DataLoader's own worker processes
# ---------------------------------------------------------------------------


class TestRealWorkers:
    """Spawned processes on Windows, forked on Linux; the same loader as the launcher's."""

    def test_an_epoch_sees_each_example_once(
        self, launcher: ModuleType, on_disk: Callable[[int], str]
    ) -> None:
        # Before: 4 examples and 2 workers came out as 8, each twice.
        dataset = launcher.PreTokenizedDataset(on_disk(4), 8)
        # persistent_workers: one spawn for both epochs.
        loader = DataLoader(dataset, batch_size=1, num_workers=2, persistent_workers=True)
        first = [int(batch["input_ids"][0][0]) for batch in loader]
        second = [int(batch["input_ids"][0][0]) for batch in loader]
        assert sorted(first) == [0, 1, 2, 3]
        assert second == first, "the same data in the same order every epoch"

    def test_more_workers_than_examples_finish_cleanly(
        self, launcher: ModuleType, on_disk: Callable[[int], str]
    ) -> None:
        dataset = launcher.PreTokenizedDataset(on_disk(2), 8)
        loader = DataLoader(dataset, batch_size=1, num_workers=3)
        assert sorted(int(batch["input_ids"][0][0]) for batch in loader) == [0, 1]
