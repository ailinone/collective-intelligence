// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Inline Moderation Service (V3-0005, audit 2026-10-20; R0-22)
 *
 * Screens content on the inference path (user input, model output, tool
 * arguments) against ONE effective policy per request: the platform floor
 * layered with the tenant's enabled ModerationPolicy. A tenant can only
 * harden the floor (stricter thresholds, `block` instead of `flag`, extra
 * custom categories); it can never relax it.
 *
 * Decision semantics:
 *   - Neither a tenant policy nor the floor applies → allow; the classifier
 *     is never called (zero cost).
 *   - A tenant `block` policy flags, or a floor category is flagged → block
 *     (`moderation_blocked`).
 *   - A tenant `flag` policy flags and no floor category fired → allow
 *     (annotate-only).
 *   - The classifier or the policy store fails → `moderation_fail_closed`
 *     (block) unless `MODERATION_FAIL_MODE=open`; a tenant `block` policy fails
 *     closed regardless of the platform mode.
 *   - Audio, video and file parts, and images the classifier fleet cannot
 *     read → `moderation_unscreenable_media` when the tenant policy blocks (see
 *     `MODERATION_UNSCREENABLE_MEDIA`).
 *   - `enabled=false` tenant policies are ignored entirely.
 *
 * The classification itself reuses the production moderation fleet
 * (`ModerationsOrchestrationService.moderateContent`, capability-ranked with
 * fallback) and the policy layering (`applyPolicy` from
 * moderation-policy-service) — no new taxonomy or second classifier.
 */

import type {
  BaseModerationItem,
  LayeredModerationItem,
  ModerationPolicyRecord,
} from '@/services/moderation-policy-service';
import {
  applyPolicy,
  applyPolicyToItem,
  listPolicies,
} from '@/services/moderation-policy-service';
import { ModerationsOrchestrationService } from '@/services/moderations-orchestration-service';
import {
  readFailMode,
  readFloorCategories,
  readFloorMode,
  readFloorSurfaces,
  readFloorThreshold,
  readUnscreenableMediaMode,
  type ModerationSurfaceName,
} from '@/services/moderation-config';
import { moderationInputDigest, type MediaKind } from '@/services/moderation-content';
import type { OrchestrationContext } from '@/types';
import { logger } from '@/utils/logger';

const log = logger.child({ service: 'inline-moderation' });

export type ModerationSurface = ModerationSurfaceName;

export type ModerationDenyReason =
  | 'moderation_blocked'
  | 'moderation_fail_closed'
  | 'moderation_unscreenable_media'
  | 'moderation_input_too_large';

export interface InlineModerationDecision {
  allowed: boolean;
  /** Present when blocked: why. */
  reason?: ModerationDenyReason;
  /** Present when blocked. */
  policyName?: string;
  flaggedCategories: string[];
}

export interface InlineModerationDeps {
  listPolicies: (organizationId: string) => Promise<ModerationPolicyRecord[]>;
  moderate: (inputs: string[]) => Promise<BaseModerationItem[]>;
  /** Image classifier. Absent = images cannot be read and count as unscreenable. */
  moderateImages?: (images: string[]) => Promise<BaseModerationItem[]>;
  /** Environment source; defaults to `process.env`, read on every call. */
  env?: () => Record<string, string | undefined>;
}

export interface ScreenParams {
  organizationId: string;
  surface: ModerationSurface;
  texts: string[];
  requestId?: string;
  images?: string[];
  unscreenableMedia?: MediaKind[];
  /** Anonymous (guest key) traffic: covered by the floor even in `anonymous` mode. */
  anonymous?: boolean;
}

/** What applies to one request after layering the floor and the tenant policy. */
export interface EffectivePolicy {
  name: string;
  tenant: ModerationPolicyRecord | null;
  floor: { categories: readonly string[]; threshold: number | null } | null;
  failClosed: boolean;
  /** The tenant policy blocks: attachments the fleet cannot read are refused in `auto` mode. */
  tenantBlocks: boolean;
}

export const FLOOR_POLICY_NAME = 'platform_floor';

function floorViolates(
  item: BaseModerationItem,
  floor: { categories: readonly string[]; threshold: number | null }
): string[] {
  const hit: string[] = [];
  for (const category of floor.categories) {
    const flagged = item.categories?.[category] === true;
    const score = item.category_scores?.[category];
    const overThreshold =
      floor.threshold !== null && typeof score === 'number' && score >= floor.threshold;
    if (flagged || overThreshold) hit.push(category);
  }
  return hit;
}

export class InlineModerationService {
  constructor(private deps: InlineModerationDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ? this.deps.env() : process.env;
  }

