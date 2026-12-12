// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { FastifyReply } from 'fastify';
import type { ChatStreamSink } from '@/core/orchestration/streaming/stream-sink';
import type { BrandingOptions } from '@/utils/branding';
import { sendSSEChunk, sendSSEDone, sendSSEError, setupSSEHeaders } from '@/utils/sse';

/** The chat route's SSE transport for a streamed execution. */
export function createFastifySseSink(
  reply: FastifyReply,
  brandingOptions?: BrandingOptions
): ChatStreamSink {
  return {
    open: () => setupSSEHeaders(reply),
    chunk: (chunk) => sendSSEChunk(reply, chunk, brandingOptions),
    comment: (text) => {
      reply.raw.write(`: ${text}\n\n`);
    },
    rawFrame: (payload) => {
      reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
    },
    error: (error) => sendSSEError(reply, error),
    done: () => sendSSEDone(reply),
    flush: () => {
      const raw = reply.raw as typeof reply.raw & { flush?: () => void };
      if (typeof raw.flush === 'function') {
        raw.flush();
      }
    },
    end: () => {
      reply.raw.end();
    },
  };
}
