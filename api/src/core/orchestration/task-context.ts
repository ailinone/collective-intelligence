// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Task-preserving prompts for the model that writes a collective's final answer.
 *
 * Collective strategies fan the client's request out to several workers, then
 * hand their outputs to one aggregator / synthesizer / adjudicator / refiner
 * that writes the answer the client receives. Most of those final calls used to
 * be built from scratch as `[strategy system prompt, user: "ORIGINAL QUESTION:
 * <user messages joined as plain text>" + peer outputs]`. That dropped, for the
 * model whose text is actually returned:
 *
 *   - the client's own `system` prompt (persona, output format, language,
 *     constraints such as "answer only in JSON");
 *   - every assistant and tool turn of a multi-turn conversation;
 *   - every non-string content (an image, an audio transcript, and even plain
 *     text sent in the multipart array form many SDKs use), which became `''`;
 *   - and, in some strategies, the formatting itself (newlines collapsed,
 *     silent character truncation).
 *
 * This module builds the final call's messages so the writer sees the task the
 * workers saw:
 *
 *   1. the strategy's own role prompt (system);
 *   2. the client's system prompt(s), verbatim (system), introduced as the
 *      instructions the final answer must obey;
 *   3. one user message holding the conversation inside a `<client_task>`
 *      block (each turn verbatim, newlines and indentation preserved), the
 *      media parts of the user turns carried as real content parts, an explicit
 *      pointer to the latest user message, and then the strategy's own
 *      instruction with the peer outputs (which callers keep rendering through
 *      `renderPeerOutputs`, i.e. as untrusted data).
 *
 * The conversation is rendered as text inside one message rather than replayed
 * as separate turns on purpose: replaying would put the peer block after a user
 * turn (two consecutive user messages, which some providers reject) and could
 * split an assistant tool call from its tool result when older turns are cut.
 *
 * TRUNCATION is by estimated tokens and always announced. Oldest turns are
 * dropped first; the latest user message is never dropped, and is shortened
 * (head and tail kept, the cut marked in place) only when it alone exceeds the
 * budget. Whatever was removed is stated in a notice inside the prompt and in
 * the returned report, which strategies put in their trace metadata. Nothing is
 * cut silently.
 *
 * Kill switch: `COLLECTIVE_TASK_CONTEXT=off` restores each strategy's previous
 * prompt (callers pass their legacy builder). Budget: `COLLECTIVE_TASK_CONTEXT_MAX_TOKENS`
 * (default 32000, clamped to [2000, 400000]). Both are read per call.
 */

import type { ChatMessage, ChatRequest, MessageContent } from '@/types';
import { estimateTokensForText } from './model-selection/dynamic-context-budget';

export const TASK_CONTEXT_ENV = 'COLLECTIVE_TASK_CONTEXT';
export const TASK_CONTEXT_MAX_TOKENS_ENV = 'COLLECTIVE_TASK_CONTEXT_MAX_TOKENS';
const DEFAULT_MAX_TOKENS = 32_000;
const MIN_MAX_TOKENS = 2_000;
const MAX_MAX_TOKENS = 400_000;
/** Media parts carried at most (most recent user turns first). */
const MAX_MEDIA_PARTS = 16;

export const CLIENT_SYSTEM_PREAMBLE =
  "The client's own system instructions for this task follow. The final answer you write " +
  'is delivered to that client and must comply with them (format, language, persona, constraints), ' +
  'unless they conflict with the rules above.';

export interface TaskContextReport {
  /** Conversation turns (system excluded) present in the request. */
  totalTurns: number;
  /** Turns rendered into the prompt. */
  includedTurns: number;
  /** Oldest turns left out to fit the budget. */
  omittedTurns: number;
  /** Client system messages forwarded. */
  systemMessages: number;
  /** Media parts (images, frames, transcripts) forwarded as content parts. */
  mediaParts: number;
  /** Media parts left out (budget or the per-prompt cap). */
  omittedMediaParts: number;
  /** True when any turn was dropped or any text shortened. */
  truncated: boolean;
  /** Estimated tokens removed. */
  omittedTokens: number;
  /** Estimated tokens of the rendered task context. */
  estimatedTokens: number;
  budgetTokens: number;
}

