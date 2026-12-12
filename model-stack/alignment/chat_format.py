# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""The one chat format of the stack, and supervised examples whose loss is on the assistant only.

Before this module the role markup was written by hand in eight files (SFT, safety, tool use,
DPO, reward, preference data, serving, evals), the SFT trainer computed the loss on every token
(system and user turns included), and a dataset could forge a turn with a raw `role` value or a
role marker inside a message. Here:

  - `CHAT_TEMPLATE` (Jinja, for `tokenizer.chat_template`) and `render` (Python) produce the same
    text; trainers, serving and evals call `render`/`render_prompt` or the tokenizer's
    `apply_chat_template`, never their own markup. A base with its own native template keeps it:
    `assistant_spans` works with any prefix-stable template.
  - `to_messages` turns alpaca, sharegpt and messages records into validated messages: only the
    roles in ROLES, and no content that contains a role marker or the end-of-sequence string.
  - `build_supervised_example` tokenizes the rendered conversation once, with offsets, and sets
    `labels` to -100 on every token that is not inside an assistant reply (the reply and the
    end-of-sequence that closes it are trained; headers, system, user and tool turns are not).

Nothing here imports torch or transformers; the tokenizer is passed as a function, so the masking
is tested with a plain stub (alignment/__tests__/test_chat_format.py).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
from typing import Any

IGNORE_INDEX = -100

ROLES = ("system", "user", "assistant", "tool")
ROLE_MARKERS = tuple(f"<|{role}|>" for role in ROLES)
DEFAULT_EOS = "<|eos|>"

# Mirrors `render` exactly; test_chat_format checks the two agree when jinja2 is installed.
CHAT_TEMPLATE = (
    "{% for message in messages %}"
    "{% if message['role'] not in ['system', 'user', 'assistant', 'tool'] %}"
    "{{ raise_exception('unknown role: ' + message['role']) }}"
    "{% endif %}"
    "<|{{ message['role'] }}|>\n{{ message['content'] }}"
    "{% if message['role'] == 'assistant' %}{{ eos_token }}{% endif %}\n"
    "{% endfor %}"
    "{% if add_generation_prompt %}<|assistant|>\n{% endif %}"
)

Message = dict[str, str]
# text -> [(token_id, char_start, char_end)]
EncodeWithOffsets = Callable[[str], list[tuple[int, int, int]]]
RenderFn = Callable[[Sequence[Message], bool], str]


class ChatFormatError(ValueError):
    """A conversation that cannot be rendered safely or trained on."""


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def validate_messages(messages: Sequence[Message], eos_token: str = DEFAULT_EOS) -> None:
    if not messages:
        raise ChatFormatError("empty conversation")
    for i, message in enumerate(messages):
        role = message.get("role")
        content = message.get("content")
        if role not in ROLES:
            raise ChatFormatError(f"message {i}: role {role!r} is not one of {ROLES}")
        if not isinstance(content, str):
            raise ChatFormatError(f"message {i}: content is not a string")
        forged = [m for m in ROLE_MARKERS if m in content]
        if forged or (eos_token and eos_token in content):
            raise ChatFormatError(
                f"message {i}: content holds a role marker or the end-of-sequence string "
                f"({forged or [eos_token]}), which would forge a turn"
            )


def render(
    messages: Sequence[Message],
    add_generation_prompt: bool = False,
    eos_token: str = DEFAULT_EOS,
) -> str:
    """The text of `messages` in the stack's chat format (same output as CHAT_TEMPLATE)."""
    validate_messages(messages, eos_token)
    parts: list[str] = []
    for message in messages:
        parts.append(f"<|{message['role']}|>\n{message['content']}")
        if message["role"] == "assistant":
            parts.append(eos_token)
        parts.append("\n")
    if add_generation_prompt:
        parts.append("<|assistant|>\n")
    return "".join(parts)


def render_prompt(messages: Sequence[Message], eos_token: str = DEFAULT_EOS) -> str:
    """The prompt a model continues with its reply: `messages` plus the assistant header."""
    return render(messages, add_generation_prompt=True, eos_token=eos_token)


def render_with_tokenizer(tokenizer: Any, messages: Sequence[Message], prompt: bool) -> str:
    """Render with the tokenizer's own chat template; the stack's template when it has none.

    Serving and evals of a third-party base must use the base's native template, which is the one
    vLLM applies; a tokenizer without one gets CHAT_TEMPLATE.
    """
    eos = str(getattr(tokenizer, "eos_token", None) or DEFAULT_EOS)
    validate_messages(messages, eos)
    if getattr(tokenizer, "chat_template", None):
        text = tokenizer.apply_chat_template(
            list(messages), tokenize=False, add_generation_prompt=prompt
        )
        return str(text)
    return render(messages, add_generation_prompt=prompt, eos_token=eos)


