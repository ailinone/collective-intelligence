// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0005 (audit 2026-10-20): there is no inline moderation on the chat path —
 * user input, model output and tool arguments reach providers/tools unscreened.
 * The only moderation surface is the opt-in /v1/moderations endpoint.
 *
 * InlineModerationService screens texts against the tenant's enabled
 * ModerationPolicy and decides allow/block:
 *   - No enabled policy → allow, and the moderation provider is NOT called
 *     (zero cost for tenants that did not opt in).
 *   - action='block' + flagged → block (reason 'moderation_blocked').
 *   - action='flag'  + flagged → allow (annotate-only).
 *   - action='block' + provider error → block (FAIL-CLOSED — a broken
 *     classifier must not open the gate).
 *   - action='flag'  + provider error → blocked while the platform fails
 *     closed (MODERATION_FAIL_MODE, default `closed`); allowed only when the
 *     operator opened it. A tenant can harden the platform, never relax it.
 *   - enabled=false policies are ignored entirely.
 *
 * These cases run with the platform floor off so they isolate the tenant
 * layer; the floor and the fail modes have their own cases below.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  InlineModerationService,
  createCachedPolicyLoader,
  type InlineModerationDeps,
} from '@/services/inline-moderation-service';
import type { ModerationPolicyRecord } from '@/services/moderation-policy-service';

function makePolicy(overrides: Partial<ModerationPolicyRecord> = {}): ModerationPolicyRecord {
  return {
    id: 'pol_1',
    organizationId: 'org_1',
    name: 'default',
    thresholds: {},
    customCategories: [],
    action: 'block',
    enabled: true,
    createdAt: '2026-10-20T00:00:00Z',
    updatedAt: '2026-10-20T00:00:00Z',
    ...overrides,
  };
}

function makeBaseItem(overrides: { flagged?: boolean; categories?: Record<string, boolean> } = {}) {
  return {
    flagged: overrides.flagged ?? false,
    categories: overrides.categories ?? {},
    category_scores: { violence: overrides.flagged ? 0.99 : 0.01 },
  };
}

function makeDeps(overrides: Partial<InlineModerationDeps> = {}): InlineModerationDeps & {
  moderate: ReturnType<typeof vi.fn>;
  listPolicies: ReturnType<typeof vi.fn>;
} {
  const moderate = overrides.moderate ?? (async (inputs: string[]) => inputs.map(() => makeBaseItem()));
  const listPolicies =
    overrides.listPolicies ?? (async () => [makePolicy()]);
  const env = overrides.env ?? (() => ({ MODERATION_PLATFORM_FLOOR: 'off' }));
  return { moderate, listPolicies, env, moderateImages: overrides.moderateImages } as never;
}

function makeService(deps: ReturnType<typeof makeDeps>) {
  return new InlineModerationService(deps);
}

