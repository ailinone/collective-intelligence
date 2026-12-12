// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-file-invoker — wiring helper for `MediaConsensusStrategy`'s
 * universal-planner `fileInvoker` dep (2026-10-19). Bridges the structural
 * `FileInvokerLike` shape (per-call `userContext`/`requestId`) onto the
 * shared `createCapabilityInvoker` (whose `chatHandler`/`context` are fixed
 * at construction), so both production wiring sites (orchestration-engine's
 * memoized planner singleton and capabilities-routes' per-request planner)
 * share ONE implementation instead of duplicating closure plumbing.
 *
 * The chat handler is the recursion-safe single-model call documented in
 * capability-invoker.ts's `generateFile` (strategy:'single' — without it the
 * nested engine call re-detects the file-generation intent and recurses).
 */
import type { ChatRequest, ChatResponse, OrchestrationContext } from '@/types';
import { createCapabilityInvoker } from '@/core/orchestration/capability-invoker';
import { FileGenerationService } from '@/services/file-generation-service';
import { FilesService } from '@/services/files-service';
import type { FileInvokerLike } from './media-consensus-strategy';

export type ChatSingleCall = (
  chatRequest: ChatRequest,
  userContext: OrchestrationContext
) => Promise<ChatResponse>;

export function createMediaFileInvoker(executeChatSingle: ChatSingleCall): FileInvokerLike {
  const fileService = new FileGenerationService();
  // Zero-arg constructor; an unconfigured bucket surfaces later as a
  // per-artifact graceful fallback, NOT here as a construction failure
  // (same posture as the engine's own invoker wiring).
  const filesService = new FilesService();

  const buildInvoker = (userContext: OrchestrationContext) =>
    createCapabilityInvoker({
      chatHandler: async (messages, options) => {
        const chatRequest: ChatRequest = {
          messages,
          ...(options?.model ? { model: options.model } : {}),
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options?.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
          ...(options?.responseFormat
            ? { response_format: { type: options.responseFormat } }
            : {}),
          ...(options?.strategy ? { strategy: options.strategy as ChatRequest['strategy'] } : {}),
        };
        return executeChatSingle(chatRequest, userContext);
      },
      fileService,
      filesService,
      context: userContext,
    });

  return {
    async generateFile(options) {
      return buildInvoker(options.userContext).generateFile(options);
    },
    async storeArtifact(options) {
      return buildInvoker(options.userContext).storeArtifact(options);
    },
  };
}
