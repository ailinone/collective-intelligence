// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Zero-paid-call CFM runtime gate.
 *
 * Checks the RUNNING API's public control-plane contract (edge AND app). It never POSTs
 * requests, reads tenant data, uses credentials or queries LLM providers.
 * Passing does not prove inference correctness or provider availability.
 *
 * Usage: node scripts/cfm-readonly-runtime-gate.mjs https://staging-api.example.com
 * Exit: 0 if all required probes pass, otherwise 1/2.
 */
import { pathToFileURL } from 'node:url';

const REQUEST_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 1024 * 1024;

export function normalizeTarget(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('base_url_required');
  const target = new URL(raw.trim());
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback)) {
    throw new Error('https_required_except_loopback');
  }
  if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('base_url_must_be_origin_only_without_credentials');
  }
  return target.origin;
}

export async function runReadOnlyGate(rawBaseUrl, fetchImpl = globalThis.fetch) {
  const targetOrigin = normalizeTarget(rawBaseUrl);
  const checks = [];
  async function probe(name, path, validate) {
    let status = 0;
    let passed = false;
    let reason = 'request_failed';
    try {
      const response = await fetchImpl(targetOrigin + path, {
        method: 'GET',
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      if (response.status !== 200) {
        reason = 'http_status_not_200';
      } else if (Number(response.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
        reason = 'body_too_large';
      } else {
        const body = await response.json();
        passed = validate(body);
        reason = passed ? 'ok' : 'unexpected_contract';
      }
    } catch {
      // Do not print response bodies or exception messages that might include
      // internal network addresses, secrets or tenant-specific details.
      reason = 'unreachable_or_invalid_json';
    }
    checks.push({ name, passed, status, reason });
  }

  // The public edge health probe returns "UP" while the underlying
  // Fastify health route may return "ok". This is ONLY edge liveness.
  // Never interpret it as evidence that DB/Redis are ready.
  await probe('edge_liveness', '/health', (b) => b?.status === 'UP' || b?.status === 'ok');
  // Dedicated application status endpoints provide dependency truth.
  // The /health/live and /health/ready probes may be WAF-restricted for
  // public callers; prefer the documented /v1/status/* contract here.
  await probe(
    'application_health',
    '/v1/status/health',
    (b) => b?.status === 'healthy' && b?.checks?.database === 'healthy'
  );
  await probe(
    'application_readiness',
    '/v1/status/ready',
    (b) =>
      b?.status === 'ready' &&
      b?.checks?.database === 'healthy' &&
      b?.checks?.redis === 'healthy'
  );
  await probe(
    'collective_catalog',
    '/v1/models/strategies',
    (b) =>
      typeof b?.catalogVersion === 'string' &&
      b.catalogVersion.length > 0 &&
      Array.isArray(b.strategies) &&
      b.strategies.some((d) => d?.selectable === true && typeof d.id === 'string')
  );
  await probe(
    'collective_tier_descriptor',
    '/v1/models/best%3Amedium',
    (b) =>
      b?.id === 'best:medium' &&
      b?.kind === 'collective_strategy' &&
      b?.strategy?.family === 'best'
  );
  return {
    contract: 'cfm-readonly-runtime-gate/v1',
    targetOrigin,
    passed: checks.every((c) => c.passed),
    checks,
    proofLimit: 'Public health and catalog only; no inference/provider calls',
  };
}

async function main() {
  const target = process.argv[2] || process.env.CFM_RUNTIME_BASE_URL;
  const report = await runReadOnlyGate(target);
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('CFM runtime gate: configuration or request failure');
    process.exitCode = 2;
  });
}
