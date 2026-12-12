// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * collective-strategy-gate.ts — the per-family RUNTIME gate for the SOTA
 * wave-3 collective exposure (2026-10-22).
 *
 * WHY: the 8 newly offered collective cells (debate, blind-debate,
 * devil-advocate-consensus, safety-quorum, war-room, persona-exploration,
 * hierarchical, compositor) are SOLD in STRATEGY_POLICY (executionReady:true)
 * but must not execute unchecked — the exact posture media-planner shipped
 * with (MEDIA_PLANNER_ENABLED + per-org canary). A per-family flag means the
 * catalog can list a cell while the engine still refuses to run it, and the
 * owner's rollout lever is a config flip, not a deploy. Since the
 * auto-universal Fase 1 flips (2026-10-27) the flag defaults ON — see the
 * layering below for how the per-org canary still denies a named org.
 *
 * Layering (auto-universal Fase 1 flips, 2026-10-27 — the env default is ON):
 *   1. GLOBAL env explicit: `COLLECTIVE_STRATEGY_<FAMILY>_ENABLED` set to
 *      'true' short-circuits ALLOWED before any DB read (legacy posture —
 *      production runs all eight explicitly set, so prod is unchanged);
 *      set to 'false' denies every org (explicit opt-out).
 *   2. UNSET (the new default-ON posture): the PER-ORG canary
 *      (`Organization.settings.collectiveStrategyConfig` →
 *      `{ [family]: { enabled: boolean } }`) is consulted and wins in BOTH
 *      directions over the default — `{enabled: {debate: false}}` keeps
 *      debate off for that org even though the global default is on, and a
 *      canary `true` keeps it on. 60s TTL cache, DB-failure-safe (falls
 *      back to the default, NEVER throws).
 *
 * Scope: the gate polices ENTRY (route-level, pre-hold, 403 fail-closed —
 * wired in the chat gate chain right after the A3 target-policy gate). It
 * ALSO polices compositor's internal stage dispatch (defense-in-depth, NOT
 * 403 — the compositor skips a gated-but-disabled stage as 'skipped-gate'):
 * stage names are client-supplied, so without the re-check a compositor cell
 * enabled for an org would let that org execute ANY gated family as a stage,
 * voiding the per-family granularity of the rollout lever.
 */

import type { Prisma } from '@/generated/prisma/index.js';
import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import type { StrategyFamily } from '@/services/strategy-family';
import {
  GATED_COLLECTIVE_FAMILIES,
  collectiveStrategyEnabledFromEnv,
  collectiveStrategyEnvFlagName,
  collectiveStrategyEnvFlagRawValue,
  collectiveStrategyEnvState,
  isGatedCollectiveFamily,
} from '@/services/strategy-family';
import { evictOldestIfOverCap } from './collective-feature-flags';

const log = logger.child({ component: 'collective-strategy-gate' });

export {
  GATED_COLLECTIVE_FAMILIES,
  collectiveStrategyEnabledFromEnv,
  collectiveStrategyEnvFlagName,
  collectiveStrategyEnvFlagRawValue,
  collectiveStrategyEnvState,
  isGatedCollectiveFamily,
};

const GATED_SET = new Set<string>(GATED_COLLECTIVE_FAMILIES);

// ─── Per-org canary (media-planner canary pattern) ─────────────────────────

export interface OrgCollectiveStrategySettings {
  enabled?: Partial<Record<StrategyFamily, boolean>>;
}