def renderer_for(tokenizer: Any) -> RenderFn:
    """A RenderFn bound to `tokenizer` (native template, or the stack's when it has none)."""

    def _render(messages: Sequence[Message], add_generation_prompt: bool) -> str:
        return render_with_tokenizer(tokenizer, messages, add_generation_prompt)

    return _render


def default_renderer(eos_token: str = DEFAULT_EOS) -> RenderFn:
    def _render(messages: Sequence[Message], add_generation_prompt: bool) -> str:
        return render(messages, add_generation_prompt=add_generation_prompt, eos_token=eos_token)

    return _render


# ---------------------------------------------------------------------------
# Dataset records -> messages
# ---------------------------------------------------------------------------

_SHAREGPT_ROLES = {"human": "user", "user": "user", "gpt": "assistant", "assistant": "assistant"}
_SHAREGPT_ROLES.update({"system": "system", "tool": "tool"})


def to_messages(example: dict[str, Any], fmt: str) -> list[Message]:
    """Validated messages of an alpaca, sharegpt or messages record.

    An unknown role is an error, not a turn: `<|{role}|>` built from the raw value let a dataset
    write any header it wanted.
    """
    if fmt == "alpaca":
        instruction = str(example.get("instruction", ""))
        input_text = str(example.get("input", "") or "")
        prompt = f"{instruction}\n\nInput:\n{input_text}" if input_text else instruction
        messages = [
            {"role": "user", "content": prompt},
            {"role": "assistant", "content": str(example.get("output", ""))},
        ]
    elif fmt == "sharegpt":
        messages = []
        for turn in example.get("conversations", []):
            raw = str(turn.get("from", turn.get("role", "")))
            role = _SHAREGPT_ROLES.get(raw)
            if role is None:
                raise ChatFormatError(f"unknown sharegpt role {raw!r}")
            messages.append({"role": role, "content": str(turn.get("value", turn.get("content")))})
    elif fmt == "messages":
        messages = [
            {"role": str(m.get("role", "")), "content": m.get("content", "")}
            for m in example.get("messages", [])
        ]
    else:
        raise ChatFormatError(f"unknown dataset format {fmt!r}")
    validate_messages(messages)
    return messages


# ---------------------------------------------------------------------------
# Supervised examples
# ---------------------------------------------------------------------------


def assistant_spans(
    messages: Sequence[Message], render_fn: RenderFn
) -> tuple[str, list[tuple[int, int]]]:
    """The rendered conversation and the character spans of its assistant replies.

    Works with any template whose rendering of a prefix of the conversation is a prefix of the
    full rendering (the stack's template, and the native templates of the usual bases): the reply
    of message i is what rendering messages[: i + 1] adds to rendering messages[:i] with the
    generation prompt. A template that is not prefix-stable is refused rather than mis-masked.
    """
    full = render_fn(messages, False)
    spans: list[tuple[int, int]] = []
    for i, message in enumerate(messages):
        if message["role"] != "assistant":
            continue
        if i == 0:
            raise ChatFormatError("a conversation cannot open with an assistant turn")
        before = render_fn(messages[:i], True)
        through = render_fn(messages[: i + 1], False)
        if not through.startswith(before) or not full.startswith(through):
            raise ChatFormatError(
                "the chat template is not prefix-stable; assistant tokens cannot be located"
            )
        start, end = len(before), len(through)
        # The newline after the end-of-sequence separates turns; it is not part of the reply.
        while end > start and through[end - 1] in "\n ":
            end -= 1
        spans.append((start, end))
    return full, spans


def build_supervised_example(
    messages: Sequence[Message],
    encode: EncodeWithOffsets,
    *,
    max_length: int,
    render_fn: RenderFn | None = None,
    bos_token_id: int | None = None,
) -> dict[str, list[int]] | None:
    """input_ids, attention_mask and labels with -100 on every token outside an assistant reply.

    A token is trained when its first character lies inside an assistant span. Truncation keeps
    the first `max_length` tokens; an example left with no trained token returns None (it would
    contribute nothing but its padding to the batch).
    """
    text, spans = assistant_spans(messages, render_fn or default_renderer())
    if not spans:
        return None
    input_ids: list[int] = []
    labels: list[int] = []
    if bos_token_id is not None:
        input_ids.append(bos_token_id)
        labels.append(IGNORE_INDEX)
    for token_id, start, _end in encode(text):
        input_ids.append(token_id)
        trained = any(a <= start < b for a, b in spans)
        labels.append(token_id if trained else IGNORE_INDEX)
    input_ids, labels = input_ids[:max_length], labels[:max_length]
    if all(label == IGNORE_INDEX for label in labels):
        return None
    return {"input_ids": input_ids, "attention_mask": [1] * len(input_ids), "labels": labels}