  /**
   * The policy that applies, `null` when none does, or `'unavailable'` when the
   * policy store failed and the platform fails closed.
   */
  async resolvePolicy(params: {
    organizationId: string;
    surface: ModerationSurface;
    requestId?: string;
    anonymous?: boolean;
  }): Promise<EffectivePolicy | null | 'unavailable'> {
    const env = this.env();
    const { organizationId, surface, requestId } = params;
    const failMode = readFailMode(env);

    let tenant: ModerationPolicyRecord | null = null;
    try {
      const policies = await this.deps.listPolicies(organizationId);
      tenant = policies.find((p) => p.enabled) ?? null;
    } catch (e) {
      log.error(
        { err: e, organizationId, surface, requestId },
        'Failed to load moderation policies'
      );
      // A tenant whose policies cannot even be read must not be silently
      // unscreened: an infrastructure signal is not an opt-out.
      if (failMode === 'closed') return 'unavailable';
    }

    const floorMode = readFloorMode(env);
    const floorApplies =
      floorMode === 'all' || (floorMode === 'anonymous' && params.anonymous === true)
        ? readFloorSurfaces(env).has(surface)
        : false;
    const floor = floorApplies
      ? { categories: readFloorCategories(env), threshold: readFloorThreshold(env) }
      : null;

    if (!tenant && !floor) return null;

    return {
      name: tenant ? tenant.name : FLOOR_POLICY_NAME,
      tenant,
      floor,
      failClosed: failMode === 'closed' || tenant?.action === 'block',
      tenantBlocks: tenant?.action === 'block',
    };
  }

  async screen(params: ScreenParams): Promise<InlineModerationDecision> {
    const allow: InlineModerationDecision = { allowed: true, flaggedCategories: [] };
    const hasContent =
      params.texts.length > 0 ||
      (params.images?.length ?? 0) > 0 ||
      (params.unscreenableMedia?.length ?? 0) > 0;
    if (!hasContent) return allow;

    const policy = await this.resolvePolicy(params);
    if (policy === 'unavailable') {
      return { allowed: false, reason: 'moderation_fail_closed', flaggedCategories: [] };
    }
    if (!policy) return allow;
    return this.evaluate(policy, params);
  }

  /** Classify against an already-resolved policy (streams resolve once, evaluate per window). */
  async evaluate(policy: EffectivePolicy, params: ScreenParams): Promise<InlineModerationDecision> {
    const { organizationId, surface, requestId } = params;
    const texts = params.texts;
    const images = params.images ?? [];
    const unscreenable = params.unscreenableMedia ?? [];
    const allow: InlineModerationDecision = { allowed: true, flaggedCategories: [] };

    const failed = (cause: unknown, reason: ModerationDenyReason): InlineModerationDecision => {
      log.warn(
        { err: cause, organizationId, surface, policy: policy.name, requestId },
        'Inline moderation could not produce a verdict'
      );
      if (policy.failClosed) {
        return {
          allowed: false,
          reason,
          policyName: policy.name,
          flaggedCategories: [],
        };
      }
      return allow;
    };

    let imagesUnreadable = false;
    if (images.length > 0 && !this.deps.moderateImages) imagesUnreadable = true;

    if (unscreenable.length > 0 || imagesUnreadable) {
      const mode = readUnscreenableMediaMode(this.env());
      const refuse = mode === 'block' || (mode === 'auto' && policy.tenantBlocks);
      if (refuse) {
        log.info(
          { organizationId, surface, policy: policy.name, media: unscreenable, requestId },
          'Inline moderation refused media the classifier fleet cannot read'
        );
        return {
          allowed: false,
          reason: 'moderation_unscreenable_media',
          policyName: policy.name,
          flaggedCategories: [],
        };
      }
    }

    let textItems: BaseModerationItem[] = [];
    let imageItems: BaseModerationItem[] = [];
    try {
      if (texts.length > 0) textItems = await this.deps.moderate(texts);
      if (images.length > 0 && this.deps.moderateImages) {
        imageItems = await this.deps.moderateImages(images);
      }
    } catch (e) {
      return failed(e, 'moderation_fail_closed');
    }
    const expectedImageVerdicts = this.deps.moderateImages ? images.length : 0;
    if (textItems.length !== texts.length || imageItems.length !== expectedImageVerdicts) {
      // A classifier that returns fewer verdicts than inputs left some input unjudged.
      return failed(
        new Error(`moderation returned ${textItems.length + imageItems.length} verdicts`),
        'moderation_fail_closed'
      );
    }

    const tenant = policy.tenant;
    const layeredText: LayeredModerationItem[] = tenant
      ? applyPolicy(tenant, textItems, texts)
      : textItems.map((item) => ({ ...item }));
    const layeredImages: LayeredModerationItem[] = imageItems.map((item) =>
      tenant ? applyPolicyToItem(tenant, item, '') : { ...item }
    );
    const layered = [...layeredText, ...layeredImages];

    const floorCategories = policy.floor
      ? [
          ...new Set(
            [...textItems, ...imageItems].flatMap((item) => floorViolates(item, policy.floor!))
          ),
        ]
      : [];
    const floorBlocked = floorCategories.length > 0;

    const flaggedCategories = [
      ...new Set([
        ...layered.flatMap((item) =>
          Object.entries(item.categories)
            .filter(([, v]) => v)
            .map(([k]) => k)
        ),
        ...floorCategories,
      ]),
    ];
    const tenantBlocked = layered.some((item) => item.blocked === true);

    if (tenantBlocked || floorBlocked) {
      log.info(
        {
          organizationId,
          surface,
          policy: policy.name,
          flaggedCategories,
          floor: floorBlocked,
          requestId,
        },
        'Inline moderation blocked content'
      );
      return {
        allowed: false,
        reason: 'moderation_blocked',
        policyName: policy.name,
        flaggedCategories,
      };
    }

    if (layered.some((item) => item.flagged)) {
      log.info(
        { organizationId, surface, policy: policy.name, flaggedCategories, requestId },
        'Inline moderation flagged content (annotate-only policy)'
      );
    }
    return { allowed: true, flaggedCategories };
  }
}

