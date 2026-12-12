// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Receipts of agent tool calls (R3-10): one HMAC-signed, hash-chained record per policy decision
 * and per outcome, persisted append-only per tenant.
 *
 * Each receipt hashes its own fields together with the hash of the run's previous receipt, and
 * the hash is signed with a key derived for the receipt's organization (HKDF of
 * `AGENT_RECEIPT_HMAC_KEY`). Verification recomputes every hash and every signature in order: an
 * edited, removed, reordered or foreign receipt breaks the chain. Arguments and results are kept
 * only as digests, never in clear.
 *
 * `AGENT_TOOL_RECEIPTS` (default `required`): a tool call runs only after its decision receipt was
 * persisted; without a key or with the store down the call is refused (fail closed). `off` runs
 * calls without receipts.
 */

import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './tool-policy';

export type ReceiptKind = 'decision' | 'outcome';

/** The signed fields of a receipt. */
export interface ReceiptBody {
  readonly organizationId: string;
  readonly runId: string;
  readonly seq: number;
  readonly kind: ReceiptKind;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly idempotencyKey: string;
  readonly verdict: string;
  readonly rule: string;
  readonly riskClasses: readonly string[];
  readonly argsDigest: string;
  readonly resultDigest: string | null;
  readonly success: boolean | null;
  readonly policyVersion: string;
  readonly prevHash: string;
  readonly createdAt: string;
}

export interface ToolReceipt extends ReceiptBody {
  readonly hash: string;
  readonly mac: string;
  readonly keyId: string;
}

export type ReceiptDraft = Omit<ReceiptBody, 'organizationId' | 'runId' | 'seq' | 'prevHash' | 'createdAt'>;

export interface ReceiptStore {
  /** Append under the run's chain: `build` receives the previous receipt (or null) inside the lock. */
  append(organizationId: string, runId: string, build: (previous: ToolReceipt | null) => ToolReceipt): Promise<ToolReceipt>;
  list(organizationId: string, runId: string): Promise<ToolReceipt[]>;
}

export const GENESIS_HASH = '0'.repeat(64);
const HKDF_SALT = 'agent-tool-receipts/v1';

export type ReceiptMode = 'required' | 'off';

export function receiptMode(env: NodeJS.ProcessEnv = process.env): ReceiptMode {
  return env.AGENT_TOOL_RECEIPTS?.trim().toLowerCase() === 'off' ? 'off' : 'required';
}

export class ReceiptKeyUnavailableError extends Error {
  constructor() {
    super('AGENT_RECEIPT_HMAC_KEY is not set (at least 32 bytes, hex or base64)');
    this.name = 'ReceiptKeyUnavailableError';
  }
}

function masterKey(env: NodeJS.ProcessEnv): Buffer {
  const raw = (env.AGENT_RECEIPT_HMAC_KEY ?? '').trim();
  const key = /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0 ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length < 32) throw new ReceiptKeyUnavailableError();
  return key;
}

export interface ReceiptKey {
  readonly keyId: string;
  readonly key: Buffer;
}

/** The organization's signing key. Throws ReceiptKeyUnavailableError when none is configured. */
export function receiptKeyFor(organizationId: string, env: NodeJS.ProcessEnv = process.env): ReceiptKey {
  const master = masterKey(env);
  const key = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, `org:${organizationId}`, 32));
  const keyId = `v1:${createHash('sha256').update(master).digest('hex').slice(0, 12)}`;
  return { keyId, key };
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

function hashBody(body: ReceiptBody): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function sign(key: Buffer, hash: string): string {
  return createHmac('sha256', key).update(hash).digest('hex');
}

/** Seal the next receipt of a run's chain. */
export function sealReceipt(
  key: ReceiptKey,
  context: { organizationId: string; runId: string; previous: ToolReceipt | null; now: Date },
  draft: ReceiptDraft
): ToolReceipt {
  const body: ReceiptBody = {
    ...draft,
    organizationId: context.organizationId,
    runId: context.runId,
    seq: (context.previous?.seq ?? 0) + 1,
    prevHash: context.previous?.hash ?? GENESIS_HASH,
    createdAt: context.now.toISOString(),
  };
  const hash = hashBody(body);
  return { ...body, hash, mac: sign(key.key, hash), keyId: key.keyId };
}

export interface ReceiptVerification {
  readonly valid: boolean;
  readonly count: number;
  /** Seq of the first receipt that failed, and why. */
  readonly failure?: { readonly seq: number; readonly reason: 'sequence' | 'chain' | 'hash' | 'signature' | 'key' | 'tenant' };
}

function bodyOf(receipt: ToolReceipt): ReceiptBody {
  const { hash: _hash, mac: _mac, keyId: _keyId, ...body } = receipt;
  return body;
}

function macMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(actual, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Verify a run's receipts, in seq order, against the organization's key. */
export function verifyReceiptChain(organizationId: string, receipts: readonly ToolReceipt[], key: ReceiptKey): ReceiptVerification {
  let previous: ToolReceipt | null = null;
  for (const receipt of receipts) {
    const fail = (reason: NonNullable<ReceiptVerification['failure']>['reason']): ReceiptVerification => ({
      valid: false,
      count: receipts.length,
      failure: { seq: receipt.seq, reason },
    });
    if (receipt.organizationId !== organizationId) return fail('tenant');
    if (receipt.seq !== (previous?.seq ?? 0) + 1) return fail('sequence');
    if (receipt.prevHash !== (previous?.hash ?? GENESIS_HASH)) return fail('chain');
    if (hashBody(bodyOf(receipt)) !== receipt.hash) return fail('hash');
    if (receipt.keyId !== key.keyId) return fail('key');
    if (!macMatches(sign(key.key, receipt.hash), receipt.mac)) return fail('signature');
    previous = receipt;
  }
  return { valid: true, count: receipts.length };
}

/** In-process store: the same chain semantics as Postgres, for runs and tests without a database. */
export class InMemoryReceiptStore implements ReceiptStore {
  private readonly chains = new Map<string, ToolReceipt[]>();

  async append(organizationId: string, runId: string, build: (previous: ToolReceipt | null) => ToolReceipt): Promise<ToolReceipt> {
    const key = `${organizationId}:${runId}`;
    const chain = this.chains.get(key) ?? [];
    const receipt = build(chain.at(-1) ?? null);
    chain.push(receipt);
    this.chains.set(key, chain);
    return receipt;
  }

  async list(organizationId: string, runId: string): Promise<ToolReceipt[]> {
    return [...(this.chains.get(`${organizationId}:${runId}`) ?? [])];
  }
}
