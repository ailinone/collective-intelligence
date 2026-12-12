// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-36: egress inventory.
 *
 * 1. Credentials never travel in a URL: no query parameter named like a credential is built from
 *    a value, outside the two websocket handshakes listed below.
 * 2. Ratchet on direct HTTP clients: every `fetch(`/`undiciFetch(`/`axios(` call whose URL is not a
 *    constant, outside the egress modules, is counted per file. A file may only go down; a new
 *    file or a higher count fails. Move the call to `safeFetch` (tenant or provider-returned URLs)
 *    or `downloadProviderAsset` (assets a provider names) instead of raising the number.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC_DIR = fileURLToPath(new URL('../../', import.meta.url));

/** The egress modules themselves. */
const EGRESS_MODULES = new Set([
  'broadcast/infrastructure/destinations/safe-http.ts',
  'network/provider-asset-download.ts',
]);

/**
 * Websocket handshakes that still put a credential in the URL. Google Live and Cartesia carry the
 * long-lived provider key and could not be verified against the provider from here with a header
 * instead: revisit both (R1-36). The OpenAI realtime client carries the short-lived ephemeral
 * `client_secret` that the realtime session flow issues for exactly this handshake.
 */
const CREDENTIAL_URL_EXCEPTIONS = new Set([
  'providers/google/google-live-client.ts',
  'providers/cartesia/cartesia-adapter.ts',
  'providers/openai/realtime-client.ts',
]);

/** Non-constant direct HTTP calls per file at the time the ratchet was set. Only ever lower it. */
const DIRECT_HTTP_BASELINE: Record<string, number> = {
  'capability/embeddings/embedder.ts': 1,
  'client/adapters/generic-http-adapter.ts': 4,
  'client/adapters/openai-adapter.ts': 9,
  'config/vault-provider.ts': 1,
  'core/benchmark/benchmark-evaluator.ts': 3,
  'core/coordination/ensemble-coordinator-client.ts': 1,
  'core/experiment/experiment-runner.ts': 2,
  'core/experiment/judge-calibration.ts': 1,
  'core/experiment/policy/smart-canary.ts': 1,
  'core/operability/adapter-probe-callbacks.ts': 1,
  'core/operability/scripts/run-live-chat-operability-audit.ts': 1,
  'core/operability/scripts/run-provider-adapter-readiness-audit.ts': 1,
  'core/operability/tei-client.ts': 2,
  'core/orchestration/observer/observer-service.ts': 2,
  'core/orchestration/quality-benchmark/run-model-quality-benchmark.ts': 1,
  'jobs/continuous-benchmark-job.ts': 2,
  'jobs/provider-balance-probe-job.ts': 1,
  'middleware/gateway_middleware.ts': 1,
  'providers/ailin/ailin-realtime-client.ts': 2,
  'providers/ailin/realtime-translation-adapter.ts': 1,
  'providers/aivideoapi/aivideoapi-adapter.ts': 2,
  'providers/bfl/bfl-adapter.ts': 3,
  'providers/byteplus/byteplus-adapter.ts': 5,
  'providers/cartesia/cartesia-adapter.ts': 2,
  'providers/cohere/cohere-adapter.ts': 4,
  'providers/deepgram/deepgram-adapter.ts': 5,
  'providers/deepseek/deepseek-adapter.ts': 4,
  'providers/elevenlabs/elevenlabs-adapter.ts': 5,
  'providers/google/google-adapter.ts': 9,
  'providers/jina/jina-adapter.ts': 1,
  'providers/mistral/mistral-adapter.ts': 4,
  'providers/openai-compatible-hub/openai-compatible-hub-adapter.ts': 6,
  'providers/openai/openai-adapter.ts': 2,
  'providers/openai/realtime-client.ts': 7,
  'providers/openrouter/openrouter-adapter.ts': 2,
  'providers/own-model/own-model-adapter.ts': 5,
  'providers/palabraai/palabraai-adapter.ts': 3,
  'providers/recraft/recraft-adapter.ts': 2,
  'providers/replicate/replicate-adapter.ts': 22,
  'providers/runwayml/runwayml-adapter.ts': 2,
  'providers/sap/sap-ai-core-adapter.ts': 1,
  'providers/self-hosted/self-hosted-adapter.ts': 5,
  'providers/snowflake/snowflake-cortex-adapter.ts': 1,
  'providers/topaz/topaz-adapter.ts': 3,
  'providers/triton/triton-adapter.ts': 5,
  'providers/v0/v0-adapter.ts': 2,
  'providers/vertex-ai/vertex-ai-adapter.ts': 2,
  'providers/voyage/voyage-adapter.ts': 1,
  'providers/watsonx/watsonx-adapter.ts': 5,
  'providers/xai/xai-adapter.ts': 4,
  'providers/xinference/xinference-adapter.ts': 1,
  'routes/internal/internal-wallet-routes.ts': 1,
  'runtime/opensandbox-sandbox.ts': 1,
  'services/anonymous-chat-audit.ts': 1,
  'services/auth-service.ts': 1,
  'services/billing-entitlements-client.ts': 1,
  'services/billing-tenant-resolver.ts': 1,
  'services/billing-usage-report-client.ts': 1,
  'services/central-model-discovery-service.ts': 2,
  'services/google-maps-service.ts': 5,
  'services/jina-tools-service.ts': 1,
  'services/model-fetchers/aiml-model-fetcher.ts': 1,
  'services/model-fetchers/anthropic-model-fetcher.ts': 1,
  'services/model-fetchers/baidu-model-fetcher.ts': 2,
  'services/model-fetchers/bytez-native-model-fetcher.ts': 1,
  'services/model-fetchers/cloudflare-workers-ai-model-fetcher.ts': 1,
  'services/model-fetchers/cohere-model-fetcher.ts': 1,
  'services/model-fetchers/databricks-model-fetcher.ts': 1,
  'services/model-fetchers/featherless-model-fetcher.ts': 1,
  'services/model-fetchers/google-model-fetcher.ts': 1,
  'services/model-fetchers/hf-hub-model-fetcher.ts': 1,
  'services/model-fetchers/imagerouter-model-fetcher.ts': 1,
  'services/model-fetchers/jina-model-fetcher.ts': 1,
  'services/model-fetchers/mistral-model-fetcher.ts': 1,
  'services/model-fetchers/openai-compatible-hub-model-fetcher.ts': 1,
  'services/model-fetchers/openrouter-model-fetcher.ts': 1,
  'services/service-token-verifier.ts': 1,
  'services/systems-push.ts': 1,
  'services/tavily-search-service.ts': 2,
  'services/translation-service.ts': 4,
  'services/wallet-first-spend-notifier.ts': 1,
};

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['__tests__', 'tests', 'node_modules', 'generated'].includes(entry.name)) {
        out.push(...listSourceFiles(full));
      }
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.(test|spec)\.ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

