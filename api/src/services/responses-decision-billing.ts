// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * responses-decision-billing.ts — the billing markers of a /v1/responses
 * request, set server-side exactly as /v1/chat/completions sets them.
 *
 * /v1/responses only carried the tier of a sold alias. A collective `strategy`
 * or an automatic decision (`model: 'auto'`, no model, a tier-less virtual
 * profile) ran with no hold and no debit there, while the same request on chat
 * was billed. Both routes now bind the same markers (chat-billing-cell.ts):
 * the collective cell at the family floor, else the automatic-decision marker
 * billed at the real cost of what executed. Without `max_cost`, the wallet gate
 * then holds the implicit ceiling (auto-implicit-ceiling.ts).
 *
 * The shared platform keys never reach /v1/responses (the free-tier key is
 * refused by its preHandler and the anonymous guest key inline), and the
 * per-user ailin-auto plan path exists only on chat, so no exemption applies.
 *
 * Rollback: RESPONSES_DECISION_BILLING_ENABLED=false (the chat flags
 * CHAT_COLLECTIVE_BILLING_CELL_ENFORCED and CHAT_AUTO_BILLING_ENFORCED also
 * apply here).
 */

import {
  bindAutoDecisionBilling,
  bindServerBillingCell,
  type AutoDecisionBinding,
  type BillingCellBinding,
} from '@/services/chat-billing-cell';
import type { ChatRequest } from '@/types';

export function isResponsesDecisionBillingEnabled(): boolean {
  return process.env.RESPONSES_DECISION_BILLING_ENABLED?.trim().toLowerCase() !== 'false';
}

export type ResponsesBillingBinding =
  | { kind: 'disabled' }
  | { kind: 'rejected'; status: number; body: { error: { code: string; message: string } } }
  | { kind: 'bound'; cell: BillingCellBinding; auto: AutoDecisionBinding };

/** Mutates `req` (the request the wallet gate and the engine see). Run before the wallet gate. */
export function bindResponsesDecisionBilling(req: ChatRequest): ResponsesBillingBinding {
  if (!isResponsesDecisionBillingEnabled()) {
    delete req.ailin_auto_billing;
    return { kind: 'disabled' };
  }
  const cell = bindServerBillingCell(req);
  if (cell.kind === 'rejected') {
    return { kind: 'rejected', status: cell.status, body: cell.body };
  }
  const auto = bindAutoDecisionBilling(req);
  return { kind: 'bound', cell, auto };
}

export type ResponsesBillingCarrier = Pick<
  ChatRequest,
  'ailin_tier' | 'ailin_tier_rate' | 'ailin_auto_billing' | 'max_cost' | 'ailin_alias'
>;

/**
 * The server-set billing fields of `req`: what the debit must see to charge the
 * hold the gate reserved, and what a rebuilt request (the streaming path) must
 * carry to execute under the same budget.
 */
export function responsesBillingCarrier(req: ChatRequest): ResponsesBillingCarrier {
  const carrier: ResponsesBillingCarrier = {};
  if (req.ailin_tier && req.ailin_tier_rate) {
    carrier.ailin_tier = req.ailin_tier;
    carrier.ailin_tier_rate = req.ailin_tier_rate;
  }
  if (req.ailin_auto_billing) carrier.ailin_auto_billing = req.ailin_auto_billing;
  if (typeof req.max_cost === 'number') carrier.max_cost = req.max_cost;
  if (req.ailin_alias) carrier.ailin_alias = req.ailin_alias;
  return carrier;
}
