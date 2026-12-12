// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Content extraction for moderation (R0-22).
 *
 * The moderation gate used to read only `message.content` when it was a plain
 * string of a `user` message, so the same text sent as a list of content parts
 * (`[{ "type": "text", "text": ... }]`), as a `system`/`assistant`/`tool`
 * message, inside tool-call arguments or through the Responses API shape never
 * reached the classifier. This module flattens every client-supplied shape into
 * the text that goes to the classifier and the media references that cannot be
 * read as text.
 *
 * Pure: no I/O, no environment reads except through the passed limits.
 */

import { createHash } from 'node:crypto';
import {
  readChunkChars,
  readMaxChunks,
  readMaxImageRefChars,
  readMaxImages,
} from '@/services/moderation-config';

export type MediaKind = 'image' | 'audio' | 'video' | 'file';

export interface ExtractedModerationContent {
  /** Every text fragment, in request order, deduplicated by the packer. */
  texts: string[];
  /** Image references (URL or data URL) the classifier fleet can read. */
  images: string[];
  /** Media the platform has no classifier for (audio, video, files, oversized images). */
  unscreenableMedia: MediaKind[];
}

const MAX_DEPTH = 6;
const MAX_PARTS = 5000;

const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text', 'refusal', 'summary_text']);
const IMAGE_PART_TYPES = new Set(['image_url', 'input_image', 'image', 'output_image']);
const AUDIO_PART_TYPES = new Set(['input_audio', 'audio', 'audio_url', 'output_audio']);
const VIDEO_PART_TYPES = new Set(['video_url', 'input_video', 'video']);
const FILE_PART_TYPES = new Set(['file', 'input_file', 'document']);

/** Keys of a free-form request body that carry user text outside `messages`. */
export const BODY_TEXT_KEYS: readonly string[] = [
  'input',
  'prompt',
  'text',
  'task',
  'instructions',
  'query',
  'content',
  'system',
  'additional_instructions',
  'additional_messages',
  'tool_outputs',
  'negative_prompt',
  'transcript',
];

interface Collector {
  texts: string[];
  images: string[];
  unscreenable: MediaKind[];
  parts: number;
}

