// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Source-level pins for the wallet hold SETTLING wiring (P1-1/P1-2 of the
 * wallet review 2026-10-23).
 *
 * Why this exists
 * ───────────────
 * gateChatRequest reserves a hold before execution on every gated surface,
 * but only chat-routes settled it (holdId threading). The /v1/responses and
 * extended/ultra-thinking routes let the hold sit reserved until its family
 * TTL after every billed request — eating available balance and producing
 * spurious 402s under concurrency. The streaming identity fast-path in
 * chat-routes returned before any settle/release path ever ran. These pins
 * guard the route-side threading (string-grep style, mirroring
 * streaming-fastpath-billing-wiring.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const responsesCode = read('../../responses/responses-routes.ts');
const thinkingCode = read('../../extended-thinking/extended-thinking-routes.ts');
const chatCode = read('../chat-routes.ts') + '\n' + read('../chat-streaming-handler.ts');

describe('wallet hold settling wiring (source-level pins)', () => {
  it('both /v1/responses tracks carry the gate hold (streaming + non-streaming)', () => {
    // Two settling tracks plus two releases (a failed stream, a failed buffered
    // execution): a reservation never waits for its TTL.
    expect(responsesCode.match(/holdId: walletHoldId,/g)?.length).toBe(4);
    expect(responsesCode.match(/await releaseChatHold\(\{/g)?.length).toBe(2);
    // The gate captures the hold id right where it is taken, both sites.
    expect(responsesCode.match(/walletHoldId = walletGate\.holdId;/g)?.length).toBe(2);
    // Streaming threading: hold id reaches createStreamingResponse.
    const streamCallAt = responsesCode.indexOf('await responsesService.createStreamingResponse(');
    expect(streamCallAt).toBeGreaterThan(-1);
    const streamCallBlock = responsesCode.slice(streamCallAt, streamCallAt + 300);
    expect(streamCallBlock).toContain('walletHoldId');
  });

  it('both thinking routes (extended + ultra) settle the gate hold', () => {
    expect(thinkingCode.match(/holdId: walletHoldId,/g)?.length).toBe(2);
    expect(thinkingCode.match(/walletHoldId = walletGate\.holdId;/g)?.length).toBe(2);
  });

  it('the identity fast-path releases the hold before responding (P1-2)', () => {
    const fastPathAt = chatCode.indexOf('if (isAilinIdentityQuestion(lastUserTurn)) {');
    expect(fastPathAt).toBeGreaterThan(-1);
    const block = chatCode.slice(fastPathAt, chatCode.indexOf('setupSSEHeaders(reply);', fastPathAt));
    expect(block).toContain('await releaseChatHold({');
    expect(block).toContain('holdId: walletHoldId,');
    expect(block).toContain('billingOrganizationId ?? organizationId');
  });
});
