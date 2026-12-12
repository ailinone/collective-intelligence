// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 Fase D / R0-22 — chat output moderation gate (non-streaming).
 *
 * The final model response is screened against the effective policy AFTER
 * provider execution but BEFORE it is returned (or billed). A blocked decision
 * maps to the structured 400 `content_moderation_blocked`, a moderation outage
 * to a 503. Streamed responses are windowed instead (stream-output-veto.test).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const resolvePolicyMock = vi.fn();
const evaluateMock = vi.fn();

vi.mock('@/services/inline-moderation-service', async () => {
  const actual = await vi.importActual<typeof import('@/services/inline-moderation-service')>(
    '@/services/inline-moderation-service'
  );
  return {
    ...actual,
    inlineModerationService: {
      resolvePolicy: (...args: unknown[]) => resolvePolicyMock(...args),
      evaluate: (...args: unknown[]) => evaluateMock(...args),
    },
  };
});

import { screenChatOutput } from '@/services/chat-output-moderation-gate';

const POLICY = { name: 'default', tenant: null, floor: null, failClosed: true, tenantBlocks: true };

beforeEach(() => {
  resolvePolicyMock.mockReset().mockResolvedValue(POLICY);
  evaluateMock.mockReset().mockResolvedValue({ allowed: true, flaggedCategories: [] });
});

describe('screenChatOutput (V3-0005, R0-22)', () => {
  it('allowed → null (response proceeds)', async () => {
    const gate = await screenChatOutput({
      organizationId: 'org_1',
      requestId: 'req_1',
      responseText: 'a perfectly fine answer',
    });
    expect(gate).toBeNull();
    expect(evaluateMock).toHaveBeenCalledWith(
      POLICY,
      expect.objectContaining({
        organizationId: 'org_1',
        surface: 'output',
        texts: ['a perfectly fine answer'],
      })
    );
  });

  it('blocked output → structured 400 content_moderation_blocked', async () => {
    evaluateMock.mockResolvedValue({
      allowed: false,
      reason: 'moderation_blocked',
      policyName: 'default',
      flaggedCategories: ['violence'],
    });
    const gate = await screenChatOutput({ organizationId: 'org_1', responseText: 'harmful content' });
    expect(gate?.status).toBe(400);
    expect(gate?.body.error.code).toBe('content_moderation_blocked');
  });

  it('empty response text → allow without calling the service', async () => {
    const gate = await screenChatOutput({ organizationId: 'org_1', responseText: '' });
    expect(gate).toBeNull();
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it('a classifier outage never returns the response: 503', async () => {
    evaluateMock.mockResolvedValue({ allowed: false, reason: 'moderation_fail_closed', flaggedCategories: [] });
    const gate = await screenChatOutput({ organizationId: 'org_1', responseText: 'x' });
    expect(gate?.status).toBe(503);
  });

  it('gate crash → fail closed', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('boom'));
    const gate = await screenChatOutput({ organizationId: 'org_1', responseText: 'x' });
    expect(gate?.status).toBe(503);
  });
});