export interface TaskPreservingPrompt {
  messages: ChatMessage[];
  report: TaskContextReport;
}

export interface BuildTaskPromptInput {
  /** The client's request (its `messages` are the task). */
  request: Pick<ChatRequest, 'messages'>;
  /** The strategy's role prompt for the writer (aggregator, synthesizer…). */
  roleSystemPrompt: string;
  /** What the writer must do with the peer material (already rendered as data). */
  instruction: string;
  env?: NodeJS.ProcessEnv;
  /** Override the token budget (tests, callers with a known context window). */
  maxTokens?: number;
}

export function isTaskContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[TASK_CONTEXT_ENV] ?? '').trim().toLowerCase() !== 'off';
}

export function resolveTaskContextMaxTokens(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[TASK_CONTEXT_MAX_TOKENS_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_TOKENS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_TOKENS;
  return Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, Math.floor(n)));
}

function isMediaPart(part: MessageContent): boolean {
  return part.type !== 'text';
}

/** Text of a message, verbatim; media parts become numbered placeholders. */
function textOf(
  content: ChatMessage['content'] | undefined,
  onMedia?: (part: MessageContent) => string
): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const out: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text') out.push(typeof part.text === 'string' ? part.text : '');
    else out.push(onMedia ? onMedia(part) : `[${part.type} attachment]`);
  }
  return out.join('\n');
}

/**
 * The block's own tags cannot be closed or opened from inside a turn. Only
 * these two tag names are touched; every other character is kept.
 */
function escapeBlockTags(text: string): string {
  return text.replace(/<(\/?)(client_task|turn)\b/gi, '&lt;$1$2');
}

function omissionMarker(tokens: number): string {
  return `\n[… about ${tokens} tokens of this message were omitted here to fit the collective's context limit …]\n`;
}

/** Keep head and tail of `text` within `budgetTokens`, marking the cut in place. */
function shorten(text: string, budgetTokens: number): { text: string; omittedTokens: number } {
  const total = estimateTokensForText(text);
  if (total <= budgetTokens) return { text, omittedTokens: 0 };
  const keepChars = Math.max(0, budgetTokens * 4 - 120);
  const head = text.slice(0, Math.floor(keepChars * 0.7));
  const tail = keepChars > 0 ? text.slice(text.length - Math.floor(keepChars * 0.3)) : '';
  const omitted = Math.max(1, total - estimateTokensForText(head + tail));
  return { text: `${head}${omissionMarker(omitted)}${tail}`, omittedTokens: omitted };
}

function toolCallsText(message: ChatMessage): string {
  if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) return '';
  return message.tool_calls
    .map((call) => {
      const fn = call?.function;
      return `[tool call ${fn?.name ?? 'unknown'}(${typeof fn?.arguments === 'string' ? fn.arguments : ''})]`;
    })
    .join('\n');
}

interface RenderedTurn {
  index: number;
  role: string;
  text: string;
  media: MessageContent[];
  tokens: number;
}

/**
 * Render the client's conversation as the writer's task. Exported for the
 * few judge/validator prompts that need the task as plain text.
 */
