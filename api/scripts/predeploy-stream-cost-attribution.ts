// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * F4 pre-deploy analysis for STREAM_COST_ATTRIBUTION (see the header of
 * `src/routes/chat/catalog-cost-estimate.ts` — condition 3 of the follow-up).
 *
 * When the flag flips on, streaming traffic on POST /v1/chat/completions
 * starts recording real cost into BOTH enforcement sinks:
 *   - `usage_quotas.costUsd` (via recordQuotaUsage -> checkQuota -> hard 429)
 *   - `request_logs.costUsd`  (governance monthly budget sum)
 *
 * Run this BEFORE the flip so the blast radius is measured, not discovered:
 *   1. every org-wide usage quota with a non-null `cost_limit_usd`, with its
 *      remaining headroom (these orgs can start seeing 429s EARLIER);
 *   2. month-to-date streaming request volume per org (the traffic whose
 *      recorded cost goes 0 -> real);
 *
 * Usage: npx tsx scripts/predeploy-stream-cost-attribution.ts
 */

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  const periodStart = new Date();
  periodStart.setDate(1);
  periodStart.setHours(0, 0, 0, 0);
  console.log(`STREAM_COST_ATTRIBUTION pre-deploy analysis (month-to-date since ${periodStart.toISOString()})\n`);

  const cappedQuotas = await prisma.usageQuota.findMany({
    where: { costLimitUsd: { not: null }, periodStart: { gte: periodStart } },
    select: {
      organizationId: true,
      period: true,
      periodStart: true,
      costLimitUsd: true,
      costUsd: true,
    },
    orderBy: { organizationId: 'asc' },
  });

  console.log('1) Org quotas with cost_limit_usd set (current period):');
  if (cappedQuotas.length === 0) {
    console.log('   NONE — no org enforces a cost cap today; the flag cannot cause an earlier 429.');
  } else {
    for (const q of cappedQuotas) {
      const limit = Number(q.costLimitUsd);
      const used = Number(q.costUsd);
      const headroom = limit - used;
      console.log(
        `   org=${q.organizationId} period=${q.period} start=${q.periodStart.toISOString()} ` +
          `limit=$${limit.toFixed(2)} used=$${used.toFixed(6)} headroom=$${headroom.toFixed(2)}`
      );
    }
    console.log(`   total: ${cappedQuotas.length} quota row(s)`);
  }

  const streamingVolume = await prisma.$queryRaw<
    Array<{ organization_id: string; requests: bigint; total_tokens: bigint }>
  >`
    SELECT organization_id,
           COUNT(*)::bigint          AS requests,
           COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens
    FROM request_logs
    WHERE created_at >= ${periodStart}
      AND metadata ->> 'streaming' = 'true'
      AND status = 'success'
    GROUP BY organization_id
    ORDER BY requests DESC
  `;

  console.log('\n2) Month-to-date successful streaming requests per org:');
  if (streamingVolume.length === 0) {
    console.log('   NONE — no streaming traffic this month; the flag changes nothing yet.');
  } else {
    for (const row of streamingVolume) {
      console.log(
        `   org=${row.organization_id} requests=${row.requests} totalTokens=${row.total_tokens}`
      );
    }
    console.log(`   total: ${streamingVolume.length} org(s) with streaming traffic`);
  }

  console.log(
    '\nDecision aid: orgs appearing in BOTH lists are the ones whose quota/budget ' +
      'counters start moving when STREAM_COST_ATTRIBUTION=on. Estimate their added ' +
      'burn from catalog rates before flipping.'
  );
}

main()
  .catch((error) => {
    console.error('Pre-deploy analysis failed:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
