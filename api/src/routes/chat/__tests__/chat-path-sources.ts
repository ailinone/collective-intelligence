// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Source of the chat execution paths, for the wiring tests that pin how the
 * route, the streaming paths and the shared execution envelope are put
 * together. The paths used to live in `chat-routes.ts` alone; their
 * cross-cutting cares now live in the execution envelope, so a pin that reads
 * only the route would miss half of each path.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..', '..');

export const CHAT_ROUTES_FILE = join(SRC, 'routes', 'chat', 'chat-routes.ts');
export const CHAT_STREAMING_HANDLER_FILE = join(SRC, 'routes', 'chat', 'chat-streaming-handler.ts');
export const CHAT_EXECUTION_ENVELOPE_FILE = join(SRC, 'services', 'chat-execution-envelope.ts');
export const SINGLE_MODEL_STREAM_FILE = join(
  SRC,
  'core',
  'orchestration',
  'streaming',
  'single-model-stream.ts'
);
export const FASTIFY_SSE_SINK_FILE = join(SRC, 'routes', 'chat', 'fastify-sse-sink.ts');

/**
 * Every file that makes up the chat execution paths, in execution order: the
 * route (admission, non-streaming), its streaming half (media redirect,
 * collective stream, single dispatch), the single-model stream, its SSE sink,
 * and the shared envelope.
 */
export const CHAT_PATH_FILES = [
  CHAT_ROUTES_FILE,
  CHAT_STREAMING_HANDLER_FILE,
  SINGLE_MODEL_STREAM_FILE,
  FASTIFY_SSE_SINK_FILE,
  CHAT_EXECUTION_ENVELOPE_FILE,
] as const;

export function readSingleModelStreamSource(): string {
  return readFileSync(SINGLE_MODEL_STREAM_FILE, 'utf8');
}

export function readChatRoutesSource(): string {
  return readFileSync(CHAT_ROUTES_FILE, 'utf8');
}

export function readChatExecutionEnvelopeSource(): string {
  return readFileSync(CHAT_EXECUTION_ENVELOPE_FILE, 'utf8');
}

/** The paths' files concatenated in {@link CHAT_PATH_FILES} order. */
export function readChatPathSource(): string {
  return CHAT_PATH_FILES.map((file) => readFileSync(file, 'utf8')).join('\n');
}