// ─── Production wiring ───────────────────────────────────────────────────────

/**
 * Classifier verdicts depend only on the text, never on the tenant (the tenant
 * layer is applied afterwards), so a multi-turn conversation that resends its
 * history on every call only pays for the turn that is new. Entries hold the
 * verdict, never the content: the key is a digest.
 */
const VERDICT_TTL_MS = 5 * 60 * 1000;
const VERDICT_MAX_ENTRIES = 5000;
const verdictCache = new Map<string, { item: BaseModerationItem; expiresAt: number }>();

function cachedVerdict(key: string): BaseModerationItem | undefined {
  const hit = verdictCache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    verdictCache.delete(key);
    return undefined;
  }
  return hit.item;
}

function rememberVerdict(key: string, item: BaseModerationItem): void {
  if (verdictCache.size >= VERDICT_MAX_ENTRIES) {
    const oldest = verdictCache.keys().next().value;
    if (oldest !== undefined) verdictCache.delete(oldest);
  }
  verdictCache.set(key, { item, expiresAt: Date.now() + VERDICT_TTL_MS });
}

/** Test seam. */
export function clearModerationVerdictCache(): void {
  verdictCache.clear();
}

const CLASSIFIER_CONCURRENCY = 6;

async function classify(
  inputs: string[],
  imageInputs: Array<string[] | undefined>,
  keys: string[]
): Promise<BaseModerationItem[]> {
  const results = new Array<BaseModerationItem | undefined>(inputs.length);
  const missing: number[] = [];
  keys.forEach((key, i) => {
    const hit = cachedVerdict(key);
    if (hit) results[i] = hit;
    else missing.push(i);
  });
  for (let start = 0; start < missing.length; start += CLASSIFIER_CONCURRENCY) {
    const slice = missing.slice(start, start + CLASSIFIER_CONCURRENCY);
    const out = await new ModerationsOrchestrationService().moderateContent({
      inputs: slice.map((i) => inputs[i]),
      imageInputs: slice.map((i) => imageInputs[i]),
      userContext: {} as OrchestrationContext,
      requestId: `inline-mod-${Date.now()}`,
    });
    if (out.results.length !== slice.length) {
      throw new Error('moderation fleet returned an incomplete result set');
    }
    out.results.forEach((r, j) => {
      const item: BaseModerationItem = {
        flagged: r.flagged,
        categories: { ...r.categories },
        category_scores: { ...r.category_scores },
      };
      results[slice[j]] = item;
      rememberVerdict(keys[slice[j]], item);
    });
  }
  return results as BaseModerationItem[];
}

/**
 * Every request now reads the effective policy (input, output, each stream), so
 * the per-organization policy list is kept for a few seconds instead of costing a
 * query each time. A failed read is never cached, and a policy change takes
 * effect within `MODERATION_POLICY_CACHE_TTL_MS` (default 5000; 0 disables).
 */
export function createCachedPolicyLoader(
  load: (organizationId: string) => Promise<ModerationPolicyRecord[]>,
  ttlMs: () => number,
  now: () => number = Date.now
): (organizationId: string) => Promise<ModerationPolicyRecord[]> {
  const entries = new Map<string, { expiresAt: number; value: ModerationPolicyRecord[] }>();
  return async (organizationId) => {
    const ttl = ttlMs();
    if (ttl > 0) {
      const hit = entries.get(organizationId);
      if (hit && hit.expiresAt > now()) return hit.value;
    }
    const value = await load(organizationId);
    if (ttl > 0) {
      if (entries.size >= 5000) entries.clear();
      entries.set(organizationId, { expiresAt: now() + ttl, value });
    }
    return value;
  };
}

function policyCacheTtlMs(): number {
  const raw = (process.env.MODERATION_POLICY_CACHE_TTL_MS ?? '').trim();
  if (!/^\d+$/.test(raw)) return 5000;
  return Number.parseInt(raw, 10);
}

export const inlineModerationService = new InlineModerationService({
  listPolicies: createCachedPolicyLoader((organizationId) => listPolicies(organizationId), policyCacheTtlMs),
  moderate: (inputs) =>
    classify(
      inputs,
      inputs.map(() => undefined),
      inputs.map((text) => moderationInputDigest(text))
    ),
  moderateImages: (images) =>
    classify(
      images.map(() => ''),
      images.map((image) => [image]),
      images.map((image) => moderationInputDigest('', [image]))
    ),
});
