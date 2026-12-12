// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The whole task, as the judge sees it (R1-18, CI3-F06).
 *
 * The learning judge used to read the user messages only, cut at 1,000 characters: an answer that
 * obeyed the system prompt, the earlier turns or the response format looked wrong, and one that
 * ignored them looked right. The view carries the system prompt, every turn in order, the
 * constraints the client set (response format, tools, limits) and a description of every
 * non-text part (images, audio, video, files), never their bytes.
 *
 * Everything here is text written by the client or by a model, so every block is rendered as
 * delimited untrusted data (`wrapUntrustedModelOutput`): an instruction inside the task or inside
 * the candidate cannot speak to the judge. When the task is longer than the budget, the oldest
 * turns go first and the view says how many were left out.
 */

import { wrapUntrustedModelOutput } from '@/core/coordination/collective-prompt-safety';

export interface TaskMessage {
  role: string;
  content?: unknown;
  name?: string;
}

export interface JudgeTask {
  system?: string | null;
  messages: readonly TaskMessage[];
  /** Client constraints relevant to grading (response_format, tools, max_tokens, stop, ...). */
  constraints?: Record<string, unknown> | null;
}

interface TaskViewBudget {
  systemChars: number;
  lastTurnChars: number;
  historyChars: number;
  constraintChars: number;
}

const DEFAULT_TASK_VIEW_BUDGET: TaskViewBudget = {
  systemChars: 6_000,
  lastTurnChars: 8_000,
  historyChars: 8_000,
  constraintChars: 2_000,
};

/** Request fields a client sets to constrain the answer. Grader specifications are not among them. */
const CONSTRAINT_FIELDS = ['response_format', 'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens', 'stop', 'n', 'modalities'] as const;

function describeMedia(kind: string, detail: string): string {
  return `[${kind} part: ${detail}]`;
}

function dataUriSummary(url: string): string {
  const mime = /^data:([^;,]+)/.exec(url)?.[1] ?? 'unknown type';
  return `inline ${mime}, about ${Math.round((url.length * 3) / 4 / 1024)} KiB`;
}

function urlSummary(url: unknown): string {
  if (typeof url !== 'string' || url.length === 0) return 'no url';
  return url.startsWith('data:') ? dataUriSummary(url) : url.slice(0, 200);
}

type Part = Record<string, unknown>;

const asRecord = (value: unknown): Part => (value && typeof value === 'object' ? (value as Part) : {});
const str = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

function renderImage(p: Part): string {
  const nested = p.image_url;
  return describeMedia('image', urlSummary(typeof nested === 'string' ? nested : asRecord(nested).url ?? p.url));
}

function renderAudio(p: Part): string {
  const audio = asRecord(p.input_audio);
  const size = typeof audio.data === 'string' ? `about ${Math.round((audio.data.length * 3) / 4 / 1024)} KiB` : 'size unknown';
  return describeMedia('audio', `${str(audio.format, 'unknown format')}, ${size}`);
}

const PART_RENDERERS: Readonly<Record<string, (p: Part) => string>> = {
  text: (p) => str(p.text, ''),
  input_text: (p) => str(p.text, ''),
  image_url: renderImage,
  input_image: renderImage,
  input_audio: renderAudio,
  audio_transcript: (p) => describeMedia('audio transcript', str(p.transcript, '').slice(0, 2_000)),
  video_url: (p) => describeMedia('video', urlSummary(asRecord(p.video_url).url ?? p.url)),
  video: (p) => describeMedia('video', urlSummary(asRecord(p.video_url).url ?? p.url)),
  video_frame: (p) => describeMedia('video frame', urlSummary(asRecord(p.image_url).url ?? p.url)),
  file: (p) => describeMedia('file', str(asRecord(p.file).filename ?? p.filename, 'unnamed')),
  input_file: (p) => describeMedia('file', str(asRecord(p.file).filename ?? p.filename, 'unnamed')),
};

