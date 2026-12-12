# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Numerical parity oracles for the model stack (AILIN-1 CFM v3, K3-TR-01/TR-02).

Deterministic forward harness with golden fixtures, tolerance-tiered
comparison against a versioned MANIFEST, and a checkpoint-vs-checkpoint
comparator. Ported from the kimi-k3-in-c oracle pattern (see
MANIFEST.json provenance): tolerance lives in the manifest, never in
test code; comparisons are elementwise with a derived budget; fixtures
are adversarial by construction and fail loud when missing.
"""

from __future__ import annotations

from evals.numerical_parity.comparator import (
    LogitsDiff,
    ShapeMismatchError,
    TensorDiff,
    compare_logits,
    compare_tensors,
    logits_budget,
)
from evals.numerical_parity.manifest_schema import (
    MANIFEST_PATH,
    ManifestError,
    TierSpec,
    load_manifest,
)
from evals.numerical_parity.reference_forward import (
    InputCase,
    NumpyLlamaOracle,
    synth_inputs,
)

__all__ = [
    "MANIFEST_PATH",
    "InputCase",
    "LogitsDiff",
    "ManifestError",
    "NumpyLlamaOracle",
    "ShapeMismatchError",
    "TensorDiff",
    "TierSpec",
    "compare_logits",
    "compare_tensors",
    "load_manifest",
    "logits_budget",
    "synth_inputs",
]
