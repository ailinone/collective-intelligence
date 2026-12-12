// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 Fase D — output moderation gate for non-streaming completions.
 *
 * Screens the final model response against the effective moderation policy
 * (platform floor layered with the tenant's ModerationPolicy) before the
 * response is returned or billed. Streaming responses go through
 * `StreamOutputModerator` (see `inference-moderation-gate.ts`).
 */

import {
  screenInferenceOutput,
  type ModerationGateRejection,
  type ModerationRoute,
} from '@/services/inference-moderation-gate';

export type { ModerationGateRejection };

export interface ChatOutputForModeration {
  organizationId: string;
  billingOrganizationId?: string | null;
  requestId?: string;
  anonymous?: boolean;
  route?: ModerationRoute;
  responseText: string;
}

export async function screenChatOutput(
  input: ChatOutputForModeration
): Promise<ModerationGateRejection | null> {
  return screenInferenceOutput({
    organizationId: input.organizationId,
    additionalOrganizationIds: [input.billingOrganizationId],
    requestId: input.requestId,
    route: input.route ?? 'chat',
    anonymous: input.anonymous,
    responseText: input.responseText,
  });
}
