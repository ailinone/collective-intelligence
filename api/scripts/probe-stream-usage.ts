// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Live probe for `stream_options.include_usage` on a provider's streaming
 * chat completions endpoint (2026-11, audit P0 billing / catalog
 * `streamUsage`). Run this with YOUR OWN credentials — it makes two real,
 * billed (tiny) requests and classifies the result the same way the hub
 * adapter does (reuses `isStreamOptionsRejection` / `readHubStreamUsage` from
 * `src/providers/openai-compatible-hub/hub-stream-usage.ts`, single source
 * of truth).
 *
 * Why this exists: cloudflare-workers-ai (50 live models in production) and
 * nvidia have NO official statement on usage in streamed responses — see
 * PR #1088. Only a real call settles it.
 *
 * Usage:
 *   tsx scripts/probe-stream-usage.ts --provider cloudflare-workers-ai --model @cf/meta/llama-3.3-70b-instruct-fp8-fast
 *   tsx scripts/probe-stream-usage.ts --provider cloudflare-workers-ai --model @cf/zai-org/glm-4.7-flash
 *   tsx scripts/probe-stream-usage.ts --provider nvidia --model 01-ai/yi-large
 *   tsx scripts/probe-stream-usage.ts --base-url https://api.example.com/v1 --model some-model --api-key-env SOME_API_KEY
 *   tsx scripts/probe-stream-usage.ts --provider nvidia --model 01-ai/yi-large --dry-run
 *
 * Required env vars (never printed by this script):
 *   cloudflare-workers-ai: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
 *   nvidia:                NVIDIA_API_KEY (NVIDIA_BASE_URL optional override)
 *   generic (--base-url):  whatever --api-key-env names (default
 *                          <PROVIDER>_API_KEY, uppercased, dashes to underscores)
 *
 * Runs TWO streamed requests (max_tokens: 8, a one-word prompt — minimal
 * cost): one plain, one with `stream_options: { include_usage: true }`.
 * Prints every chunk's shape and a verdict: include_usage | native |
 * unsupported | inconclusive, with the catalog line to paste into
 * `providers.catalog.ts` if the verdict is conclusive.
 *
 * `--dry-run` builds and prints both requests (key redacted) without
 * sending them — use it first to sanity-check the model id and URL.
 */
import 'dotenv/config';
import {
  isStreamOptionsRejection,
  readHubStreamUsage,
} from '../src/providers/openai-compatible-hub/hub-stream-usage';

interface ProviderPreset {
  baseUrl: (env: NodeJS.ProcessEnv) => string;
  apiKeyEnv: string;
  missingEnvHint: string;
}

