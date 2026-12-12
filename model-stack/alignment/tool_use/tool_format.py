# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Tool-use conversations in the stack's chat format (no torch: tested without the ML stack)."""

from __future__ import annotations

import json
from typing import Any

from alignment.chat_format import Message, validate_messages

# ── Tool call format ─────────────────────────────────────────
TOOL_CALL_START = "<tool_call>"
TOOL_CALL_END = "</tool_call>"
TOOL_RESULT_START = "<tool_result>"
TOOL_RESULT_END = "</tool_result>"


def format_tool_schemas(tools: list[dict[str, Any]]) -> str:
    """Format a list of tool schemas into a system prompt section."""
    lines = ["You have access to the following tools:\n"]
    for tool in tools:
        name = tool.get("name", tool.get("function", {}).get("name", "unknown"))
        desc = tool.get("description", tool.get("function", {}).get("description", ""))
        params = tool.get("parameters", tool.get("function", {}).get("parameters", {}))
        lines.append(f"### {name}")
        lines.append(f"Description: {desc}")
        lines.append(f"Parameters: {json.dumps(params, indent=2)}")
        lines.append("")
    lines.append(
        "To use a tool, respond with a JSON object wrapped in "
        f"{TOOL_CALL_START} and {TOOL_CALL_END} tags. "
        'The JSON must have "name" and "arguments" keys.'
    )
    return "\n".join(lines)


def tool_use_messages(example: dict[str, Any]) -> list[Message]:
    """
    The conversation of a tool-use example in the stack's chat format.

    Expected input format:
    {
        "tools": [...],             # list of tool schemas
        "messages": [
            {"role": "user", "content": "..."},
            {"role": "assistant", "tool_calls": [{"name": "...", "arguments": {...}}]},
            {"role": "tool", "name": "...", "content": "..."},
            {"role": "assistant", "content": "..."}
        ]
    }

    The tool schemas become the system turn, a tool call is the assistant turn (trained), and a
    tool result is a `tool` turn (not trained).
    """
    tools = example.get("tools", [])
    messages: list[Message] = []
    if tools:
        messages.append({"role": "system", "content": format_tool_schemas(tools)})

    for msg in example.get("messages", []):
        role = msg.get("role", "")
        if role in ("user", "system"):
            messages.append({"role": role, "content": str(msg.get("content", ""))})
        elif role == "assistant":
            if msg.get("tool_calls"):
                calls = [
                    TOOL_CALL_START
                    + "\n"
                    + json.dumps(
                        {"name": tc.get("name", ""), "arguments": tc.get("arguments", {})},
                        indent=2,
                    )
                    + "\n"
                    + TOOL_CALL_END
                    for tc in msg["tool_calls"]
                ]
                messages.append({"role": "assistant", "content": "".join(calls)})
            elif msg.get("content"):
                messages.append({"role": "assistant", "content": str(msg["content"])})
        elif role == "tool":
            result_json = json.dumps(
                {"name": msg.get("name", ""), "result": msg.get("content", "")}
            )
            messages.append(
                {
                    "role": "tool",
                    "content": f"{TOOL_RESULT_START}\n{result_json}\n{TOOL_RESULT_END}",
                }
            )
        else:
            messages.append({"role": str(role), "content": str(msg.get("content", ""))})
    validate_messages(messages)
    return messages
