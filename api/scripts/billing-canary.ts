// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Billing canary for a pipeline step (R1-12).
 *
 * Runs one full wallet cycle (credit, hold, settle, settle again, balance) on
 * the synthetic organization BILLING_CANARY_ORGANIZATION_ID against the
 * database in DATABASE_URL, and exits 1 when the expected debit did not land
 * exactly once or a hold was left open. The net effect on that organization's
 * balance is zero.
 *
 *   BILLING_CANARY_ORGANIZATION_ID=<canary org> PREPAID_WALLET_GATE_ENABLED=true \
 *     npx tsx scripts/billing-canary.ts
 */
import { runBillingCanary } from '../src/jobs/billing-margin-reconciliation-job';

async function main(): Promise<void> {
  const result = await runBillingCanary();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.ok ? 0 : 1);
}

main().catch((error: unknown) => {
  process.stderr.write(`billing canary crashed: ${String(error)}\n`);
  process.exit(1);
});