interface GateCacheEntry {
  value: OrgCollectiveStrategySettings;
  expiresAt: number;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 1024;
const canaryCache = new Map<string, GateCacheEntry>();
// Generation per org: bumped on every admin write BEFORE invalidation, so a
// reader that started before the write can detect that its snapshot is stale
// and skip re-arming the cache with it (check-then-set race across the await).
const canaryEpoch = new Map<string, number>();
// One in-flight read per org: concurrent missers join instead of herd-rearming.
// Joiners whose current epoch differs from the stored one re-read instead —
// they arrived AFTER an admin write and must not inherit the pending
// pre-write snapshot (window otherwise ~1 DB read).
const canaryInflight = new Map<
  string,
  { epoch: number; promise: Promise<OrgCollectiveStrategySettings> }
>();

/** Force-clear the canary cache (admin tooling / tests). */
export function clearCollectiveStrategyGateCache(): void {
  canaryCache.clear();
  canaryInflight.clear();
  // Note: an in-flight read may still repopulate canaryCache with a
  // pre-clear snapshot (epoch is untouched here by design — clearing is not
  // an admin write). No production callers today; test-only.
}

/** Tolerant parse: unknown families / non-boolean values dropped silently. */
export function parseOrgCollectiveStrategySettings(raw: unknown): OrgCollectiveStrategySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const enabledRaw = obj.enabled;
  if (!enabledRaw || typeof enabledRaw !== 'object' || Array.isArray(enabledRaw)) return {};
  const enabled: Partial<Record<StrategyFamily, boolean>> = {};
  for (const [family, value] of Object.entries(enabledRaw as Record<string, unknown>)) {
    if (GATED_SET.has(family) && typeof value === 'boolean') {
      enabled[family as StrategyFamily] = value;
    }
  }
  return { enabled };
}

async function readOrgCollectiveStrategySettings(
  organizationId: string
): Promise<OrgCollectiveStrategySettings> {
  try {
    const org: { settings: unknown } | null = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { settings: true },
    });
    if (!org) return {};
    const settings = org.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
    return parseOrgCollectiveStrategySettings(
      (settings as Record<string, unknown>).collectiveStrategyConfig
    );
  } catch (err) {
    log.warn(
      { organizationId, error: err instanceof Error ? err.message : String(err) },
      'readOrgCollectiveStrategySettings failed — falling back to env defaults (fail-safe)'
    );
    return {};
  }
}

/**
 * The canary overrides for one org (cached 60s). NEVER throws; `{}` when the
 * org has no override / doesn't exist / the DB read fails.
 */