const PRESETS: Record<string, ProviderPreset> = {
  'cloudflare-workers-ai': {
    baseUrl: (env) => {
      const accountId = env.CLOUDFLARE_ACCOUNT_ID;
      if (!accountId) {
        throw new UsageError(
          'CLOUDFLARE_ACCOUNT_ID is not set (needed to build the account-scoped URL).'
        );
      }
      return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`;
    },
    apiKeyEnv: 'CLOUDFLARE_API_TOKEN',
    missingEnvHint:
      'Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. Model id examples: ' +
      '@cf/zai-org/glm-4.7-flash (lists stream_options.include_usage in its schema) vs ' +
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast (does not) — probe both for a fuller picture.',
  },
  nvidia: {
    baseUrl: (env) => env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: 'NVIDIA_API_KEY',
    missingEnvHint:
      'Set NVIDIA_API_KEY. Model id example: 01-ai/yi-large (the one live in production).',
  },
};

class UsageError extends Error {}

interface Config {
  provider: string;
  baseUrl: string;
  apiKey: string;
  authHeaderName: string;
  authScheme: string;
  path: string;
  model: string;
  maxTokens: number;
  prompt: string;
  timeoutMs: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function printHelp(): void {
  console.log(`Live probe for stream_options.include_usage on a streaming chat completions endpoint.

  --provider <id>       Preset: ${Object.keys(PRESETS).join(' | ')} (or any id — used as the display
                         label and, with --base-url, as the default --api-key-env guess)
  --base-url <url>       Override/required for a non-preset provider (e.g. https://api.x.com/v1)
  --api-key-env <NAME>   Env var holding the API key (default: <PROVIDER>_API_KEY)
  --auth-header <name>   Default: Authorization
  --auth-scheme <value>  Default: Bearer (pass --auth-scheme="" for a raw-token header)
  --path <path>          Default: /chat/completions
  --model <id>           Required. The exact model id to probe.
  --max-tokens <n>        Default: 8 (keep this small — it is billed)
  --prompt <text>         Default: "Reply with exactly: OK"
  --timeout-ms <n>        Default: 20000
  --dry-run               Build and print both requests (key redacted), send nothing
  --help                  This text

Examples:
  tsx scripts/probe-stream-usage.ts --provider cloudflare-workers-ai --model @cf/meta/llama-3.3-70b-instruct-fp8-fast
  tsx scripts/probe-stream-usage.ts --provider nvidia --model 01-ai/yi-large
  tsx scripts/probe-stream-usage.ts --provider nvidia --model 01-ai/yi-large --dry-run`);
}

function buildConfig(args: Record<string, string | boolean>): Config {
  const provider = typeof args.provider === 'string' ? args.provider : undefined;
  if (!provider)
    throw new UsageError(
      '--provider is required (a preset id, or any label when using --base-url).'
    );

  const model = typeof args.model === 'string' ? args.model : undefined;
  if (!model) throw new UsageError('--model is required — the exact model id to probe.');

  const preset = PRESETS[provider];
  const baseUrlArg = typeof args['base-url'] === 'string' ? args['base-url'] : undefined;

  let baseUrl: string;
  let apiKeyEnv: string;
  if (preset) {
    baseUrl = baseUrlArg ?? preset.baseUrl(process.env);
    apiKeyEnv = typeof args['api-key-env'] === 'string' ? args['api-key-env'] : preset.apiKeyEnv;
  } else {
    if (!baseUrlArg) {
      throw new UsageError(
        `Unknown --provider "${provider}" and no --base-url given. Known presets: ${Object.keys(PRESETS).join(', ')}.`
      );
    }
    baseUrl = baseUrlArg;
    apiKeyEnv =
      typeof args['api-key-env'] === 'string'
        ? args['api-key-env']
        : `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`;
  }

  const apiKey = process.env[apiKeyEnv];
  if (!apiKey) {
    const hint =
      preset?.missingEnvHint ??
      `Set ${apiKeyEnv}, or pass --api-key-env to point at a different var.`;
    throw new UsageError(`Env var ${apiKeyEnv} is not set. ${hint}`);
  }

  return {
    provider,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey,
    authHeaderName: typeof args['auth-header'] === 'string' ? args['auth-header'] : 'Authorization',
    authScheme: typeof args['auth-scheme'] === 'string' ? args['auth-scheme'] : 'Bearer',
    path: typeof args.path === 'string' ? args.path : '/chat/completions',
    model,
    maxTokens: typeof args['max-tokens'] === 'string' ? Number(args['max-tokens']) : 8,
    prompt: typeof args.prompt === 'string' ? args.prompt : 'Reply with exactly: OK',
    timeoutMs: typeof args['timeout-ms'] === 'string' ? Number(args['timeout-ms']) : 20_000,
    dryRun: args['dry-run'] === true,
  };
}

function buildPayload(config: Config, withUsage: boolean): Record<string, unknown> {
  return {
    model: config.model,
    messages: [{ role: 'user', content: config.prompt }],
    max_tokens: config.maxTokens,
    temperature: 0,
    stream: true,
    ...(withUsage ? { stream_options: { include_usage: true } } : {}),
  };
}

function buildHeaders(config: Config): Record<string, string> {
  const authValue = config.authScheme ? `${config.authScheme} ${config.apiKey}` : config.apiKey;
  return {
    'Content-Type': 'application/json',
    [config.authHeaderName]: authValue,
  };
}

function redactedHeaders(config: Config): Record<string, string> {
  const headers = buildHeaders(config);
  headers[config.authHeaderName] = '***REDACTED***';
  return headers;
}

interface ChunkRecord {
  index: number;
  hasChoices: boolean;
  finishReason: unknown;
  usage: Record<string, unknown> | undefined;
  raw: Record<string, unknown>;
}

interface RunResult {
  label: string;
  ok: boolean;
  status?: number;
  rejectedBySameFieldGuard?: boolean;
  errorMessage?: string;
  sawDoneMarker: boolean;
  chunks: ChunkRecord[];
}

async function runOnce(config: Config, withUsage: boolean, label: string): Promise<RunResult> {
  const url = `${config.baseUrl}${config.path}`;
  const payload = buildPayload(config, withUsage);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(config),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timeout);
    return {
      label,
      ok: false,
      sawDoneMarker: false,
      chunks: [],
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  if (!response.ok) {
    clearTimeout(timeout);
    const body = await response.text().catch(() => '');
    const httpError = new Error(`HTTP ${response.status}`) as Error & {
      status?: number;
      body?: string;
    };
    httpError.status = response.status;
    httpError.body = body;
    return {
      label,
      ok: false,
      status: response.status,
      sawDoneMarker: false,
      chunks: [],
      rejectedBySameFieldGuard: withUsage && isStreamOptionsRejection(httpError),
      errorMessage: `HTTP ${response.status}: ${body.slice(0, 500)}`,
    };
  }

  if (!response.body) {
    clearTimeout(timeout);
    return {
      label,
      ok: false,
      sawDoneMarker: false,
      chunks: [],
      errorMessage: 'Response had no body.',
    };
  }

  const chunks: ChunkRecord[] = [];
  let sawDoneMarker = false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data: ')) continue;
        if (line === 'data: [DONE]') {
          sawDoneMarker = true;
          // Keep reading: some gateways (Routeway) send the usage chunk
          // AFTER [DONE], same as the production hub adapter does.
          continue;
        }
        try {
          const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
          const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
          chunks.push({
            index: chunks.length,
            hasChoices: choices.length > 0,
            finishReason:
              (choices[0] as Record<string, unknown> | undefined)?.finish_reason ?? null,
            usage: readHubStreamUsage(parsed),
            raw: parsed,
          });
        } catch {
          // Not JSON — ignore (keep-alive comment lines etc).
        }
      }
    }
  } finally {
    reader.releaseLock();
    clearTimeout(timeout);
  }

  return { label, ok: true, sawDoneMarker, chunks };
}

function printRun(result: RunResult): void {
  console.log(`\n--- ${result.label} ---`);
  if (!result.ok) {
    console.log(`  FAILED: ${result.errorMessage}`);
    if (result.rejectedBySameFieldGuard) {
      console.log('  (classified as a stream_options/include_usage rejection)');
    }
    return;
  }
  console.log(`  saw [DONE]: ${result.sawDoneMarker}   chunks: ${result.chunks.length}`);
  for (const chunk of result.chunks) {
    const usageStr = chunk.usage ? JSON.stringify(chunk.usage) : '-';
    console.log(
      `  [${chunk.index}] choices=${chunk.hasChoices ? 'yes' : 'EMPTY'} finish_reason=${String(chunk.finishReason)} usage=${usageStr}`
    );
  }
}

function hasRealUsage(result: RunResult): boolean {
  return result.chunks.some((chunk) => {
    if (!chunk.usage) return false;
    const prompt = chunk.usage.prompt_tokens;
    const completion = chunk.usage.completion_tokens;
    return (
      (typeof prompt === 'number' && prompt > 0) ||
      (typeof completion === 'number' && completion > 0)
    );
  });
}

function printVerdict(config: Config, baseline: RunResult, withOption: RunResult): void {
  console.log('\n=== Verdict ===');
  const dateStamp = new Date().toISOString().slice(0, 10);
  const commentPrefix = `live probe ${dateStamp}: ${config.provider} ${config.model}`;

  if (withOption.rejectedBySameFieldGuard) {
    console.log(
      'unsupported — the request with stream_options.include_usage was rejected by name.'
    );
    console.log(
      `Suggested catalog line:\n  streamUsage: 'unsupported', // ${commentPrefix} — stream_options rejected (HTTP ${withOption.status})`
    );
    return;
  }

  const baselineHasUsage = baseline.ok && hasRealUsage(baseline);
  const withOptionHasUsage = withOption.ok && hasRealUsage(withOption);

  if (baselineHasUsage) {
    console.log('native — usage arrived WITHOUT stream_options.include_usage.');
    console.log(
      `Suggested catalog line:\n  streamUsage: 'native', // ${commentPrefix} — usage present without the option`
    );
    return;
  }

  if (withOptionHasUsage) {
    console.log('include_usage — usage arrived only when stream_options.include_usage was set.');
    console.log(
      `Suggested catalog line:\n  streamUsage: 'include_usage', // ${commentPrefix} — confirmed via live probe`
    );
    return;
  }

  if (!baseline.ok && !withOption.ok) {
    console.log(
      'inconclusive — both requests failed. Fix the request (model id, auth, path) and retry.'
    );
    return;
  }

  console.log(
    'inconclusive — neither request produced a usage object with nonzero prompt/completion tokens. ' +
      'The option was accepted (no rejection) but no usage was observed. Try a longer response ' +
      '(--max-tokens), a different model, or leave streamUsage unset for now.'
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true) {
    printHelp();
    return;
  }

  let config: Config;
  try {
    config = buildConfig(args);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Error: ${error.message}\n`);
      printHelp();
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  console.log(`Provider: ${config.provider}`);
  console.log(`URL:      ${config.baseUrl}${config.path}`);
  console.log(`Model:    ${config.model}`);
  console.log(`Headers:  ${JSON.stringify(redactedHeaders(config))}`);

  if (config.dryRun) {
    console.log('\n--- DRY RUN: baseline request body ---');
    console.log(JSON.stringify(buildPayload(config, false), null, 2));
    console.log('\n--- DRY RUN: with stream_options.include_usage ---');
    console.log(JSON.stringify(buildPayload(config, true), null, 2));
    console.log('\nNo requests sent (--dry-run). Remove the flag to actually probe.');
    return;
  }

  console.log(
    '\nSending two small streamed requests (max_tokens: ' +
      config.maxTokens +
      ', billed by the provider)...'
  );

  const baseline = await runOnce(config, false, 'Run 1: WITHOUT stream_options');
  printRun(baseline);

  const withOption = await runOnce(config, true, 'Run 2: WITH stream_options.include_usage=true');
  printRun(withOption);

  printVerdict(config, baseline, withOption);
}

main().catch((error) => {
  console.error('Unexpected error:', error);
  process.exitCode = 2;
});
