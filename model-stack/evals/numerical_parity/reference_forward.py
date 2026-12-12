#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Deterministic numpy reference forward (the numerical oracle).

Implements the Llama architecture (embedding -> N x [RMSNorm, GQA
attention with RoPE, RMSNorm, SwiGLU MLP] -> RMSNorm -> lm_head) in
pure numpy, reading weights from a safetensors checkpoint. This is the
third-party oracle for the model stack: it shares no code with the
training/serving path, so a shared misreading of the architecture
cannot pass on both sides (the closing-the-loop argument ported from
kimi-k3-in-c ``verify_mla.py``).

Determinism contract:

- input token sequences are derived from the checkpoint *config* via a
  seeded PCG64 stream (numpy guarantees stream compatibility for a
  given bit generator), so two runs on the same config derive the same
  inputs bit-for-bit;
- every op is a plain numpy call on contiguous arrays — same
  numpy+platform => bitwise-identical outputs (the tier1 gate);
- reduced-precision modes cast weights and round intermediates to the
  requested dtype after every op: float16 natively, bfloat16 via
  round-to-nearest-even bit truncation (numpy has no bf16) — the
  emulation is declared in the fixture and the report.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

#: Domain-separation salt for input derivation. Changing it invalidates
#: every golden fixture (by design — derivation changes must be visible).
INPUT_DOMAIN_SALT = "ailin.numerical_parity.v1"

#: numpy dtypes with native support.
_NATIVE_DTYPES: dict[str, str] = {"float32": "float32", "float16": "float16"}

_NUMPY_TO_MANIFEST = {"float32": "float32", "float16": "float16", "bfloat16": "bfloat16"}


@dataclass(frozen=True)
class ModelConfig:
    """Numeric fields of a Llama config.json the oracle depends on."""

    vocab_size: int
    hidden_size: int
    num_hidden_layers: int
    num_attention_heads: int
    num_key_value_heads: int
    head_dim: int
    intermediate_size: int
    rms_norm_eps: float
    rope_theta: float
    max_position_embeddings: int
    tie_word_embeddings: bool

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> ModelConfig:
        """Parse a HF-style Llama config dict, failing loud on gaps."""
        try:
            head_dim = int(
                data.get("head_dim") or data["hidden_size"] // data["num_attention_heads"]
            )
            rope = data.get("rope_parameters") or {}
            return cls(
                vocab_size=int(data["vocab_size"]),
                hidden_size=int(data["hidden_size"]),
                num_hidden_layers=int(data["num_hidden_layers"]),
                num_attention_heads=int(data["num_attention_heads"]),
                num_key_value_heads=int(
                    data.get("num_key_value_heads") or data["num_attention_heads"]
                ),
                head_dim=head_dim,
                intermediate_size=int(data["intermediate_size"]),
                rms_norm_eps=float(data["rms_norm_eps"]),
                rope_theta=float(rope.get("rope_theta", data.get("rope_theta", 10000.0))),
                max_position_embeddings=int(data["max_position_embeddings"]),
                tie_word_embeddings=bool(data.get("tie_word_embeddings", False)),
            )
        except KeyError as exc:
            raise ValueError(f"config.json missing required key: {exc}") from exc

    def fingerprint(self) -> dict[str, Any]:
        """Canonical dict used for input derivation and fixture identity."""
        return {
            "vocab_size": self.vocab_size,
            "hidden_size": self.hidden_size,
            "num_hidden_layers": self.num_hidden_layers,
            "num_attention_heads": self.num_attention_heads,
            "num_key_value_heads": self.num_key_value_heads,
            "head_dim": self.head_dim,
            "intermediate_size": self.intermediate_size,
            "rms_norm_eps": self.rms_norm_eps,
            "rope_theta": self.rope_theta,
            "max_position_embeddings": self.max_position_embeddings,
            "tie_word_embeddings": self.tie_word_embeddings,
        }


@dataclass(frozen=True)
class InputCase:
    """One deterministic input sequence plus its content hash."""

    name: str
    token_ids: tuple[int, ...]
    rationale: str
    sha256: str