export async function getCollectiveStrategyConfigForOrg(
  organizationId: string
): Promise<OrgCollectiveStrategySettings> {
  if (!organizationId) return {};
  const cached = canaryCache.get(organizationId);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.value;

  const inflight = canaryInflight.get(organizationId);
  if (inflight && inflight.epoch === (canaryEpoch.get(organizationId) ?? 0)) {
    return inflight.promise;
  }

  const epochAtReadStart = canaryEpoch.get(organizationId) ?? 0;
  const read = (async () => {
    const overrides = await readOrgCollectiveStrategySettings(organizationId);
    canaryInflight.delete(organizationId);
    // A concurrent admin write during the await bumped the epoch: this read
    // began BEFORE the committed settings and must not overwrite the
    // invalidation with a pre-revocation snapshot (60s stale-allow-all window).
    if ((canaryEpoch.get(organizationId) ?? 0) === epochAtReadStart) {
      canaryCache.set(organizationId, {
        value: overrides,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      evictOldestIfOverCap(canaryCache, CACHE_MAX_ENTRIES);
    }
    return overrides;
  })();
  canaryInflight.set(organizationId, { epoch: epochAtReadStart, promise: read });
  return read;
}

/**
 * Persist a partial canary patch for one org (deep-merge into
 * `Organization.settings.collectiveStrategyConfig.enabled`). Unknown families
 * are dropped by the tolerant parser. Returns the merged settings, or null
 * when the org does not exist (callers map to 404). Throws on DB failure —
 * an admin write must not report success silently.
 */
export async function setOrgCollectiveStrategyConfig(
  organizationId: string,
  patch: OrgCollectiveStrategySettings
): Promise<OrgCollectiveStrategySettings | null> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  if (!org) return null;

  const existingSettings: Record<string, unknown> =
    org.settings && typeof org.settings === 'object' && !Array.isArray(org.settings)
      ? { ...(org.settings as Record<string, unknown>) }
      : {};

  const merged = parseOrgCollectiveStrategySettings(existingSettings.collectiveStrategyConfig);
  const enabled: Partial<Record<StrategyFamily, boolean>> = { ...merged.enabled };
  for (const [family, value] of Object.entries(patch.enabled ?? {})) {
    if (typeof value === 'boolean') enabled[family as StrategyFamily] = value;
  }
  merged.enabled = enabled;
  existingSettings.collectiveStrategyConfig = merged;

  await prisma.organization.update({
    where: { id: organizationId },
    data: { settings: existingSettings as Prisma.InputJsonValue },
  });

  // Bump BEFORE delete: any read that started before this line holds a
  // pre-write epoch and will discard its cache write when it resolves.
  canaryEpoch.set(organizationId, (canaryEpoch.get(organizationId) ?? 0) + 1);
  canaryCache.delete(organizationId);
  return merged;
}

// ─── Resolution + route-level gate ─────────────────────────────────────────

/**
 * Effective per-family flag. Precedence (Fase 1 flips — default ON):
 *   - explicit env 'true' → allowed, zero I/O (legacy short-circuit);
 *   - explicit env 'false' → denied for every org (global opt-out);
 *   - UNSET → default ON, refined ONLY by the org canary, which wins in
 *     BOTH directions (canary false denies a default-on family; canary true
 *     allows). Without an org (or with no canary entry) the default holds.
 */
export async function resolveCollectiveStrategyFamilyEnabled(
  organizationId: string | undefined,
  family: StrategyFamily
): Promise<boolean> {
  if (!GATED_SET.has(family)) return true; // not gated → always on
  const envRaw = collectiveStrategyEnvFlagRawValue(family);
  if (envRaw === 'true') return true; // explicit global ON: zero-I/O short-circuit
  if (envRaw === 'false') return false; // explicit global opt-out denies everyone
  if (!organizationId) return true; // default ON with nobody to refine it
  const orgConfig = await getCollectiveStrategyConfigForOrg(organizationId);
  const canary = orgConfig.enabled?.[family];
  return typeof canary === 'boolean' ? canary : true; // default ON when no canary entry
}

/** Minimal request shape the route gate reads (post-normalization). */
export interface CollectiveStrategyGateRequestShape {
  ailin_tier?: unknown;
  ailin_alias?: unknown;
  /** Post-normalization strategy — the EXECUTION name for composites
   * (`strategyTierToExecution`), canonical for explicit `strategy` fields. */
  strategy?: unknown;
}

export type CollectiveStrategyGateResult =
  | { applied: false; allowed: true }
  | { applied: true; allowed: true; family: StrategyFamily }
  | {
      applied: true;
      allowed: false;
      family: StrategyFamily;
      status: 403;
      body: {
        code: 'strategy_gate_disabled';
        family: StrategyFamily;
        message: string;
      };
    };

/**
 * The single call site for the chat gate chain (runs BEFORE the wallet hold,
 * so a denial never leaves a hold behind). Derives the execution strategy
 * name from the request — the composite carrier path and the explicit
 * `strategy` path converge on the same EXECUTION name — and fails CLOSED
 * (403) when that name is a gated family whose flag is off.
 */
export async function evaluateCollectiveStrategyGate(
  organizationId: string | undefined,
  req: CollectiveStrategyGateRequestShape,
  resolveExecution: (strategy: string) => string | undefined = (s) => s
): Promise<CollectiveStrategyGateResult> {
  const strategy = typeof req.strategy === 'string' ? req.strategy.trim().toLowerCase() : '';
  if (!strategy) return { applied: false, allowed: true };

  const execution = resolveExecution(strategy);
  const name = execution ?? strategy;
  if (!isGatedCollectiveFamily(name)) return { applied: false, allowed: true };

  const family = name as StrategyFamily;
  const enabled = await resolveCollectiveStrategyFamilyEnabled(organizationId, family);
  if (enabled) return { applied: true, allowed: true, family };

  log.warn(
    { organizationId, family },
    'Chat completion denied: collective strategy family is behind a disabled runtime gate'
  );
  return {
    applied: true,
    allowed: false,
    family,
    status: 403,
    body: {
      code: 'strategy_gate_disabled',
      family,
      message: `The '${family}' collective strategy is not enabled for this organization yet.`,
    },
  };
}

/**
 * Throwable form of a gate denial, for call sites that cannot shape an HTTP
 * response (the orchestration engine's execute/executeStream backstop).
 * `statusCode = 403` lets Fastify's error handler map it without any route
 * changes; the body mirrors the route-level envelope byte for byte.
 */
export class CollectiveStrategyGateDeniedError extends Error {
  readonly statusCode = 403;
  readonly body: {
    code: 'strategy_gate_disabled';
    family: StrategyFamily;
    message: string;
  };

  constructor(
    readonly family: StrategyFamily,
    body: CollectiveStrategyGateDeniedError['body']
  ) {
    super(body.message);
    this.name = 'CollectiveStrategyGateDeniedError';
    this.body = body;
  }
}
