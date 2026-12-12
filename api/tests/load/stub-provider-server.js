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
 * Minimal OpenAI-compatible stub provider server — for isolated-mode runs of
 * phase1-scoring-load-test.js AND chat-completion-load.js.
 *
 * Purpose: when load-testing chat completions at scale, real upstream LLM
 * latency (seconds) dwarfs server-side overhead and costs real money at
 * load-test volumes. This stub returns OpenAI-chat-completions-shaped
 * responses — both non-streaming JSON and streaming SSE, depending on the
 * request's `stream` flag — so a k6 run against a deployment pointed at this
 * stub measures the ci/api server's own overhead without touching a real
 * upstream or incurring third-party billing.
 *
 * This does not replace real-provider integration testing — it exists
 * solely to isolate provider latency/cost out of one specific measurement.
 * No external dependencies (plain node:http).
 *
 * Usage:
 *   node stub-provider-server.js [port]     # default port 9009
 *
 * Env knobs:
 *   STUB_LATENCY_MS=1500   # artificial delay before each response, to make
 *                          # the stub emulate realistic (seconds-scale)
 *                          # provider latency instead of near-zero — useful
 *                          # when the measurement needs realistic in-flight
 *                          # request durations (e.g. admission-control and
 *                          # connection-pool behavior), not raw server speed.
 *                          # Default 0 (measures pure server overhead).
 *
 * Then point any OpenAI-compatible provider's *_BASE_URL at it, e.g.:
 *   export OPENAI_BASE_URL=http://localhost:9009/v1
 *   export DEEPSEEK_BASE_URL=http://localhost:9009/v1
 *   export MISTRAL_BASE_URL=http://localhost:9009/v1
 * (any provider whose adapter speaks the OpenAI chat-completions wire
 * format — see api/.env.example for the full *_BASE_URL list)
 */

import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.argv[2] || process.env.STUB_PORT || 9009);
const LATENCY_MS = Number(process.env.STUB_LATENCY_MS || 0);

/** Canned model list — so provider capability/model discovery against the
 *  stub sees a plausible catalog instead of an empty one. */
const STUB_MODELS = [
  { id: 'stub-model-a', object: 'model', owned_by: 'stub' },
  { id: 'stub-model-b', object: 'model', owned_by: 'stub' },
];

function chatCompletionResponse(model) {
  return {
    id: `chatcmpl-stub-${crypto.randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'stub-model-a',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'pong' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

/** First SSE chunk: announces the role (OpenAI streaming wire shape). */
function streamFirstChunk(id, model, created) {
  return {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  };
}

/** Middle SSE chunk: a content delta. */
function streamContentChunk(id, model, created, text) {
  return {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  };
}

/** Final SSE chunk: signals finish, no content. Usage is included
 *  unconditionally (OpenAI only sends it when stream_options.include_usage
 *  is requested, but the stub has no reason to vary — a constant is fine for
 *  load measurement). */
function streamFinalChunk(id, model, created) {
  return {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function sseEvent(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function respondStreaming(req, res, model) {
  const id = `chatcmpl-stub-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const resolvedModel = model || 'stub-model-a';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // Three content deltas so streaming consumers see a multi-chunk stream.
  res.write(sseEvent(streamFirstChunk(id, resolvedModel, created)));
  res.write(sseEvent(streamContentChunk(id, resolvedModel, created, 'pon')));
  res.write(sseEvent(streamContentChunk(id, resolvedModel, created, 'g')));
  res.write(sseEvent(streamFinalChunk(id, resolvedModel, created)));
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ object: 'list', data: STUB_MODELS }));
    } else {
      res.end(JSON.stringify({ status: 'ok' }));
    }
    return;
  }

  if (req.method === 'POST' && req.url && req.url.endsWith('/chat/completions')) {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { /* ignore malformed body */ }
      const respond = () => {
        if (parsed.stream === true) {
          respondStreaming(req, res, parsed.model);
        } else {
          const payload = JSON.stringify(chatCompletionResponse(parsed.model));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(payload);
        }
      };
      if (LATENCY_MS > 0) {
        setTimeout(respond, LATENCY_MS);
      } else {
        respond();
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'stub: no route', type: 'not_found' } }));
});

server.listen(PORT, () => {
  console.log(`Stub provider server listening on http://localhost:${PORT}`);
  console.log(`Simulated provider latency: ${LATENCY_MS}ms (STUB_LATENCY_MS, 0 = instant)`);
  console.log('Supports non-streaming JSON and streaming SSE chat completions.');
  console.log('Point *_BASE_URL env vars at this for isolated load-test runs.');
});