const files = listSourceFiles(SRC_DIR).map((full) => ({
  rel: path.relative(SRC_DIR, full).split(path.sep).join('/'),
  text: readFileSync(full, 'utf8'),
}));

const DIRECT_HTTP_CALLEE =
  /^(fetch|globalThis\.fetch|undiciFetch|axios|axios\.(get|post|put|patch|delete|request)|request)$/;

function countDirectHttpCalls(rel: string, text: string): number {
  if (!/fetch|axios|request/.test(text)) return 0;
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && DIRECT_HTTP_CALLEE.test(node.expression.getText(source))) {
      const first = node.arguments[0];
      const constant =
        first !== undefined &&
        (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
      if (!constant) count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

const CREDENTIAL_PARAM =
  '(?:key|api_?key|apikey|access_token|token|client_secret|secret|password|auth)';
const CREDENTIAL_IN_URL = [
  new RegExp(`(?:[?&]|\\})${CREDENTIAL_PARAM}=\\$\\{`, 'i'),
  new RegExp(`searchParams\\.(?:set|append)\\(\\s*['"]${CREDENTIAL_PARAM}['"]`, 'i'),
];

describe('egress inventory', () => {
  it('scans the source tree (a broken scan must not pass vacuously)', () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.some((f) => f.rel === 'providers/google/google-adapter.ts')).toBe(true);
  });

  it('no credential is put in a URL outside the listed websocket handshakes', () => {
    const offenders = files
      .filter((f) => !CREDENTIAL_URL_EXCEPTIONS.has(f.rel))
      .flatMap((f) =>
        f.text
          .split('\n')
          .map((line, index) => ({ line, index }))
          .filter(({ line }) => CREDENTIAL_IN_URL.some((pattern) => pattern.test(line)))
          // The realtime session token is single-use, five minutes, and made for the URL.
          .filter(
            ({ line }) =>
              !/\/v1\/realtime\?token=\$\{encodeURIComponent\(session\.sessionToken\)\}/.test(line)
          )
          .map(({ index }) => `${f.rel}:${index + 1}`)
      );
    expect(offenders).toEqual([]);
  });

  it('the listed exceptions still exist (no stale entries)', () => {
    for (const rel of CREDENTIAL_URL_EXCEPTIONS) {
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      expect(
        CREDENTIAL_IN_URL.some((pattern) => pattern.test(text)),
        rel
      ).toBe(true);
    }
  });

  it('no file adds direct HTTP calls with a computed URL (ratchet)', () => {
    const grown: string[] = [];
    for (const f of files) {
      if (EGRESS_MODULES.has(f.rel)) continue;
      const count = countDirectHttpCalls(f.rel, f.text);
      const allowed = DIRECT_HTTP_BASELINE[f.rel] ?? 0;
      if (count > allowed) grown.push(`${f.rel}: ${count} (baseline ${allowed})`);
    }
    expect(grown).toEqual([]);
  });

  it('the ratchet is tight: every baseline entry matches the current count', () => {
    const loose: string[] = [];
    for (const [rel, allowed] of Object.entries(DIRECT_HTTP_BASELINE)) {
      const text = files.find((f) => f.rel === rel)?.text;
      const count = text === undefined ? 0 : countDirectHttpCalls(rel, text);
      if (count !== allowed)
        loose.push(`${rel}: ${count} (baseline ${allowed}); lower the baseline`);
    }
    expect(loose).toEqual([]);
  });

  it('provider-returned asset URLs are downloaded through the egress module', () => {
    const adapters = [
      'providers/recraft/recraft-adapter.ts',
      'providers/topaz/topaz-adapter.ts',
      'providers/bfl/bfl-adapter.ts',
      'providers/replicate/replicate-adapter.ts',
      'providers/byteplus/byteplus-adapter.ts',
      'providers/openai/openai-adapter.ts',
      'providers/openrouter/openrouter-adapter.ts',
      'providers/openai-compatible-hub/openai-compatible-hub-adapter.ts',
      'providers/google/google-adapter.ts',
      'services/video-orchestration-service.ts',
    ];
    for (const rel of adapters) {
      expect(files.find((f) => f.rel === rel)?.text ?? '', rel).toContain('downloadProviderAsset(');
    }
  });
});