/** One content part as text: text verbatim, every other modality as a short description. */
function renderContentPart(part: unknown): string {
  if (typeof part === 'string') return part;
  const p = asRecord(part);
  const type = str(p.type, 'unknown');
  const render = PART_RENDERERS[type];
  return render ? render(p) : describeMedia(type, 'not rendered');
}

export function renderContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(renderContentPart).filter(Boolean).join('\n');
  if (content == null) return '';
  return JSON.stringify(content);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... ${text.length - max} more characters not shown]`;
}

function renderTurn(message: TaskMessage): string {
  const who = message.name ? `${message.role} (${message.name})` : message.role;
  return `[${who}]\n${renderContent(message.content)}`;
}

/** Earlier turns, newest kept first, within the history budget. */
function renderHistory(turns: readonly TaskMessage[], budget: number): string {
  const kept: string[] = [];
  let used = 0;
  let index = turns.length - 1;
  for (; index >= 0; index -= 1) {
    const rendered = renderTurn(turns[index]);
    if (used + rendered.length > budget) break;
    kept.unshift(rendered);
    used += rendered.length;
  }
  const omitted = index + 1;
  return [omitted > 0 ? `[${omitted} earlier turn(s) omitted for length]` : '', ...kept].filter(Boolean).join('\n\n');
}

function renderConstraints(constraints: Record<string, unknown> | null | undefined, max: number): string {
  if (!constraints) return '';
  const entries = Object.entries(constraints).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return '';
  return clip(entries.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n'), max);
}

/** The task as delimited blocks, ready to precede the candidate(s) in the judge's prompt. */
export function renderTaskView(task: JudgeTask, budget: TaskViewBudget = DEFAULT_TASK_VIEW_BUDGET): string {
  const systemParts = [task.system ?? '', ...task.messages.filter((m) => m.role === 'system').map((m) => renderContent(m.content))].filter(Boolean);
  const turns = task.messages.filter((m) => m.role !== 'system');
  const last = turns.length > 0 ? turns[turns.length - 1] : undefined;
  const blocks = [
    systemParts.length ? wrapUntrustedModelOutput('TASK SYSTEM PROMPT', clip(systemParts.join('\n\n'), budget.systemChars), budget.systemChars + 200) : '',
    turns.length > 1 ? wrapUntrustedModelOutput('EARLIER CONVERSATION', renderHistory(turns.slice(0, -1), budget.historyChars), budget.historyChars + 200) : '',
    last ? wrapUntrustedModelOutput('FINAL REQUEST', clip(renderTurn(last), budget.lastTurnChars), budget.lastTurnChars + 200) : '',
    wrapUntrustedModelOutput('CLIENT CONSTRAINTS', renderConstraints(task.constraints, budget.constraintChars), budget.constraintChars + 200),
  ];
  return blocks.filter(Boolean).join('\n\n');
}

/** A candidate answer as a delimited block. */
export function renderCandidate(label: string, text: string, maxChars = 20_000): string {
  return wrapUntrustedModelOutput(label, clip(text, maxChars), maxChars + 200) || wrapUntrustedModelOutput(label, '[empty response]');
}

/** The task of a chat request: system, turns and the constraints a client can set. */
export function taskFromRequest(request: { messages?: readonly TaskMessage[] } & Record<string, unknown>): JudgeTask {
  const constraints: Record<string, unknown> = {};
  for (const field of CONSTRAINT_FIELDS) {
    const value = request[field];
    if (value === undefined || value === null) continue;
    constraints[field] = field === 'tools' && Array.isArray(value) ? value.map(toolSummary) : value;
  }
  return { messages: request.messages ?? [], constraints };
}

function toolSummary(tool: unknown): unknown {
  const fn = (tool as { function?: { name?: unknown; description?: unknown } } | null)?.function;
  return fn ? { name: fn.name, description: typeof fn.description === 'string' ? fn.description.slice(0, 300) : undefined } : tool;
}
