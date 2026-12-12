#!/usr/bin/env node
// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CFM v2 black-box runtime probe. Read-only by default.
 * The public /v1/models catalog is intentionally unauthenticated.
 *
 * Health + public catalog:
 *   node api/scripts/cfm-runtime-smoke.mjs
 * Authenticated catalog:
 *   AILIN_SMOKE_API_KEY=... node api/scripts/cfm-runtime-smoke.mjs --auth
 * Real inference, one bounded request (only on approved canary account):
 *   AILIN_SMOKE_API_KEY=... AILIN_SMOKE_MODEL=... \
 *   AILIN_SMOKE_MAX_COST_USD=0.05 AILIN_SMOKE_BUDGET_ENFORCED=true \
 *   node api/scripts/cfm-runtime-smoke.mjs --live
 *
 * IMPORTANT: client token limits do not enforce total upstream billing caps.
 * AILIN_SMOKE_BUDGET_ENFORCED attests quotas/wallet limits were independently
 * configured and checked by the operator. No production change is performed.
 */
const base = new URL(process.env.AILIN_SMOKE_BASE_URL || 'https://api.ailin.one');
const key = process.env.AILIN_SMOKE_API_KEY;
const live = process.argv.includes('--live');
const auth = process.argv.includes('--auth') || live;
const model = process.env.AILIN_SMOKE_MODEL;
const ceiling = Number(process.env.AILIN_SMOKE_MAX_COST_USD);
if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname))) {
  console.error('Probe requires HTTPS or explicit local HTTP'); process.exit(2);
}
if (auth && !key) { console.error('Missing AILIN_SMOKE_API_KEY'); process.exit(2); }
if (live && (!model || !Number.isFinite(ceiling) || ceiling <= 0 || ceiling > 0.25 ||
             process.env.AILIN_SMOKE_BUDGET_ENFORCED !== 'true')) {
  console.error('Live canary requires model, <=$0.25 budget and externally enforced quotas');
  process.exit(2);
}
const rows = [];
async function probe(name, path, options = {}, expected = 200, includeAuth = false) {
  const start = performance.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), options.method === 'POST' ? 35000 : 10000);
  try {
    const headers = { accept: 'application/json', ...options.headers };
    if (includeAuth) headers.authorization = 'Bearer ' + key;
    const res = await fetch(new URL(path, base), { ...options, headers, redirect: 'manual', signal: ctl.signal });
    const ct = res.headers.get('content-type') || '';
    const value = ct.includes('json') ? await res.json().catch(() => null) : null;
    const ok = res.status === expected && value !== null && typeof value === 'object';
    rows.push({ test: name, status: res.status, ok, latencyMs: Math.round(performance.now() - start),
      deploymentSha: res.headers.get('x-build-sha') || null,
      errorCode: ok ? null : typeof value?.error?.code === 'string' ? value.error.code.slice(0, 64) : 'invalid_status_or_json' });
    return ok ? value : null;
  } catch (error) {
    rows.push({ test: name, ok: false, errorCode: error?.name === 'AbortError' ? 'timeout' : 'transport_error' });
    return null;
  } finally { clearTimeout(timer); }
}
const health = await probe('public-health', '/health');
if (health) rows.push({ test: 'health-shape', ok: health.status === 'ok' });
const publicModels = await probe('public-models', '/v1/models');
if (publicModels) rows.push({ test: 'model-catalog-shape', ok: Array.isArray(publicModels.data), count: Array.isArray(publicModels.data) ? publicModels.data.length : null });
if (auth) {
  const authenticatedModels = await probe('authenticated-models', '/v1/models', {}, 200, true);
  if (authenticatedModels) rows.push({ test: 'authenticated-catalog-shape', ok: Array.isArray(authenticatedModels.data) });
}
if (live) {
  const result = await probe('live-canary', '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly: CFM_SMOKE_OK' }],
      stream: false,
      max_tokens: 24,
    }),
  }, 200, true);
  if (result) {
    rows.push({ test: 'live-model-and-output', ok: typeof result.model === 'string' &&
      result.choices?.[0]?.message?.content?.trim() === 'CFM_SMOKE_OK',
      modelRequested: model, modelServed: result.model ?? null,
      usage: result.usage ?? null });
  }
}
console.log(JSON.stringify({ timestamp: new Date().toISOString(), base: base.origin, auth, live, results: rows }, null, 2));
process.exit(rows.some((entry) => !entry.ok) ? 1 : 0);