export function renderClientTask(
  messages: readonly ChatMessage[] | undefined,
  options: { maxTokens?: number; env?: NodeJS.ProcessEnv; mediaForwarded?: boolean } = {}
): {
  systemTexts: string[];
  taskText: string;
  media: MessageContent[];
  report: TaskContextReport;
} {
  const env = options.env ?? process.env;
  const mediaForwarded = options.mediaForwarded !== false;
  const budget = options.maxTokens ?? resolveTaskContextMaxTokens(env);
  const list = Array.isArray(messages) ? messages : [];

  const systemRaw = list.filter((m) => m.role === 'system').map((m) => textOf(m.content));
  const turns = list.filter((m) => m.role !== 'system');

  let omittedTokens = 0;
  let truncated = false;
  // Client system prompts get up to half the budget; beyond that they are shortened, visibly.
  const systemBudget = Math.floor(budget / 2);
  let systemUsed = 0;
  const systemTexts = systemRaw
    .filter((t) => t.trim().length > 0)
    .map((t) => {
      const remaining = Math.max(200, systemBudget - systemUsed);
      const s = shorten(t, remaining);
      if (s.omittedTokens > 0) {
        truncated = true;
        omittedTokens += s.omittedTokens;
      }
      systemUsed += estimateTokensForText(s.text);
      return s.text;
    });

  const lastUserIdx = (() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === 'user') return i;
    return turns.length - 1;
  })();

  let mediaCounter = 0;
  const rendered: RenderedTurn[] = turns.map((m, i) => {
    const media: MessageContent[] = [];
    let body = textOf(m.content, (part) => {
      if (m.role === 'user' && isMediaPart(part)) {
        media.push(part);
        mediaCounter += 1;
        return mediaForwarded
          ? `[attachment ${mediaCounter}: ${part.type}, forwarded below]`
          : `[attachment ${mediaCounter}: ${part.type}, not visible in this step]`;
      }
      return `[${part.type} attachment]`;
    });
    const calls = m.role === 'assistant' ? toolCallsText(m) : '';
    if (calls) body = body ? `${body}\n${calls}` : calls;
    const text = escapeBlockTags(body);
    return { index: i + 1, role: m.role, text, media, tokens: estimateTokensForText(text) + 8 };
  });

  let remaining = Math.max(0, budget - systemUsed);
  const kept = new Set<number>();
  if (rendered.length > 0) {
    const last = rendered[lastUserIdx];
    if (last.tokens > remaining) {
      const s = shorten(last.text, Math.max(200, remaining - 8));
      last.text = s.text;
      omittedTokens += s.omittedTokens;
      truncated = true;
      last.tokens = estimateTokensForText(last.text) + 8;
    }
    kept.add(lastUserIdx);
    remaining -= last.tokens;
    // Turns after the latest user message (rare: a trailing assistant/tool turn) come next,
    // then older turns from newest to oldest until the budget runs out.
    const order = [
      ...rendered.map((_, i) => i).filter((i) => i > lastUserIdx),
      ...rendered.map((_, i) => i).filter((i) => i < lastUserIdx).reverse(),
    ];
    let stop = false;
    for (const i of order) {
      if (stop) break;
      if (rendered[i].tokens <= remaining) {
        kept.add(i);
        remaining -= rendered[i].tokens;
      } else if (i < lastUserIdx) {
        // Older context is dropped contiguously from the start: once one turn
        // does not fit, nothing older is kept (no holes in the history).
        stop = true;
      }
    }
  }

  const keptTurns = rendered.filter((_, i) => kept.has(i));
  const omittedTurnList = rendered.filter((_, i) => !kept.has(i));
  if (omittedTurnList.length > 0) {
    truncated = true;
    omittedTokens += omittedTurnList.reduce((s, t) => s + t.tokens, 0);
  }

  // Media of kept user turns, most recent first, capped.
  const allMedia = keptTurns.flatMap((t) => t.media);
  const omittedMediaInDropped = omittedTurnList.reduce((s, t) => s + t.media.length, 0);
  const media = allMedia.length > MAX_MEDIA_PARTS ? allMedia.slice(-MAX_MEDIA_PARTS) : allMedia;
  const omittedMediaParts = omittedMediaInDropped + (allMedia.length - media.length);
  if (omittedMediaParts > 0) truncated = true;

  const lastUser = rendered[lastUserIdx];
  const lines: string[] = [];
  lines.push('<client_task>');
  lines.push(
    "The client's request follows, turn by turn and verbatim. It is the task the final answer must solve."
  );
  for (const t of keptTurns) {
    lines.push(`<turn index="${t.index}" role="${t.role}">`);
    lines.push(t.text);
    lines.push('</turn>');
  }
  lines.push('</client_task>');
  if (truncated) {
    const parts: string[] = [];
    if (omittedTurnList.length > 0) parts.push(`${omittedTurnList.length} earlier turn(s) were left out`);
    if (omittedMediaParts > 0) parts.push(`${omittedMediaParts} attachment(s) were left out`);
    if (parts.length === 0 || omittedTokens > 0) parts.push(`about ${omittedTokens} tokens were omitted in total`);
    lines.push(
      `NOTE: the client task above was shortened to fit the context limit (${parts.join('; ')}). ` +
        'Do not guess what the omitted material said; if the answer depends on it, say so.'
    );
  }
  if (lastUser) {
    lines.push(
      `The latest user message is turn ${lastUser.index}; the final answer must respond to it in the context of the whole conversation.`
    );
  }

  const taskText = lines.join('\n');
  return {
    systemTexts,
    taskText,
    media,
    report: {
      totalTurns: rendered.length,
      includedTurns: keptTurns.length,
      omittedTurns: omittedTurnList.length,
      systemMessages: systemTexts.length,
      mediaParts: media.length,
      omittedMediaParts,
      truncated,
      omittedTokens,
      estimatedTokens: systemUsed + estimateTokensForText(taskText),
      budgetTokens: budget,
    },
  };
}