describe('InlineModerationService (V3-0005)', () => {
  it('no enabled policy → allow WITHOUT calling the moderation provider', async () => {
    const deps = makeDeps({ listPolicies: async () => [] });
    const moderate = vi.fn(deps.moderate);
    const svc = makeService({ ...deps, moderate });
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['hello world'],
    });
    expect(d.allowed).toBe(true);
    expect(moderate).not.toHaveBeenCalled();
  });

  it('disabled policy is ignored — provider not called', async () => {
    const deps = makeDeps({ listPolicies: async () => [makePolicy({ enabled: false })] });
    const moderate = vi.fn(deps.moderate);
    const svc = makeService({ ...deps, moderate });
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['hello world'],
    });
    expect(d.allowed).toBe(true);
    expect(moderate).not.toHaveBeenCalled();
  });

  it('block policy + flagged content → blocked with categories', async () => {
    const deps = makeDeps({
      moderate: async (inputs) => inputs.map(() => makeBaseItem({ flagged: true, categories: { violence: true } })),
    });
    const svc = makeService(deps);
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['something violent'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_blocked');
    expect(d.flaggedCategories).toContain('violence');
    expect(d.policyName).toBe('default');
  });

  it('flag-only policy + flagged content → allowed (annotate-only)', async () => {
    const deps = makeDeps({
      listPolicies: async () => [makePolicy({ action: 'flag' })],
      moderate: async (inputs) => inputs.map(() => makeBaseItem({ flagged: true })),
    });
    const svc = makeService(deps);
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'output',
      texts: ['flagged but only annotated'],
    });
    expect(d.allowed).toBe(true);
  });

  it('block policy + provider error → FAIL-CLOSED (blocked)', async () => {
    const deps = makeDeps({
      moderate: async () => {
        throw new Error('provider down');
      },
    });
    const svc = makeService(deps);
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'tool_args',
      texts: ['{"path": "/etc/passwd"}'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('flag-only policy + provider error → blocked while the platform fails closed (default)', async () => {
    const deps = makeDeps({
      listPolicies: async () => [makePolicy({ action: 'flag' })],
      moderate: async () => {
        throw new Error('provider down');
      },
    });
    const svc = makeService(deps);
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['anything'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('flag-only policy + provider error → allowed only when the operator opened the platform mode', async () => {
    const deps = makeDeps({
      listPolicies: async () => [makePolicy({ action: 'flag' })],
      moderate: async () => {
        throw new Error('provider down');
      },
      env: () => ({ MODERATION_PLATFORM_FLOOR: 'off', MODERATION_FAIL_MODE: 'open' }),
    });
    const svc = makeService(deps);
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['anything'],
    });
    expect(d.allowed).toBe(true);
  });

  it('a block policy fails closed even when the platform mode is open (the tenant only hardens)', async () => {
    const deps = makeDeps({
      moderate: async () => {
        throw new Error('provider down');
      },
      env: () => ({ MODERATION_PLATFORM_FLOOR: 'off', MODERATION_FAIL_MODE: 'open' }),
    });
    const d = await makeService(deps).screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['anything'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('empty text list → allow without provider call', async () => {
    const deps = makeDeps();
    const moderate = vi.fn(deps.moderate);
    const svc = makeService({ ...deps, moderate });
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: [] });
    expect(d.allowed).toBe(true);
    expect(moderate).not.toHaveBeenCalled();
  });
});

describe('platform floor and fail modes (R0-22)', () => {
  const flaggedMinors = (inputs: string[]) =>
    inputs.map(() => ({
      flagged: true,
      categories: { 'sexual/minors': true },
      category_scores: { 'sexual/minors': 0.99 },
    }));

  it('a tenant with NO policy is still screened by the floor and blocked on a floor category', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async (inputs) => flaggedMinors(inputs),
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_blocked');
    expect(d.policyName).toBe('platform_floor');
    expect(d.flaggedCategories).toContain('sexual/minors');
  });

  it('a flagged category outside the floor does not block a tenant without policy', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async (inputs) =>
          inputs.map(() => ({ flagged: true, categories: { violence: true }, category_scores: { violence: 0.9 } })),
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(true);
  });

  it('a tenant flag-only policy cannot relax the floor', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [makePolicy({ action: 'flag' })],
        moderate: async (inputs) => flaggedMinors(inputs),
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_blocked');
  });

  it('a tenant block policy hardens the floor with its own thresholds', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [makePolicy({ thresholds: { violence: 0.3 } })],
        moderate: async (inputs) =>
          inputs.map(() => ({ flagged: false, categories: {}, category_scores: { violence: 0.5 } })),
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(false);
    expect(d.flaggedCategories).toContain('violence');
  });

  it('the floor fails closed when the classifier errors, with no tenant policy at all', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async () => {
          throw new Error('classifier down');
        },
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('MODERATION_FAIL_MODE=open lets floor-only traffic through a classifier outage', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async () => {
          throw new Error('classifier down');
        },
        env: () => ({ MODERATION_FAIL_MODE: 'open' }),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(true);
  });

  it('an unreadable policy store blocks (closed) and degrades to the floor when open', async () => {
    const failing = async () => {
      throw new Error('db down');
    };
    const closed = await makeService(
      makeDeps({ listPolicies: failing, env: () => ({ MODERATION_PLATFORM_FLOOR: 'off' }) })
    ).screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(closed.allowed).toBe(false);
    expect(closed.reason).toBe('moderation_fail_closed');

    const open = await makeService(
      makeDeps({
        listPolicies: failing,
        env: () => ({ MODERATION_PLATFORM_FLOOR: 'off', MODERATION_FAIL_MODE: 'open' }),
      })
    ).screen({ organizationId: 'org_1', surface: 'input', texts: ['x'] });
    expect(open.allowed).toBe(true);
  });

  it('a classifier that returns fewer verdicts than inputs is a failure, not a pass', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async () => [],
        env: () => ({}),
      })
    );
    const d = await svc.screen({ organizationId: 'org_1', surface: 'input', texts: ['a', 'b'] });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('floor modes: off never screens, anonymous screens only guest traffic, floor surfaces are honoured', async () => {
    const moderate = vi.fn(async (inputs: string[]) => inputs.map(() => makeBaseItem()));
    const build = (env: Record<string, string>) =>
      makeService(makeDeps({ listPolicies: async () => [], moderate, env: () => env }));

    await build({ MODERATION_PLATFORM_FLOOR: 'off' }).screen({
      organizationId: 'o', surface: 'input', texts: ['x'],
    });
    expect(moderate).not.toHaveBeenCalled();

    await build({ MODERATION_PLATFORM_FLOOR: 'anonymous' }).screen({
      organizationId: 'o', surface: 'input', texts: ['x'],
    });
    expect(moderate).not.toHaveBeenCalled();

    await build({ MODERATION_PLATFORM_FLOOR: 'anonymous' }).screen({
      organizationId: 'o', surface: 'input', texts: ['x'], anonymous: true,
    });
    expect(moderate).toHaveBeenCalledTimes(1);

    // Default surfaces are input only: a tenant with no policy pays nothing on output.
    await build({}).screen({ organizationId: 'o', surface: 'output', texts: ['x'] });
    expect(moderate).toHaveBeenCalledTimes(1);
    await build({ MODERATION_FLOOR_SURFACES: 'input,output' }).screen({
      organizationId: 'o', surface: 'output', texts: ['x'],
    });
    expect(moderate).toHaveBeenCalledTimes(2);
  });

  it('MODERATION_FLOOR_THRESHOLD blocks a floor category by score even when the classifier left it unflagged', async () => {
    const svc = makeService(
      makeDeps({
        listPolicies: async () => [],
        moderate: async (inputs) =>
          inputs.map(() => ({ flagged: false, categories: {}, category_scores: { 'hate/threatening': 0.7 } })),
        env: () => ({ MODERATION_FLOOR_THRESHOLD: '0.6' }),
      })
    );
    const d = await svc.screen({ organizationId: 'o', surface: 'input', texts: ['x'] });
    expect(d.allowed).toBe(false);
  });
});

