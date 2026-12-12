// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * ToolExecutionReceipt v1 — DF-T2 + OS-T4 (2026-10-23).
 *
 * A signed, content-free proof-of-execution record for tool and code
 * executions. A receipt binds WHO ran WHAT (identity fields), AGAINST WHICH
 * runtime (sandboxRuntime/isolationProfile), the REDACTED-CANONICAL shape of
 * the inputs and outputs (inputHash/outputHash — sha256 over canonical JSON
 * of the ALREADY-REDACTED payload), the outcome (exitCode) and the resource
 * cost (resources.elapsedMs/cpuMs/peakMemoryBytes). The receipt never
 * carries input/output CONTENT — only hashes — so no secret or PII that
 * survived redaction can leak through it, and the HMAC-SHA256 signature over
 * the canonical form of every other field makes any post-hoc mutation
 * detectable (OS-T6 adversarial suite proves this field-by-field).
 *
 * REDACTION CONTRACT (documented per the ADR): hashes are computed over the
 * REDACTED form, using the platform's existing deep redactor
 * (`redactPayload` — drops forbidden keys like `api_key`/`token`/
 * `authorization`, scrubs email/phone patterns from string leaves). The
 * receipt therefore attests "the execution whose redacted inputs hashed to
 * X produced outputs whose redacted form hashed to Y". Two consequences,
 * both deliberate: (1) inputs differing ONLY in redacted-away fields share a
 * hash — the receipt intentionally cannot distinguish them; (2) a secret
 * embedded in an arbitrary free-text string (not under a forbidden key, not
 * email/phone-shaped) is still bound INTO the hash — preimage resistance
 * keeps it unextractable, but operators should treat inputHash as binding,
 * not as proof of secret-freeness.
 *
 * FLAG + SECRET (fail-closed):
 *   - `TOOL_EXECUTION_RECEIPTS` (default OFF, also declared in
 *     `config/index.ts` for observability parity) gates emission. OFF ⇒
 *     callers skip this module entirely (zero overhead, see
 *     `withToolExecutionReceipt` in services/tool-execution-service.ts).
 *     Like `sandbox-policy.ts`'s own `CODE_EXECUTION_SANDBOX_ENABLED`, the
 *     gate is read from `process.env` per call so behavior follows the
 *     process environment without import-order hazards.
 *   - `TOOL_RECEIPT_SECRET` (env, read lazily per emission, never stored in
 *     config, never logged, never placed in a receipt) is the HMAC key.
 *     Flag ON + missing secret ⇒ NO receipt is emitted — never an unsigned
 *     one presented as proof — a warn is logged exactly once, and the
 *     suppression is counted (`getReceiptSuppressionCount` +
 *     `ci_tool_execution_receipts_suppressed_total{reason}` on the default
 *     prom-client registry, created lazily so the OFF path registers
 *     nothing).
 *
 * Zero new dependencies: node:crypto, the existing redactor, prom-client
 * (already a dependency). The functions in the PURE CORE section below are
 * pure (no I/O, no env, no clock); the emission section is the only impure
 * part. DB persistence of receipts is deliberately OUT of scope for v1 (see
 * ADR-DF-OS-tool-receipts — receipts are attached to ToolResult and emitted
 * to the structured log only).
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Counter, register } from 'prom-client';
import { logger } from '@/utils/logger';
import { redactPayload } from '@/core/semantic-routing-shadow/shadow-routing-redaction';

const log = logger.child({ component: 'tool-execution-receipt' });

// ============================================
// Types
// ============================================

export interface ToolExecutionReceiptResources {
  elapsedMs: number;
  cpuMs?: number;
  peakMemoryBytes?: number;
}

export interface ToolExecutionReceipt {
  receiptVersion: 1;
  /** Id of the execution this receipt proves (existing tool-call/audit id, or a fresh uuid). */
  executionId: string;
  /** Organization whose execution this was — current propagation uses organizationId as tenant. */
  tenantId?: string;
  runId?: string;
  toolName: string;
  /** Sandbox/runtime that actually executed (e.g. factory backend name, 'container-sandbox', 'in-process'). Dynamic — never a model/provider. */
  sandboxRuntime: string;
  isolationProfile?: string;
  /** sha256 over canonical JSON of the REDACTED input. */
  inputHash: string;
  /** sha256 over canonical JSON of the REDACTED output. */
  outputHash: string;
  exitCode: number | null;
  resources: ToolExecutionReceiptResources;
  authorizationPolicyVersion?: string;
  /** ISO timestamp. */
  createdAt: string;
  /** HMAC-SHA256(secret, canonical form of every field above) hex. Empty only pre-signing; verifyReceipt rejects empty signatures. */
  signature: string;
}

