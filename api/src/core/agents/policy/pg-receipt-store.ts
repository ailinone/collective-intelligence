// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Postgres store of agent tool receipts (R3-10), `agent_tool_receipts` (append-only, see migration
 * 20261129000000). One run's chain is extended under a transaction-scoped advisory lock on the run,
 * so concurrent tool calls of the same run (the agentic strategy runs independent steps together)
 * never fork the chain.
 */

import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import type { ReceiptStore, ToolReceipt } from './tool-receipts';

interface ReceiptRow {
  organization_id: string;
  run_id: string;
  seq: number;
  kind: ToolReceipt['kind'];
  tool_name: string;
  tool_call_id: string;
  idempotency_key: string;
  verdict: string;
  rule: string;
  risk_classes: string[];
  args_digest: string;
  result_digest: string | null;
  success: boolean | null;
  policy_version: string;
  prev_hash: string;
  hash: string;
  mac: string;
  key_id: string;
  created_at: Date;
}

const COLUMNS = Prisma.raw(`organization_id::text AS organization_id, run_id, seq, kind, tool_name, tool_call_id,
  idempotency_key, verdict, rule, risk_classes, args_digest, result_digest, success, policy_version,
  prev_hash, hash, mac, key_id, created_at`);

function fromRow(row: ReceiptRow): ToolReceipt {
  return {
    organizationId: row.organization_id,
    runId: row.run_id,
    seq: row.seq,
    kind: row.kind,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    idempotencyKey: row.idempotency_key,
    verdict: row.verdict,
    rule: row.rule,
    riskClasses: row.risk_classes,
    argsDigest: row.args_digest,
    resultDigest: row.result_digest,
    success: row.success,
    policyVersion: row.policy_version,
    prevHash: row.prev_hash,
    hash: row.hash,
    mac: row.mac,
    keyId: row.key_id,
    createdAt: row.created_at.toISOString(),
  };
}

export class PgReceiptStore implements ReceiptStore {
  async append(organizationId: string, runId: string, build: (previous: ToolReceipt | null) => ToolReceipt): Promise<ToolReceipt> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.organization_id', ${organizationId}, true)`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receipts:${runId}`}, 0))`;
      const last = await tx.$queryRaw<ReceiptRow[]>`
        SELECT ${COLUMNS} FROM agent_tool_receipts
         WHERE organization_id = ${organizationId}::uuid AND run_id = ${runId} ORDER BY seq DESC LIMIT 1`;
      const receipt = build(last[0] ? fromRow(last[0]) : null);
      await tx.$executeRaw`
        INSERT INTO agent_tool_receipts
          (organization_id, run_id, seq, kind, tool_name, tool_call_id, idempotency_key, verdict, rule,
           risk_classes, args_digest, result_digest, success, policy_version, prev_hash, hash, mac, key_id, created_at)
        VALUES (${organizationId}::uuid, ${runId}, ${receipt.seq}::int, ${receipt.kind}, ${receipt.toolName},
           ${receipt.toolCallId}, ${receipt.idempotencyKey}, ${receipt.verdict}, ${receipt.rule},
           ${[...receipt.riskClasses]}::text[], ${receipt.argsDigest}, ${receipt.resultDigest}, ${receipt.success},
           ${receipt.policyVersion}, ${receipt.prevHash}, ${receipt.hash}, ${receipt.mac}, ${receipt.keyId},
           ${new Date(receipt.createdAt)})`;
      return receipt;
    });
  }

  async list(organizationId: string, runId: string): Promise<ToolReceipt[]> {
    const rows = await prisma.$queryRaw<ReceiptRow[]>`
      SELECT ${COLUMNS} FROM agent_tool_receipts
       WHERE organization_id = ${organizationId}::uuid AND run_id = ${runId} ORDER BY seq ASC`;
    return rows.map(fromRow);
  }
}
