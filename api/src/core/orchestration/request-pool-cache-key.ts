// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cache-key fingerprint for the process-wide eligible-pool and cost-cascade
 * ladder caches (S0-09).
 *
 * Both caches are single-slot module singletons shared by every request and
 * tenant in the process. Their value is derived from `context.models`, which
 * the engine filters PER REQUEST (preferred/excluded providers, cost ceilings,
 * minimum context window, required endpoint, alias constraints), so a key that
 * omits those inputs hands one request the pool built for another — including
 * providers the second request excluded for data-governance reasons.
 *
 * The fingerprint therefore covers the tenant, every request constraint the
 * pool depends on, and the exact identity/order of the candidate models.
 */

import { createHash } from 'node:crypto';
import type { OrchestrationContext } from '@/types';

const FIELD_SEPARATOR = '\u001f';
const RECORD_SEPARATOR = '\u001e';

export function requestPoolCacheFingerprint(
  context: OrchestrationContext,
  extra: Record<string, string | number | boolean | null> = {}
): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify({
      organizationId: context.organizationId ?? null,
      qualityTarget: context.qualityTarget ?? null,
      maxCost: context.maxCost ?? null,
      requiredCapabilities: context.requiredCapabilities ?? [],
      requiredTools: context.requiredTools ?? [],
      requiredEndpoint: context.requiredEndpoint ?? null,
      preferredProviders: context.preferredProviders ?? [],
      excludedProviders: context.excludedProviders ?? [],
      preferredModelIds: context.preferredModelIds ?? [],
      extra,
    })
  );
  for (const model of context.models ?? []) {
    hash.update(RECORD_SEPARATOR);
    hash.update(model.id ?? '');
    hash.update(FIELD_SEPARATOR);
    hash.update(model.provider ?? '');
    hash.update(FIELD_SEPARATOR);
    hash.update(model.providerId ?? '');
  }
  return hash.digest('hex');
}