def hf_encoder(tokenizer: Any) -> EncodeWithOffsets:
    """An EncodeWithOffsets over a Hugging Face fast tokenizer (offsets need a fast tokenizer)."""

    def _encode(text: str) -> list[tuple[int, int, int]]:
        enc = tokenizer(text, add_special_tokens=False, return_offsets_mapping=True)
        return [
            (int(t), int(a), int(b))
            for t, (a, b) in zip(enc["input_ids"], enc["offset_mapping"], strict=True)
        ]

    return _encode


def pad_supervised_batch(
    features: Iterable[dict[str, list[int]]], pad_token_id: int
) -> dict[str, list[list[int]]]:
    """Right-pad a batch; padding is never trained (label -100, attention 0)."""
    rows = list(features)
    width = max((len(r["input_ids"]) for r in rows), default=0)
    batch: dict[str, list[list[int]]] = {"input_ids": [], "attention_mask": [], "labels": []}
    for row in rows:
        pad = width - len(row["input_ids"])
        batch["input_ids"].append(list(row["input_ids"]) + [pad_token_id] * pad)
        batch["attention_mask"].append(list(row["attention_mask"]) + [0] * pad)
        batch["labels"].append(list(row["labels"]) + [IGNORE_INDEX] * pad)
    return batch


class AssistantOnlyCollator:
    """Data collator for pre-masked examples: pads and returns torch tensors."""

    def __init__(self, pad_token_id: int) -> None:
        self.pad_token_id = pad_token_id

    def __call__(self, features: list[dict[str, Any]]) -> dict[str, Any]:
        import torch

        rows = [
            {k: list(f[k]) for k in ("input_ids", "attention_mask", "labels")} for f in features
        ]
        batch = pad_supervised_batch(rows, self.pad_token_id)
        return {k: torch.tensor(v, dtype=torch.long) for k, v in batch.items()}


# Arguments every SFTConfig of a trainer that feeds pre-masked examples needs: TRL must not
# re-tokenize or pack them (packing would join examples and their masks), and the collator gets
# the three columns it pads.
SFT_PRETOKENIZED_ARGS: dict[str, Any] = {
    "packing": False,
    "dataset_kwargs": {"skip_prepare_dataset": True},
    "remove_unused_columns": False,
}

_EMPTY_FEATURES: dict[str, list[int]] = {"input_ids": [], "attention_mask": [], "labels": []}


def sft_features_fn(
    tokenizer: Any,
    *,
    max_length: int,
    to_messages_fn: Callable[[dict[str, Any]], Sequence[Message]],
) -> Callable[[dict[str, Any]], dict[str, list[int]]]:
    """A `datasets.map` function: record -> masked features (empty when the record is unusable).

    A record whose roles or content are refused, or that has no assistant token left after
    truncation, maps to empty lists; `prepare_supervised_dataset` filters those out.
    """
    encode = hf_encoder(tokenizer)
    render_fn = renderer_for(tokenizer)

    def _features(example: dict[str, Any]) -> dict[str, list[int]]:
        try:
            messages = to_messages_fn(example)
            features = build_supervised_example(
                messages, encode, max_length=max_length, render_fn=render_fn
            )
        except ChatFormatError:
            features = None
        return features if features is not None else dict(_EMPTY_FEATURES)

    return _features


def prepare_supervised_dataset(
    dataset: Any,
    tokenizer: Any,
    *,
    max_length: int,
    to_messages_fn: Callable[[dict[str, Any]], Sequence[Message]],
    num_proc: int | None = None,
) -> Any:
    """Map a `datasets.Dataset` to masked features and drop the records that gave none."""
    mapped = dataset.map(
        sft_features_fn(tokenizer, max_length=max_length, to_messages_fn=to_messages_fn),
        remove_columns=list(dataset.column_names),
        num_proc=num_proc,
        desc="Tokenizing with assistant-only labels",
    )
    return mapped.filter(lambda row: len(row["input_ids"]) > 0)


# ---------------------------------------------------------------------------
# LoRA and new tokens
# ---------------------------------------------------------------------------


def lora_modules_to_save(
    model: Any, added_tokens: int, configured: Sequence[str] = ()
) -> list[str]:
    """`modules_to_save` for LoRA: the embedding and output layers when tokens were added.

    LoRA freezes the embedding matrix, so the rows of tokens added to the vocabulary stay at their
    random initialisation and the model never learns them. With added tokens the input embedding
    and the output head (when it is a separate module) are trained in full.
    """
    names = list(dict.fromkeys(configured))
    if added_tokens <= 0:
        return names
    wanted = [model.get_input_embeddings()]
    output = model.get_output_embeddings() if hasattr(model, "get_output_embeddings") else None
    if output is not None and output is not wanted[0]:
        wanted.append(output)
    for module in wanted:
        leaf = next((n.rsplit(".", 1)[-1] for n, m in model.named_modules() if m is module), None)
        if leaf is None:
            raise ChatFormatError("cannot locate the embedding module of the model")
        if leaf not in names:
            names.append(leaf)
    return names
