// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Route-side lifecycle of end-user memory for one request.
 *
 * prepareEndUserMemory() runs once, after authentication and the shared-key
 * gates and before execution. It stamps two server-only fields on the chat
 * request (any client-supplied value is discarded first):
 *  - `ailin_end_user`: the end-user subject, whenever one can be resolved
 *    (also used to partition the semantic cache);
 *  - `ailin_memory_scope`: present only when this request may read and write
 *    memory (feature on, real end user, not a shared key, no request or
 *    organization opt-out).
 *
 * It also captures, before any mutation, the final turn the end user wrote.
 * commit() persists that turn and nothing else, and the route calls it only
 * after the response completed successfully (after output moderation, never
 * for a blocked, degraded, failed or aborted response). Requests that cannot
 * use memory (guest, anonymous, free tier) never write: whatever they sent is
 * dropped when the request ends.
 */

import type { ChatRequest } from '@/types';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import { getSemanticMemoryStore } from './semantic-memory-store';
import {
  isMemoryContextEnabled,
  isRequestMemoryOptOut,
  isSharedIdentityRequest,
  resolveRequestMemorySubject,
} from './memory-scope-policy';
import { resolveEndUserIdentity, type EndUserIdentityInput } from './memory-subject';
import { isMemoryEnabledForOrganization } from './memory-org-settings';
import {
  MEMORY_PROVENANCE_END_USER_TURN,
  extractEndUserTurnForMemory,
  memoryMaxEntriesPerUser,
  prepareMemoryContent,
} from './memory-content-policy';
import {
  recordMemoryDiscard,
  recordMemoryWrite,
  type MemoryDiscardReason,
} from './memory-metrics';

const log = logger.child({ component: 'end-user-memory' });

export interface EndUserMemorySession {
  /** True when this request may read and write memory. */
  readonly allowed: boolean;
  /** Why memory is off for this request (undefined when allowed). */
  readonly discardReason?: MemoryDiscardReason;
  /** Persist the captured end-user turn. Fire-and-forget; safe to call once. */
  commit(): void;
}

const NO_MEMORY = (reason: MemoryDiscardReason): EndUserMemorySession => ({
  allowed: false,
  discardReason: reason,
  commit: () => undefined,
});

/** Remove server-only memory fields a client may have sent. */
export function stripClientMemoryFields(request: ChatRequest): void {
  delete request.ailin_memory_scope;
  delete request.ailin_end_user;
  if (request.ailin_memory !== undefined && typeof request.ailin_memory !== 'boolean') {
    delete request.ailin_memory;
  }
}

export async function prepareEndUserMemory(
  request: ChatRequest,
  identity: Omit<EndUserIdentityInput, 'endUserField'>
): Promise<EndUserMemorySession> {
  stripClientMemoryFields(request);

  const resolution = resolveEndUserIdentity({ ...identity, endUserField: request.user });
  if (resolution.ok) {
    request.ailin_end_user = resolution.identity;
  }

  const reason = await discardReason(request, identity.organizationId, resolution);
  if (reason) {
    recordMemoryDiscard(reason);
    return NO_MEMORY(reason);
  }
  if (!resolution.ok || !identity.organizationId) {
    recordMemoryDiscard('no_identity');
    return NO_MEMORY('no_identity');
  }

  const organizationId = identity.organizationId;
  request.ailin_memory_scope = {
    organizationId,
    subjectId: resolution.identity.subjectId,
    source: resolution.identity.source,
  };
  const turn = extractEndUserTurnForMemory(request);
  let committed = false;

  return {
    allowed: true,
    commit: () => {
      if (committed) return;
      committed = true;
      void persistTurn(request, organizationId, turn);
    },
  };
}

async function discardReason(
  request: ChatRequest,
  organizationId: string | undefined | null,
  resolution: ReturnType<typeof resolveEndUserIdentity>
): Promise<MemoryDiscardReason | null> {
  if (!isMemoryContextEnabled()) return 'disabled';
  if (isSharedIdentityRequest(request)) return 'shared_identity';
  if (isRequestMemoryOptOut(request)) return 'request_opt_out';
  if (!resolution.ok) return resolution.reason;
  if (!organizationId) return 'no_identity';
  if (!(await isMemoryEnabledForOrganization(organizationId))) return 'org_opt_out';
  return null;
}

async function persistTurn(
  request: ChatRequest,
  organizationId: string,
  turn: string | null
): Promise<void> {
  // Re-check at commit time: the scope must still be the one stamped above.
  const subjectId = resolveRequestMemorySubject(request, organizationId);
  if (!subjectId || !turn) {
    recordMemoryWrite('skipped_content');
    return;
  }
  const content = prepareMemoryContent(turn);
  if (!content) {
    recordMemoryWrite('skipped_content');
    return;
  }
  try {
    const store = getSemanticMemoryStore();
    await store.store({
      organizationId,
      userId: subjectId,
      type: 'episodic',
      content,
      importance: 0.5,
      metadata: {
        provenance: MEMORY_PROVENANCE_END_USER_TURN,
        subjectSource: request.ailin_memory_scope?.source,
      },
    });
    await store.enforceSubjectCap(organizationId, subjectId, memoryMaxEntriesPerUser());
    recordMemoryWrite('stored');
  } catch (error) {
    recordMemoryWrite('error');
    log.warn({ error: getErrorMessage(error) }, 'End-user memory write failed');
  }
}