function newCollector(): Collector {
  return { texts: [], images: [], unscreenable: [], parts: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pushText(c: Collector, value: unknown): void {
  if (typeof value !== 'string') return;
  if (value.trim().length === 0) return;
  c.texts.push(value);
}

function imageReference(part: Record<string, unknown>): string | undefined {
  const direct = part.image_url ?? part.image;
  if (typeof direct === 'string') return direct;
  if (isRecord(direct)) {
    if (typeof direct.url === 'string') return direct.url;
    if (typeof direct.data === 'string') {
      const mediaType = typeof direct.media_type === 'string' ? direct.media_type : 'image/png';
      return `data:${mediaType};base64,${direct.data}`;
    }
  }
  const source = part.source;
  if (isRecord(source)) {
    if (typeof source.url === 'string') return source.url;
    if (typeof source.data === 'string') {
      const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png';
      return `data:${mediaType};base64,${source.data}`;
    }
  }
  return undefined;
}

function collectPart(c: Collector, part: unknown, depth: number): void {
  if (depth > MAX_DEPTH || c.parts++ > MAX_PARTS) return;
  if (typeof part === 'string') {
    pushText(c, part);
    return;
  }
  if (Array.isArray(part)) {
    for (const item of part) collectPart(c, item, depth + 1);
    return;
  }
  if (!isRecord(part)) return;

  const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';

  if (IMAGE_PART_TYPES.has(type)) {
    const ref = imageReference(part);
    if (ref) c.images.push(ref);
    else c.unscreenable.push('image');
    return;
  }
  if (AUDIO_PART_TYPES.has(type)) {
    c.unscreenable.push('audio');
    pushText(c, part.transcript);
    return;
  }
  if (VIDEO_PART_TYPES.has(type)) {
    c.unscreenable.push('video');
    return;
  }
  if (FILE_PART_TYPES.has(type)) {
    c.unscreenable.push('file');
    return;
  }

  // Anthropic-style blocks and generic parts: any text-bearing field is text.
  if (typeof part.text === 'string') pushText(c, part.text);
  if (TEXT_PART_TYPES.has(type) && typeof part.text !== 'string') {
    collectPart(c, part.text, depth + 1);
  }
  if (type === 'tool_use' || type === 'function_call' || type === 'tool_call') {
    if (typeof part.arguments === 'string') pushText(c, part.arguments);
    if (part.input !== undefined) pushText(c, safeJson(part.input));
  }
  if (type === 'tool_result' || type === 'function_call_output') {
    collectPart(c, part.content ?? part.output, depth + 1);
  } else if (part.content !== undefined) {
    // Any other wrapper (a Responses `message` item, an untyped part) holds parts in `content`.
    collectPart(c, part.content, depth + 1);
  }
  if (typeof part.refusal === 'string') pushText(c, part.refusal);
  // `{ type: 'text', text: { value } }` (Assistants / Threads message parts).
  if (typeof part.value === 'string') pushText(c, part.value);
  // `{ tool_call_id, output }` (threads submit_tool_outputs).
  if (typeof part.output === 'string' && type !== 'function_call_output') pushText(c, part.output);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function collectMessage(c: Collector, message: unknown): void {
  if (!isRecord(message)) {
    collectPart(c, message, 0);
    return;
  }
  collectPart(c, message.content, 0);
  const toolCalls = message.tool_calls;
  if (Array.isArray(toolCalls)) {
    for (const call of toolCalls) {
      if (!isRecord(call)) continue;
      const fn = isRecord(call.function) ? call.function : call;
      if (typeof fn.arguments === 'string') pushText(c, fn.arguments);
      else if (fn.arguments !== undefined) pushText(c, safeJson(fn.arguments));
    }
  }
  if (isRecord(message.function_call) && typeof message.function_call.arguments === 'string') {
    pushText(c, message.function_call.arguments);
  }
  // Responses API item shape: { type: 'message', content: [...] } / { type: 'function_call_output', output }
  if (message.type !== undefined && message.content === undefined) {
    collectPart(c, message, 0);
  }
}

function finish(c: Collector): ExtractedModerationContent {
  const maxImages = readMaxImages();
  const maxRefChars = readMaxImageRefChars();
  const images: string[] = [];
  const unscreenable = [...c.unscreenable];
  for (const ref of c.images) {
    if (images.length >= maxImages || ref.length > maxRefChars) {
      unscreenable.push('image');
      continue;
    }
    images.push(ref);
  }
  return { texts: c.texts, images, unscreenableMedia: unscreenable };
}

/** Chat-shaped messages (OpenAI chat, Anthropic blocks, Responses items). */
export function extractMessagesContent(
  messages: ReadonlyArray<unknown> | undefined | null,
  extraTexts: ReadonlyArray<string | undefined> = []
): ExtractedModerationContent {
  const c = newCollector();
  for (const message of messages ?? []) collectMessage(c, message);
  for (const extra of extraTexts) pushText(c, extra);
  return finish(c);
}

/**
 * Free-form request body of a non-chat route (`input`, `prompt`, `task`,
 * `instructions`, ...). `messages` is read with the chat rules.
 */
export function extractBodyContent(body: unknown): ExtractedModerationContent {
  const c = newCollector();
  if (!isRecord(body)) {
    pushText(c, body);
    return finish(c);
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) collectMessage(c, message);
  }
  for (const key of BODY_TEXT_KEYS) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (key === 'additional_messages' && Array.isArray(value)) {
      for (const message of value) collectMessage(c, message);
      continue;
    }
    collectPart(c, value, 0);
  }
  return finish(c);
}

export interface PackedText {
  chunks: string[];
  /** More text than `maxChunks` windows: `chunks` holds only the most recent. */
  overflow: boolean;
}

/**
 * Deduplicate, then pack fragments into windows of at most `chunkChars`.
 * Fragments longer than a window are split with a small overlap so a phrase on
 * a boundary is still seen whole by one window.
 */
export function packModerationTexts(
  texts: ReadonlyArray<string>,
  limits: { chunkChars?: number; maxChunks?: number } = {}
): PackedText {
  const chunkChars = limits.chunkChars ?? readChunkChars();
  const maxChunks = limits.maxChunks ?? readMaxChunks();
  const overlap = Math.min(200, Math.floor(chunkChars / 10));

  const seen = new Set<string>();
  const windows: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.length > 0) windows.push(current);
    current = '';
  };

  for (const raw of texts) {
    const text = raw.trim();
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    if (text.length > chunkChars) {
      flush();
      const step = Math.max(1, chunkChars - overlap);
      for (let start = 0; start < text.length; start += step) {
        windows.push(text.slice(start, start + chunkChars));
        if (start + chunkChars >= text.length) break;
      }
      continue;
    }
    if (current.length > 0 && current.length + 1 + text.length > chunkChars) flush();
    current = current.length > 0 ? `${current}\n${text}` : text;
  }
  flush();

  if (windows.length <= maxChunks) return { chunks: windows, overflow: false };
  return { chunks: windows.slice(windows.length - maxChunks), overflow: true };
}

/** Stable digest of a moderation input, used as a classifier-verdict cache key. */
export function moderationInputDigest(text: string, images: ReadonlyArray<string> = []): string {
  const hash = createHash('sha256');
  hash.update(text);
  for (const image of images) {
    hash.update('\u0000');
    hash.update(image);
  }
  return hash.digest('hex');
}
