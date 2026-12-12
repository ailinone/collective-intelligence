// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 Fase B — admission gate for chat completion input.
 *
 * Route glue over the shared inference moderation gate
 * (`inference-moderation-gate.ts`): screens everything the request sends to a
 * model, in any role and any content shape, and maps a block / fail-closed
 * decision to the structured error the admission corridor expects (same shape
 * as the target-policy / wallet gates). Lives BEFORE gateChatRequest in the
 * route so a blocked request never leaves a billing hold behind.
 */

import {
  screenInferenceInput,
  type ModerationGateRejection,
} from '@/services/inference-moderation-gate';

export type { ModerationGateRejection };

export interface ChatInputForModeration {
  organizationId: string;
  /** The end user's billing organization, when it differs: its policy applies too. */
  billingOrganizationId?: string | null;
  requestId?: string;
  anonymous?: boolean;
  messages: ReadonlyArray<unknown>;
}

export async function screenChatInput(
  input: ChatInputForModeration
): Promise<ModerationGateRejection | null> {
  return screenInferenceInput({
    organizationId: input.organizationId,
    additionalOrganizationIds: [input.billingOrganizationId],
    requestId: input.requestId,
    route: 'chat',
    anonymous: input.anonymous,
    messages: input.messages,
  });
}