/** Builder input — input/output are RAW; redaction happens inside, and neither value is ever copied into the receipt. */
export interface ToolExecutionReceiptFields {
  executionId: string;
  tenantId?: string;
  runId?: string;
  toolName: string;
  sandboxRuntime: string;
  isolationProfile?: string;
  input: unknown;
  output: unknown;
  exitCode: number | null;
  resources: ToolExecutionReceiptResources;
  authorizationPolicyVersion?: string;
  /** Injected for determinism in tests only; defaults to now(). */
  createdAt?: string;
}

export type ReceiptSuppressionReason = 'disabled' | 'missing_secret';

export interface ReceiptEmissionResult {
  receipt?: ToolExecutionReceipt;
  suppressedReason?: ReceiptSuppressionReason;
}

// ============================================
// Pure core
// ============================================

/**
 * Deterministic JSON serialization: object keys sorted recursively (UTF-8
 * code-point order via Array.prototype.sort), array order preserved,
 * `undefined` normalized to `null`. Any two JSON-equal values — regardless
 * of key insertion order — produce identical bytes.
 */
export function canonicalize(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
  return `{${parts.join(',')}}`;
}

/** sha256 hex digest over the UTF-8 bytes of `input` (or the raw bytes). */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Hash over the REDACTED canonical form — the only way input/output enter a
 * receipt. JSON-encoded strings are parsed first so key-level redaction
 * applies (chat tool args arrive as a raw JSON string); unparseable strings
 * are hashed with string-level scrubbing only.
 */
export function hashRedacted(raw: unknown): string {
  const normalizable = typeof raw === 'string' ? parseJsonOrPassThrough(raw) : raw;
  return sha256Hex(canonicalize(redactPayload(normalizable)));
}