def _sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _canonical(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()


def derive_input_seed(config: ModelConfig) -> int:
    """Seed derived from the config fingerprint and a fixed domain salt.

    Same config => same seed, always (test-pinned). Different config =>
    different stream. The seed is 64 bits taken from the SHA-256 of the
    canonical fingerprint — no wall clock, no machine state.
    """
    payload = {"salt": INPUT_DOMAIN_SALT, **config.fingerprint()}
    digest = _sha256_bytes(_canonical(payload))
    return int(digest[:16], 16)


def synth_inputs(config: ModelConfig) -> list[InputCase]:
    """Derive the synthetic input set deterministically from the config.

    Shape rationale (adversarial-by-construction, ported in spirit from
    the kimi-k3 fixture README): a length sweep exercises growing
    attention accumulations; a constant-token run is the degenerate case
    where attention without positional information would be symmetric;
    a descending run exercises high token ids and monotone order.
    """
    seed = derive_input_seed(config)
    rng = np.random.default_rng(seed)

    max_len = config.max_position_embeddings
    sweep = sorted({1, 4, 16, max_len})
    cases: list[InputCase] = []
    for length in sweep:
        ids = rng.integers(0, config.vocab_size, size=length)
        cases.append(
            InputCase(
                name=f"uniform_l{length}",
                token_ids=tuple(int(t) for t in ids),
                rationale="uniform random ids, length sweep",
                sha256="",
            )
        )
    const_id = int(rng.integers(0, config.vocab_size))
    const_len = min(16, max_len)
    cases.append(
        InputCase(
            name=f"const_l{const_len}",
            token_ids=tuple(const_id for _ in range(const_len)),
            rationale="constant-token run: attention symmetry breaker",
            sha256="",
        )
    )
    desc_len = min(16, max_len, config.vocab_size)
    cases.append(
        InputCase(
            name=f"descending_l{desc_len}",
            token_ids=tuple(config.vocab_size - 1 - i for i in range(desc_len)),
            rationale="descending ids from vocab ceiling",
            sha256="",
        )
    )
    probe_len = min(8, max_len)
    probe = rng.integers(0, config.vocab_size, size=probe_len)
    cases.append(
        InputCase(
            name=f"ops_probe_l{probe_len}",
            token_ids=tuple(int(t) for t in probe),
            rationale="short probe whose per-op intermediates are recorded",
            sha256="",
        )
    )
    return [
        InputCase(
            name=c.name,
            token_ids=c.token_ids,
            rationale=c.rationale,
            sha256=_sha256_bytes(_canonical(list(c.token_ids))),
        )
        for c in cases
    ]


def input_set_sha256(inputs: list[InputCase]) -> str:
    """Hash over the whole input set (any change to any case changes it)."""
    payload = [(c.name, list(c.token_ids)) for c in inputs]
    return _sha256_bytes(_canonical(payload))


def _bf16_round(x: np.ndarray) -> np.ndarray:
    """Round float32 to bfloat16 (round-to-nearest-even), keeping fp32 storage.

    The addition runs in uint64 so the +0x7FFF+carry cannot wrap (wrapping
    in uint32 would corrupt NaN/Inf bit patterns — the canonical RNE
    trick assumes a wider accumulator).
    """
    f32 = np.ascontiguousarray(x, dtype=np.float32)
    bits: npt.NDArray[np.uint64] = f32.view(np.uint32).astype(np.uint64)
    rounded = (bits + np.uint64(0x7FFF) + ((bits >> np.uint64(16)) & np.uint64(1))) & np.uint64(
        0xFFFF0000
    )
    out: npt.NDArray[np.float32] = rounded.astype(np.uint32).view(np.float32)
    return out


def _sigmoid(x: np.ndarray) -> np.ndarray:
    """Overflow-safe logistic function (computed in float64)."""
    xd = x.astype(np.float64)
    out = np.empty_like(xd)
    pos = xd >= 0
    out[pos] = 1.0 / (1.0 + np.exp(-xd[pos]))
    ex = np.exp(xd[~pos])
    out[~pos] = ex / (1.0 + ex)
    return out


@dataclass
class NumpyLlamaOracle:
    """Pure-numpy Llama forward with per-op intermediates.

    dtype selects the arithmetic mode: ``float32``/``float16`` compute in
    the native numpy dtype; ``bfloat16`` emulates bf16 by rounding every
    intermediate to bf16 precision (declared emulation — see module
    docstring). Weight *storage* is always read as stored in the
    checkpoint and cast once up front.
    """

    config: ModelConfig
    tensors: dict[str, np.ndarray]
    dtype: str = "float32"
    ops: dict[str, np.ndarray] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.dtype not in _NUMPY_TO_MANIFEST:
            raise ValueError(f"unsupported dtype: {self.dtype}")
        if self.config.num_key_value_heads > self.config.num_attention_heads:
            raise ValueError("num_key_value_heads cannot exceed num_attention_heads")
        if self.config.num_attention_heads % self.config.num_key_value_heads != 0:
            raise ValueError("attention heads must be a multiple of kv heads")

    # -- construction -------------------------------------------------------

    @classmethod
    def from_checkpoint(cls, checkpoint: Path | str, dtype: str = "float32") -> NumpyLlamaOracle:
        """Load config.json + model.safetensors from a checkpoint dir."""
        from safetensors.numpy import load_file

        ckpt = Path(checkpoint)
        config = ModelConfig.from_json(json.loads((ckpt / "config.json").read_text()))
        raw = load_file(str(ckpt / "model.safetensors"))
        if dtype in _NATIVE_DTYPES:
            np_dtype = np.dtype(_NATIVE_DTYPES[dtype])
            tensors = {name: arr.astype(np_dtype) for name, arr in raw.items()}
        else:  # bfloat16: store as fp32, rounded to bf16 precision once
            tensors = {name: _bf16_round(arr.astype(np.float32)) for name, arr in raw.items()}
        return cls(config=config, tensors=tensors, dtype=dtype)

    # -- elementwise ops ----------------------------------------------------

    def _round(self, x: np.ndarray) -> np.ndarray:
        """Round intermediates in reduced-precision modes."""
        if self.dtype == "float16":
            return x.astype(np.float16)
        if self.dtype == "bfloat16":
            return _bf16_round(x.astype(np.float32))
        return x

    def _w(self, name: str) -> np.ndarray:
        try:
            return self.tensors[name]
        except KeyError as exc:
            raise KeyError(f"checkpoint is missing tensor {name!r}") from exc

    def _rms_norm(self, x: np.ndarray, weight: np.ndarray) -> np.ndarray:
        ms = np.mean(np.square(x), axis=-1, keepdims=True)
        inv = 1.0 / np.sqrt(ms + self.config.rms_norm_eps)
        return self._round(x * inv * weight)

    def _rope_cos_sin(self, seq_len: int) -> tuple[np.ndarray, np.ndarray]:
        """HF-style default RoPE tables, cast to the working dtype.

        Angles are computed in float64 for precision and then cast: a
        float64 table would silently promote every downstream op (and the
        tier lookup keys on the array dtype, so promotion also corrupts
        the tolerance contract).
        """
        hd = self.config.head_dim
        inv_freq = 1.0 / (
            self.config.rope_theta ** (np.arange(0, hd, 2, dtype=np.float64)[: hd // 2] / hd)
        )
        pos = np.arange(seq_len, dtype=np.float64)
        freqs = np.outer(pos, inv_freq)  # [T, hd/2]
        emb = np.concatenate([freqs, freqs], axis=-1)  # [T, hd]
        table_dtype = np.dtype(_NATIVE_DTYPES.get(self.dtype, "float32"))
        return np.cos(emb).astype(table_dtype), np.sin(emb).astype(table_dtype)

    @staticmethod
    def _rotate_half(x: np.ndarray) -> np.ndarray:
        half = x.shape[-1] // 2
        return np.concatenate([-x[..., half:], x[..., :half]], axis=-1)

    # -- forward ------------------------------------------------------------

    def forward(self, token_ids: tuple[int, ...], record_ops: bool = False) -> np.ndarray:
        """Run the full causal forward; returns logits [T, vocab].

        With ``record_ops``, every named intermediate is stored in
        :attr:`ops` (the per-op oracle trail for the ops probe).
        """
        cfg = self.config
        self.ops = {}
        ids = np.asarray(token_ids, dtype=np.int64)
        if ids.ndim != 1 or ids.size == 0:
            raise ValueError("token_ids must be a non-empty 1-D sequence")
        if max(token_ids) >= cfg.vocab_size or min(token_ids) < 0:
            raise ValueError("token ids out of [0, vocab_size)")
        if ids.size > cfg.max_position_embeddings:
            raise ValueError("sequence longer than max_position_embeddings")

        def op(name: str, value: np.ndarray) -> np.ndarray:
            if record_ops:
                self.ops[name] = value.copy()
            return value

        embed = self._w("model.embed_tokens.weight")
        h = op("embed", embed[ids])  # [T, H]

        cos, sin = self._rope_cos_sin(int(ids.size))
        n_rep = cfg.num_attention_heads // cfg.num_key_value_heads
        hd = cfg.head_dim

        for layer in range(cfg.num_hidden_layers):
            p = f"model.layers.{layer}"
            x = op(f"{p}.ln1", self._rms_norm(h, self._w(f"{p}.input_layernorm.weight")))

            q = op(f"{p}.q_proj", x @ self._w(f"{p}.self_attn.q_proj.weight").T)
            k = op(f"{p}.k_proj", x @ self._w(f"{p}.self_attn.k_proj.weight").T)
            v = op(f"{p}.v_proj", x @ self._w(f"{p}.self_attn.v_proj.weight").T)

            seq_len = int(ids.size)
            q_h = q.reshape(seq_len, cfg.num_attention_heads, hd)
            k_h = k.reshape(seq_len, cfg.num_key_value_heads, hd)
            v_h = v.reshape(seq_len, cfg.num_key_value_heads, hd)

            cos_h = cos[:, None, :]
            sin_h = sin[:, None, :]
            q_rot = op(
                f"{p}.rope_q",
                self._round(q_h * cos_h + self._rotate_half(q_h) * sin_h),
            )
            k_rot = self._round(k_h * cos_h + self._rotate_half(k_h) * sin_h)

            # GQA: each kv head serves n_rep consecutive query heads
            q_t = np.einsum("thd->htd", q_rot)
            k_t = np.repeat(np.einsum("thd->htd", k_rot), n_rep, axis=0)
            v_t = np.repeat(np.einsum("thd->htd", v_h), n_rep, axis=0)

            # math.sqrt returns a *Python* float (weak scalar under NEP 50):
            # np.sqrt would return an np.float64 scalar and silently promote
            # the scores (and everything downstream) to float64.
            scale = math.sqrt(hd)
            scores = op(f"{p}.attn_scores", q_t @ np.swapaxes(k_t, -1, -2) / scale)
            # mask cast to the scores' dtype: adding a float64 mask would
            # silently promote the whole attention to float64 in fp16 mode
            causal = np.triu(np.full((seq_len, seq_len), -np.inf, dtype=scores.dtype), k=1)
            scores = scores + causal
            scores = scores - scores.max(axis=-1, keepdims=True)
            exp = np.exp(scores)
            probs = op(f"{p}.attn_probs", self._round(exp / exp.sum(axis=-1, keepdims=True)))

            ctx = np.einsum("htd->thd", probs @ v_t).reshape(seq_len, cfg.hidden_size)
            attn = op(f"{p}.o_proj", ctx @ self._w(f"{p}.self_attn.o_proj.weight").T)
            h = op(f"{p}.resid_attn", h + attn)

            x = op(
                f"{p}.ln2",
                self._rms_norm(h, self._w(f"{p}.post_attention_layernorm.weight")),
            )
            gate = op(f"{p}.mlp_gate", x @ self._w(f"{p}.mlp.gate_proj.weight").T)
            up = op(f"{p}.mlp_up", x @ self._w(f"{p}.mlp.up_proj.weight").T)
            # SwiGLU: silu(gate) * up — NOT silu(gate) * gate (a cheap wrong
            # variant this fixture would catch, per the adversarial pattern)
            act = op(
                f"{p}.mlp_act",
                (self._round(_sigmoid(gate.astype(np.float64)) * up.astype(np.float64))).astype(
                    gate.dtype
                ),
            )
            down = op(f"{p}.mlp_down", act @ self._w(f"{p}.mlp.down_proj.weight").T)
            h = op(f"{p}.resid_mlp", h + down)

        h = op("norm", self._rms_norm(h, self._w("model.norm.weight")))
        lm_head = embed if cfg.tie_word_embeddings else self._w("lm_head.weight")
        logits = h @ lm_head.T  # [T, vocab]
        return op("logits", logits)


# ---------------------------------------------------------------------------
# Checkpoint identity helpers
# ---------------------------------------------------------------------------


def checkpoint_identity(checkpoint: Path | str) -> dict[str, Any]:
    """Content-addressed identity of a checkpoint dir (sha256 of files)."""
    ckpt = Path(checkpoint)
    files = {
        "config.json": ckpt / "config.json",
        "model.safetensors": ckpt / "model.safetensors",
    }
    for name, path in files.items():
        if not path.is_file():
            raise FileNotFoundError(f"checkpoint {ckpt} is missing {name}")
    return {
        "path": str(ckpt),
        "config_sha256": _sha256_bytes(files["config.json"].read_bytes()),
        "weights_sha256": _sha256_bytes(files["model.safetensors"].read_bytes()),
    }
