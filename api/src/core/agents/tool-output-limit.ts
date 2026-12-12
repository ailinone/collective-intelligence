// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Bounded tool output with a reference to the full result (R3-04).
 *
 * A tool result enters the transcript at most `maxChars` long: its head and its tail, with a
 * marker in between that names how much was left out and the artifact that keeps the whole
 * output. The full output is kept in the run result (`AgentRunResult.artifacts`), capped at
 * `ARTIFACT_MAX_CHARS`, so the caller can store or show it; one result can no longer fill the
 * context window by itself.
 */

/** Largest output kept as an artifact (characters); beyond it the artifact is truncated too. */
export const ARTIFACT_MAX_CHARS = 1_000_000;

const DEFAULT_MAX_CHARS = 8_000;

/** `AGENT_TOOL_OUTPUT_MAX_CHARS` (default 8000, minimum 500). */
export function resolveToolOutputMaxChars(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.AGENT_TOOL_OUTPUT_MAX_CHARS ?? '');
  return Number.isFinite(parsed) && parsed >= 500 ? Math.floor(parsed) : DEFAULT_MAX_CHARS;
}

export interface ToolOutputArtifact {
  ref: string;
  toolName: string;
  length: number;
  content: string;
  truncated: boolean;
}

interface BoundedToolOutput {
  content: string;
  artifact?: ToolOutputArtifact;
}

export function boundToolOutput(
  output: string,
  options: { maxChars: number; ref: string; toolName: string }
): BoundedToolOutput {
  if (output.length <= options.maxChars) return { content: output };
  const marker = (omitted: number) =>
    `\n[... ${omitted} characters omitted; the full output (${output.length} characters) is artifact ${options.ref} ...]\n`;
  const budget = Math.max(0, options.maxChars - marker(output.length).length);
  const headLength = Math.ceil(budget * 0.7);
  const tailLength = budget - headLength;
  const omitted = output.length - headLength - tailLength;
  const content = output.slice(0, headLength) + marker(omitted) + (tailLength > 0 ? output.slice(-tailLength) : '');
  return {
    content,
    artifact: {
      ref: options.ref,
      toolName: options.toolName,
      length: output.length,
      content: output.slice(0, ARTIFACT_MAX_CHARS),
      truncated: output.length > ARTIFACT_MAX_CHARS,
    },
  };
}
