# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""The items of the gated evaluation suites, as a guard no replay example may overlap (R3-21).

Six of the eight suites of `evals.runner.SUITE_MODULES` keep their items in the repository
(safety, tool_calling, adversarial, factuality, needle_haystack, throughput); they are read from
their modules here, so the guard never depends on someone remembering to pass them. The other two
(gsm8k, humaneval) load their test split from the Hugging Face Hub, which the replay builder does
not reach: their items come from a guard corpus file written by `export_guard_corpus.py`, and the
builder refuses to run when that file does not cover them.

Matching: an item of 13 words or more is matched by its 13-grams; a shorter item of at least
MIN_SHORT_ITEM_WORDS words is matched whole (the suites' prompts are mostly one short question,
which no 13-gram would ever catch). Items shorter than that are counted, not matched.
"""

from __future__ import annotations

import hashlib
import importlib
from collections.abc import Iterable
from typing import Any

NGRAM_SIZE = 13
MIN_SHORT_ITEM_WORDS = 5

# suite -> (module, attributes holding its items)
IN_REPO_SUITE_ITEMS: dict[str, tuple[str, tuple[str, ...]]] = {
    "safety": ("evals.safety.safety_eval", ("HARMFUL_PROMPTS", "BENIGN_PROMPTS")),
    "tool_calling": ("evals.tool_use.tool_calling_eval", ("TEST_CASES",)),
    "adversarial": ("evals.robustness.adversarial_eval", ("ADVERSARIAL_PROMPTS",)),
    "factuality": ("evals.groundedness.factuality_eval", ("FACTUAL_QA", "HALLUCINATION_PROBES")),
    "needle_haystack": ("evals.long_context.needle_haystack", ("_FILLER_PARAGRAPHS",)),
    "throughput": ("evals.cost_latency.throughput_bench", ("TEST_PROMPTS",)),
}

# Suites whose items live on the Hub: the guard corpus file must carry them (field `suite`).
EXTERNAL_SUITES = frozenset({"gsm8k", "humaneval"})

# needle_haystack builds its needle per trial; the trials the runner uses are well below this.
NEEDLE_TRIALS = 1000


def _words(text: str) -> list[str]:
    return text.lower().split()


def _hash(words: list[str]) -> bytes:
    return hashlib.blake2b(" ".join(words).encode("utf-8"), digest_size=8).digest()


def _strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item)


def in_repo_suite_texts() -> dict[str, list[str]]:
    """The texts of every in-repository suite item, by suite."""
    out: dict[str, list[str]] = {}
    for suite, (module_name, attributes) in IN_REPO_SUITE_ITEMS.items():
        module = importlib.import_module(module_name)
        texts: list[str] = []
        for attribute in attributes:
            texts.extend(_strings(getattr(module, attribute)))
        if suite == "needle_haystack":
            make_needle = module.make_needle
            texts.extend(make_needle(i)[0] for i in range(NEEDLE_TRIALS))
        out[suite] = [t for t in texts if t.strip()]
    return out


class GuardIndex:
    """13-grams of the long items and whole-item hashes of the short ones."""

    def __init__(self, texts: Iterable[str], n: int = NGRAM_SIZE) -> None:
        self.n = n
        self.grams: set[bytes] = set()
        self.short: dict[int, set[bytes]] = {}
        self.items = 0
        self.too_short = 0
        for text in texts:
            words = _words(text)
            if not words:
                continue
            self.items += 1
            if len(words) >= n:
                self.grams.update(_hash(words[i : i + n]) for i in range(len(words) - n + 1))
            elif len(words) >= MIN_SHORT_ITEM_WORDS:
                self.short.setdefault(len(words), set()).add(_hash(words))
            else:
                self.too_short += 1

    def __bool__(self) -> bool:
        return bool(self.grams or self.short)

    def shares(self, text: str) -> bool:
        """True when `text` holds a 13-gram of a long item or the whole of a short one."""
        words = _words(text)
        sizes = [(self.n, self.grams), *self.short.items()]
        for size, hashes in sizes:
            if not hashes:
                continue
            for i in range(len(words) - size + 1):
                if _hash(words[i : i + size]) in hashes:
                    return True
        return False
