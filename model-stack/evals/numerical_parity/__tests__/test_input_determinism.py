# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Input-derivation determinism tests (K3-TR-01 fail-loud precondition).

Two executions must derive bit-identical input sets from the same
config; a different config must derive a different set; and the
committed golden fixture must match a fresh derivation (cross-process
determinism, i.e. the hash is a function of the config only).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from evals.numerical_parity.reference_forward import (
    ModelConfig,
    derive_input_seed,
    input_set_sha256,
    synth_inputs,
)

pytest.importorskip("safetensors")  # golden fixture cross-check needs the checkpoint

SMOKE_CHECKPOINT = Path(__file__).resolve().parents[3] / "smoke-run" / "checkpoint"
GOLDEN_FLOAT32 = Path(__file__).resolve().parents[1] / "fixtures" / "golden_float32.json"


def _smoke_config() -> ModelConfig:
    return ModelConfig.from_json(json.loads((SMOKE_CHECKPOINT / "config.json").read_text()))


class TestDeterminism:
    def test_two_executions_same_hash(self) -> None:
        config = _smoke_config()
        inputs_a = synth_inputs(config)
        inputs_b = synth_inputs(config)
        assert input_set_sha256(inputs_a) == input_set_sha256(inputs_b)
        assert [c.token_ids for c in inputs_a] == [c.token_ids for c in inputs_b]
        for case_a, case_b in zip(inputs_a, inputs_b, strict=True):
            assert case_a.sha256 == case_b.sha256

    def test_different_config_different_inputs(self) -> None:
        config = _smoke_config()
        altered = ModelConfig(
            vocab_size=128,  # half the vocab: stream must change
            hidden_size=config.hidden_size,
            num_hidden_layers=config.num_hidden_layers,
            num_attention_heads=config.num_attention_heads,
            num_key_value_heads=config.num_key_value_heads,
            head_dim=config.head_dim,
            intermediate_size=config.intermediate_size,
            rms_norm_eps=config.rms_norm_eps,
            rope_theta=config.rope_theta,
            max_position_embeddings=config.max_position_embeddings,
            tie_word_embeddings=config.tie_word_embeddings,
        )
        assert derive_input_seed(config) != derive_input_seed(altered)
        assert input_set_sha256(synth_inputs(config)) != input_set_sha256(synth_inputs(altered))

    def test_seed_is_pinned(self) -> None:
        # Changing derivation constants invalidates every golden fixture;
        # this pin makes that visible as a test failure, not a silent drift.
        assert derive_input_seed(_smoke_config()) == 0xA8B8282CD2FFA23B

    def test_golden_fixture_matches_fresh_derivation(self) -> None:
        fixture = json.loads(GOLDEN_FLOAT32.read_text(encoding="utf-8"))
        fresh = synth_inputs(_smoke_config())
        assert fixture["inputSetSha256"] == input_set_sha256(fresh)
        by_name = {c.name: list(c.token_ids) for c in fresh}
        for case in fixture["inputs"]:
            assert case["token_ids"] == by_name[case["name"]]


class TestCaseShape:
    def test_cases_cover_the_sweep_and_adversarial_patterns(self) -> None:
        names = [c.name for c in synth_inputs(_smoke_config())]
        assert "uniform_l1" in names  # degenerate single token
        assert "uniform_l64" in names  # full context
        assert any(n.startswith("const_") for n in names)  # symmetry breaker
        assert any(n.startswith("descending_") for n in names)
        assert any(n.startswith("ops_probe_") for n in names)

    def test_token_ids_within_vocab(self) -> None:
        config = _smoke_config()
        for case in synth_inputs(config):
            assert all(0 <= t < config.vocab_size for t in case.token_ids)
            assert len(case.token_ids) <= config.max_position_embeddings