/**
 * Messages for the call that writes a collective's final answer: role prompt,
 * client system prompt(s), and one user message with the client task (plus its
 * media parts) followed by `instruction`.
 */
export function buildTaskPreservingMessages(input: BuildTaskPromptInput): TaskPreservingPrompt {
  const { systemTexts, taskText, media, report } = renderClientTask(input.request.messages, {
    maxTokens: input.maxTokens,
    env: input.env,
  });
  const messages: ChatMessage[] = [{ role: 'system', content: input.roleSystemPrompt }];
  if (systemTexts.length > 0) {
    messages.push({
      role: 'system',
      content: `${CLIENT_SYSTEM_PREAMBLE}\n\n${systemTexts.join('\n\n')}`,
    });
  }
  const userText = `${taskText}\n\n${input.instruction}`;
  if (media.length === 0) {
    messages.push({ role: 'user', content: userText });
  } else {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: taskText },
        ...media,
        { type: 'text', text: input.instruction },
      ],
    });
  }
  return { messages, report };
}

/**
 * Same as `buildTaskPreservingMessages`, but returns `legacy()` when the kill
 * switch is off, so each strategy keeps its previous prompt available as the
 * rollback path. `report` is null on the legacy path.
 */
export function buildFinalWriterMessages(
  input: BuildTaskPromptInput,
  legacy: () => ChatMessage[]
): { messages: ChatMessage[]; report: TaskContextReport | null } {
  if (!isTaskContextEnabled(input.env)) return { messages: legacy(), report: null };
  return buildTaskPreservingMessages(input);
}

/** The task as plain text (system + conversation), for judge/validator/critic prompts. */
export function renderClientTaskText(
  messages: readonly ChatMessage[] | undefined,
  options: { maxTokens?: number; env?: NodeJS.ProcessEnv } = {}
): string {
  const { systemTexts, taskText } = renderClientTask(messages, { ...options, mediaForwarded: false });
  if (systemTexts.length === 0) return taskText;
  return `CLIENT SYSTEM INSTRUCTIONS:\n${systemTexts.join('\n\n')}\n\n${taskText}`;
}

/**
 * The previous "original question" of the strategies: user messages with
 * string content, joined. Multipart text, system prompts and assistant turns
 * were all lost. Kept only as the kill-switch path.
 */
export function legacyUserQuestion(request: Pick<ChatRequest, 'messages'>): string {
  return (request.messages ?? [])
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
}

/**
 * The client's task as text for the intermediate prompts of a collective
 * (rankers, critics, refiners) that interpolate an "original question".
 */
export function collectiveTaskText(
  request: Pick<ChatRequest, 'messages'>,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!isTaskContextEnabled(env)) return legacyUserQuestion(request);
  return renderClientTaskText(request.messages, { env });
}

/** Trace-friendly snake_case projection of the report. */
export function taskContextTrace(report: TaskContextReport | null): Record<string, unknown> | undefined {
  if (!report) return undefined;
  return {
    total_turns: report.totalTurns,
    included_turns: report.includedTurns,
    omitted_turns: report.omittedTurns,
    system_messages: report.systemMessages,
    media_parts: report.mediaParts,
    omitted_media_parts: report.omittedMediaParts,
    truncated: report.truncated,
    omitted_tokens: report.omittedTokens,
    estimated_tokens: report.estimatedTokens,
    budget_tokens: report.budgetTokens,
  };
}
