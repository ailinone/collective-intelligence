// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { ChatResponse } from '@/types';

/**
 * Where a streamed chat execution writes its frames. The engine decides what
 * to send and when; the sink knows the wire (SSE over an HTTP response in the
 * chat route, a recording buffer in tests).
 */
export interface ChatStreamSink {
  /** Commit the response headers. Called once, before the first frame. */
  open(): void;
  /** One completion chunk as a `data:` frame (branding is the sink's concern). */
  chunk(chunk: ChatResponse): void;
  /** An SSE comment line (`: <text>`), ignored by every consumer but logged by proxies. */
  comment(text: string): void;
  /** A raw `data:` frame for payloads that are not completion chunks. */
  rawFrame(payload: unknown): void;
  /** A terminal error frame. */
  error(error: Error): void;
  /** The `[DONE]` sentinel. */
  done(): void;
  /** Push buffered bytes to the client, when the transport buffers. */
  flush(): void;
  /** Close the response. */
  end(): void;
}