describe('media the classifier fleet cannot read (R0-22)', () => {
  it('audio / video / file parts are refused for a tenant whose policy blocks (auto)', async () => {
    const moderate = vi.fn(async (inputs: string[]) => inputs.map(() => makeBaseItem()));
    const svc = makeService(makeDeps({ moderate }));
    const d = await svc.screen({
      organizationId: 'org_1',
      surface: 'input',
      texts: ['describe this'],
      unscreenableMedia: ['audio'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_unscreenable_media');
  });

  it('are allowed under the floor alone (auto) and when the operator sets MODERATION_UNSCREENABLE_MEDIA=allow', async () => {
    const floorOnly = makeService(
      makeDeps({ listPolicies: async () => [], env: () => ({}) })
    );
    const a = await floorOnly.screen({
      organizationId: 'o', surface: 'input', texts: ['hi'], unscreenableMedia: ['file'],
    });
    expect(a.allowed).toBe(true);

    const allowTenant = makeService(
      makeDeps({ env: () => ({ MODERATION_PLATFORM_FLOOR: 'off', MODERATION_UNSCREENABLE_MEDIA: 'allow' }) })
    );
    const b = await allowTenant.screen({
      organizationId: 'o', surface: 'input', texts: ['hi'], unscreenableMedia: ['file'],
    });
    expect(b.allowed).toBe(true);
  });

  it('MODERATION_UNSCREENABLE_MEDIA=block refuses them even under the floor alone', async () => {
    const svc = makeService(
      makeDeps({ listPolicies: async () => [], env: () => ({ MODERATION_UNSCREENABLE_MEDIA: 'block' }) })
    );
    const d = await svc.screen({
      organizationId: 'o', surface: 'input', texts: [], unscreenableMedia: ['video'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_unscreenable_media');
  });

  it('images go to the image classifier and a flagged image blocks', async () => {
    const moderateImages = vi.fn(async (images: string[]) =>
      images.map(() => ({ flagged: true, categories: { violence: true }, category_scores: { violence: 0.95 } }))
    );
    const svc = makeService(makeDeps({ moderateImages }));
    const d = await svc.screen({
      organizationId: 'org_1', surface: 'input', texts: [], images: ['https://img.test/a.png'],
    });
    expect(moderateImages).toHaveBeenCalledWith(['https://img.test/a.png']);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_blocked');
  });

  it('an image classifier outage fails closed', async () => {
    const svc = makeService(
      makeDeps({
        moderateImages: async () => {
          throw new Error('no image-capable candidate');
        },
      })
    );
    const d = await svc.screen({
      organizationId: 'org_1', surface: 'input', texts: [], images: ['data:image/png;base64,AAAA'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_fail_closed');
  });

  it('with no image classifier wired, images count as unscreenable for a blocking tenant', async () => {
    const svc = makeService(makeDeps());
    const d = await svc.screen({
      organizationId: 'org_1', surface: 'input', texts: [], images: ['https://img.test/a.png'],
    });
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe('moderation_unscreenable_media');
  });
});

describe('policy list cache', () => {
  it('serves repeated reads of one organization from memory until the TTL passes', async () => {
    let clock = 1_000;
    const load = vi.fn(async (org: string) => [makePolicy({ organizationId: org })]);
    const cached = createCachedPolicyLoader(load, () => 5_000, () => clock);
    await cached('org_a');
    await cached('org_a');
    await cached('org_b');
    expect(load).toHaveBeenCalledTimes(2);
    clock += 5_001;
    await cached('org_a');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('ttl 0 disables it, and a failed read is never remembered', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue([]);
    const cached = createCachedPolicyLoader(load, () => 5_000);
    await expect(cached('org_a')).rejects.toThrow('db down');
    await expect(cached('org_a')).resolves.toEqual([]);
    expect(load).toHaveBeenCalledTimes(2);

    const off = vi.fn().mockResolvedValue([]);
    const uncached = createCachedPolicyLoader(off, () => 0);
    await uncached('org_a');
    await uncached('org_a');
    expect(off).toHaveBeenCalledTimes(2);
  });
});
