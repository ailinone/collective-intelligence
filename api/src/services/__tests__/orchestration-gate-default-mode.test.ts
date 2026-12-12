// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `defaultMode` on the orchestration gate (S0-04): a route wired after the staged
 * shadow -> enforce rollout was designed starts in `enforce`, while the operator's
 * switches keep the last word and the global default is unchanged.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { checkQuotaMock, evaluateGovernanceMock } = vi.hoisted(() => ({
  checkQuotaMock: vi.fn(),
  evaluateGovernanceMock: vi.fn(),
}));

vi.mock('@/services/quota-service', () => ({ checkQuota: checkQuotaMock }));
vi.mock('@/services/org-governance-service', () => ({ evaluateGovernance: evaluateGovernanceMock }));
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn() }));

const { evaluateOrchestrationGate, resolveGateMode, DEFAULT_GATE_MODE, __resetOrchestrationGateCaches } =
  await import('../orchestration-gate');

const DENIED_QUOTA = {
  allowed: false,
  reason: 'Quota limits exceeded',
  remaining: { requests: -1 },
  resetAt: '2026-12-01',
};

function input(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: 'org-1',
    userId: 'user-1',
    endpoint: '/v1/images/generations',
    requestId: 'req-1',
    ...overrides,
  } as Parameters<typeof evaluateOrchestrationGate>[0];
}

beforeEach(() => {
  checkQuotaMock.mockReset().mockResolvedValue(DENIED_QUOTA);
  evaluateGovernanceMock.mockReset().mockResolvedValue({ allowed: true });
  vi.unstubAllEnvs();
  __resetOrchestrationGateCaches();
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetOrchestrationGateCaches();
});

describe('orchestration gate defaultMode', () => {
  it('the global default is still shadow: nothing existing changes', () => {
    expect(DEFAULT_GATE_MODE).toBe('shadow');
    expect(resolveGateMode('/v1/responses')).toBe('shadow');
  });

  it('a caller-supplied fallback applies only while ORCHESTRATION_GATE_MODE is unset', () => {
    expect(resolveGateMode('/v1/images/generations', 'enforce')).toBe('enforce');
    vi.stubEnv('ORCHESTRATION_GATE_MODE', 'shadow');
    expect(resolveGateMode('/v1/images/generations', 'enforce')).toBe('shadow');
    vi.stubEnv('ORCHESTRATION_GATE_MODE', 'off');
    expect(resolveGateMode('/v1/images/generations', 'enforce')).toBe('off');
  });

  it('with defaultMode: enforce an over-quota organization is DENIED (429)', async () => {
    const result = await evaluateOrchestrationGate(input({ defaultMode: 'enforce' }));
    expect(result).toMatchObject({ allowed: false, status: 429 });
  });

  it('without it the same call is only a shadow denial: allowed, as before', async () => {
    const result = await evaluateOrchestrationGate(input());
    expect(result).toMatchObject({ allowed: true, shadowDenial: { code: 'quota_exceeded', status: 429 } });
  });

  it('an explicit ORCHESTRATION_GATE_MODE=shadow still wins: the operator can roll a route back', async () => {
    vi.stubEnv('ORCHESTRATION_GATE_MODE', 'shadow');
    const result = await evaluateOrchestrationGate(input({ defaultMode: 'enforce' }));
    expect(result).toMatchObject({ allowed: true, shadowDenial: { status: 429 } });
  });

  it('off remains the kill switch whatever the caller asks for', async () => {
    vi.stubEnv('ORCHESTRATION_GATE_MODE', 'off');
    const result = await evaluateOrchestrationGate(input({ defaultMode: 'enforce' }));
    expect(result).toEqual({ allowed: true });
    expect(checkQuotaMock).not.toHaveBeenCalled();
  });
});