function parseJsonOrPassThrough(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** Build an UNSIGNED receipt (signature: ''). Sign with signReceipt; never emit unsigned. */
export function buildReceipt(fields: ToolExecutionReceiptFields): ToolExecutionReceipt {
  return {
    receiptVersion: 1,
    executionId: fields.executionId,
    tenantId: fields.tenantId,
    runId: fields.runId,
    toolName: fields.toolName,
    sandboxRuntime: fields.sandboxRuntime,
    isolationProfile: fields.isolationProfile,
    inputHash: hashRedacted(fields.input),
    outputHash: hashRedacted(fields.output),
    exitCode: fields.exitCode,
    resources: fields.resources,
    authorizationPolicyVersion: fields.authorizationPolicyVersion,
    createdAt: fields.createdAt ?? new Date().toISOString(),
    signature: '',
  };
}

/** The receipt minus its signature — exactly what the signature covers. */
function sansSignature(receipt: ToolExecutionReceipt): Omit<ToolExecutionReceipt, 'signature'> {
  const { signature: _signature, ...payload } = receipt;
  return payload;
}

function computeSignature(payload: Omit<ToolExecutionReceipt, 'signature'>, secret: string): string {
  return createHmac('sha256', secret).update(canonicalize(payload), 'utf8').digest('hex');
}

/** Return a copy of `receipt` signed with `secret`. Pure: input is not mutated. */
export function signReceipt(receipt: ToolExecutionReceipt, secret: string): ToolExecutionReceipt {
  const payload = sansSignature(receipt);
  return { ...payload, signature: computeSignature(payload, secret) };
}

/**
 * True iff the signature matches an HMAC-SHA256 of the canonical form of
 * every field except `signature` itself, computed with `secret`
 * (timing-safe compare). Tampering with ANY covered field — or presenting an
 * unsigned/foreign-signed receipt — yields false.
 */
export function verifyReceipt(receipt: ToolExecutionReceipt, secret: string): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const presented = receipt.signature;
  if (typeof presented !== 'string' || presented.length === 0) return false;
  const expected = computeSignature(sansSignature(receipt), secret);
  if (expected.length !== presented.length) return false;
  try {
    return timingSafeEqual(Buffer.from(presented, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

// ============================================
// Flag + secret resolution (impure: reads process.env per call)
// ============================================

let enabledOverride: boolean | undefined;

/**
 * `TOOL_EXECUTION_RECEIPTS` gate (default OFF). Mirrors getEnvBoolean
 * semantics from config/index.ts, which declares the same flag for
 * observability parity.
 */
export function isToolExecutionReceiptsEnabled(): boolean {
  if (enabledOverride !== undefined) return enabledOverride;
  const value = process.env.TOOL_EXECUTION_RECEIPTS;
  if (!value) return false;
  return value.toLowerCase() === 'true' || value === '1';
}

function resolveSecret(): string | undefined {
  const secret = process.env.TOOL_RECEIPT_SECRET;
  return secret && secret.length > 0 ? secret : undefined;
}

// ============================================
// Fail-closed suppression accounting
// ============================================

const suppressedCountByReason = new Map<string, number>();
let warnedMissingSecretOnce = false;
let suppressionCounter: Counter<string> | undefined;

function incrementSuppression(reason: ReceiptSuppressionReason): void {
  suppressedCountByReason.set(reason, (suppressedCountByReason.get(reason) ?? 0) + 1);
  if (suppressionCounter === undefined) {
    try {
      const existing = register.getSingleMetric('ci_tool_execution_receipts_suppressed_total');
      suppressionCounter =
        existing instanceof Counter
          ? (existing as Counter<string>)
          : new Counter({
              name: 'ci_tool_execution_receipts_suppressed_total',
              help: 'Tool execution receipts suppressed (fail-closed) instead of emitted',
              labelNames: ['reason'],
              registers: [register],
            });
    } catch {
      // Registry issues must never break the execution path; the in-module
      // counter below still records the suppression.
      suppressionCounter = undefined;
    }
  }
  try {
    suppressionCounter?.inc({ reason });
  } catch {
    // see above
  }
}

/** Suppressions recorded for `reason` (or all reasons when omitted). Test/ops observable. */
export function getReceiptSuppressionCount(reason?: ReceiptSuppressionReason): number {
  if (reason !== undefined) return suppressedCountByReason.get(reason) ?? 0;
  let total = 0;
  for (const count of suppressedCountByReason.values()) total += count;
  return total;
}

// ============================================
// Emission (fail-closed)
// ============================================

/**
 * Build-and-sign a receipt when the flag is ON and the secret is present.
 * Flag OFF ⇒ { suppressedReason: 'disabled' } with zero work (no hash, no
 * metric). Flag ON + missing secret ⇒ NO receipt (never an unsigned one),
 * counted under 'missing_secret', warned exactly once.
 */
export function emitToolExecutionReceipt(
  fields: ToolExecutionReceiptFields
): ReceiptEmissionResult {
  if (!isToolExecutionReceiptsEnabled()) return { suppressedReason: 'disabled' };

  const secret = resolveSecret();
  if (secret === undefined) {
    incrementSuppression('missing_secret');
    if (!warnedMissingSecretOnce) {
      warnedMissingSecretOnce = true;
      // The secret is missing — there is nothing secret-valued to say, and
      // this log line deliberately never prints receipt content.
      log.warn(
        'TOOL_EXECUTION_RECEIPTS is enabled but TOOL_RECEIPT_SECRET is not set; ' +
          'suppressing receipt emission (fail-closed) until the secret is provided'
      );
    }
    return { suppressedReason: 'missing_secret' };
  }

  return { receipt: signReceipt(buildReceipt(fields), secret) };
}

// ============================================
// Test seam (local __forTesting convention)
// ============================================

export const __forTesting = Object.freeze({
  /** Override the env-derived flag (vitest: config-free, order-free control). */
  setEnabledOverride(value: boolean | undefined): void {
    enabledOverride = value;
  },
  resetSuppressionCounts(): void {
    suppressedCountByReason.clear();
  },
  resetWarnedOnce(): void {
    warnedMissingSecretOnce = false;
  },
});
