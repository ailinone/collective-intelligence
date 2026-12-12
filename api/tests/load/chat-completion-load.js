// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Chat Completion Load Test
 *
 * Tests chat completion performance at scale:
 * - Target: 1K concurrent requests
 * - Duration: 10 minutes
 * - Scenarios: Simple prompts, complex prompts, streaming (TTFB tracked)
 *
 * Run with: k6 run chat-completion-load.js
 *
 * Thresholds:
 * - p95 latency < 5s
 * - p99 latency < 10s
 * - Error rate < 2%
 *
 * NOTE: Uses 'auto' model selection to let the system dynamically choose
 * the best model. For load testing, this ensures we test with real,
 * available models rather than hardcoded ones.
 *
 * ⚠️  COST CONTAINMENT (CAPACITY-SCALING-PLAN-10K-USERS.md §3.7):
 * With `model=auto`, this test drives real orchestrated chat requests. If the
 * target deployment's provider base URLs point at real upstreams, every
 * request incurs REAL third-party billing at load-test volume. The script
 * refuses to start unless the operator explicitly declares the run's cost
 * posture via decideRunPolicy() below:
 *   - LOADTEST_STUB_MODE=true       target deployment is stub-backed
 *                                   (provider *_BASE_URL -> stub-provider-server.js)
 *   - LOADTEST_ALLOW_REAL_COST=true override for a deliberate real-provider run
 *                                   (requires owner sign-off per §3.7 item 4)
 *   - LOADTEST_CEILING_VUS=N         full-ramp mode only: scale the default
 *                                   1500-VU peak ramp proportionally to N
 *
 * Streaming runs measure TTFB (time-to-first-byte, k6 `r.timings.waiting`)
 * as `chat_ttfb` — for streamed chat completions that is the user-perceived
 * latency, not total body transfer time.
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend, Counter } from 'k6/metrics';

// Custom metrics
const chatErrorRate = new Rate('chat_errors');
const chatLatency = new Trend('chat_latency');
const chatTtfb = new Trend('chat_ttfb'); // time to first byte on streamed requests
const successfulChats = new Counter('successful_chats');
const streamedChats = new Counter('streamed_chats');
const totalTokens = new Counter('total_tokens');

// LOADTEST_CEILING_VUS (review follow-up I1): scales the default ramp
// proportionally so its peak equals the given ceiling instead of the hardcoded
// 1500. Only meaningful in full-ramp mode (one unattended `k6 run`); the
// runbook's default stage-by-stage mode overrides options.stages entirely via
// `--vus N --duration D`, which ignores this knob.
const BASE_PEAK_VUS = 1500;

function resolveCeilingVus() {
  const raw = __ENV.LOADTEST_CEILING_VUS;
  if (raw === undefined || raw === '') return BASE_PEAK_VUS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`LOADTEST_CEILING_VUS must be a positive integer, got: "${raw}"`);
  }
  return n;
}

const CEILING_VUS = resolveCeilingVus();
const scaledTarget = (vus) => Math.max(1, Math.round((vus * CEILING_VUS) / BASE_PEAK_VUS));

export const options = {
  stages: [
    { duration: '1m', target: scaledTarget(100) },   // Warm-up
    { duration: '2m', target: scaledTarget(500) },   // Ramp-up
    { duration: '5m', target: scaledTarget(1000) },  // Sustained load
    { duration: '1m', target: CEILING_VUS },         // Peak
    { duration: '1m', target: 0 },                   // Ramp-down
  ],
  thresholds: {
    'http_req_duration': ['p(95)<5000', 'p(99)<10000'], // 5s/10s
    'chat_errors': ['rate<0.02'], // < 2% error rate
    'http_req_failed': ['rate<0.02'],
  },
};

const BASE_URL = __ENV.API_URL || 'http://localhost:3000';
const TEST_API_KEY = __ENV.TEST_API_KEY || 'ak_test_dummy';
// Allow override via environment variable, but default to 'auto' for dynamic selection
const TEST_MODEL = __ENV.TEST_MODEL || 'auto'; // Use 'auto' for dynamic model selection

const STUB_MODE = __ENV.LOADTEST_STUB_MODE === 'true';
const ALLOW_REAL_COST = __ENV.LOADTEST_ALLOW_REAL_COST === 'true';

/**
 * decideRunPolicy — the cost-containment interlock for this load test.
 *
 * Decides whether the run may start, based on the operator's declared
 * posture. Called once from setup(); returning 'ABORT' stops the test
 * before a single request is sent.
 *
 * @param {string}   targetUrl     The API_URL the test will drive load at.
 * @param {boolean}  stubMode      LOADTEST_STUB_MODE=true — operator attests
 *                                 the target deployment's provider base URLs
 *                                 point at stub-provider-server.js.
 * @param {boolean}  allowRealCost LOADTEST_ALLOW_REAL_COST=true — operator
 *                                 accepts real third-party billing (owner
 *                                 sign-off per §3.7 item 4 required).
 * @returns {'PROCEED_STUB'|'PROCEED_ACKNOWLEDGED_COST'|'ABORT'}
 *          The caller logs and throws on 'ABORT'.
 *
 * Policy (strict maximum, owner decision 2026-10-21):
 *  - stubMode true wins outright: the operator has attested stub-backing,
 *    so no request can reach a real upstream regardless of target host.
 *  - allowRealCost true: the operator has signed off on real billing.
 *  - Otherwise ABORT. Friction is the feature: an operator who can't
 *    remember one env var shouldn't be directing ~180k requests at anything.
 *    Deliberately NO URL-shape heuristic — localhost is not a safety signal
 *    (a dev deployment with real *_BASE_URLs bills exactly like production),
 *    and deliberately NO third return path: a run is either attested
 *    stub-backed or it pays.
 */
function decideRunPolicy(targetUrl, stubMode, allowRealCost) {
  if (stubMode) return 'PROCEED_STUB';
  if (allowRealCost) return 'PROCEED_ACKNOWLEDGED_COST';
  return 'ABORT';
}

// Test prompts (various complexity)
const PROMPTS = [
  'Hello, how are you?', // Simple
  'Explain quantum entanglement in simple terms', // Medium
  'Write a comprehensive guide to microservices architecture with code examples in TypeScript', // Complex
  'What is 2+2?', // Trivial
  'Translate this to French: The quick brown fox jumps over the lazy dog', // Translation
];

export default function () {
  const prompt = PROMPTS[Math.floor(Math.random() * PROMPTS.length)];
  const useStreaming = Math.random() < 0.3; // 30% streaming

  const payload = JSON.stringify({
    model: TEST_MODEL, // Use 'auto' for dynamic model selection (no hardcoded models)
    messages: [
      { role: 'user', content: prompt },
    ],
    stream: useStreaming,
    max_tokens: 500,
  });

  const startTime = Date.now();

  const response = http.post(`${BASE_URL}/v1/chat/completions`, payload, {
    headers: {
      'x-api-key': TEST_API_KEY,
      'Content-Type': 'application/json',
    },
    tags: {
      name: 'chat_completion',
      streaming: useStreaming ? 'true' : 'false',
    },
  });

  const latency = Date.now() - startTime;
  chatLatency.add(latency);
  if (useStreaming) {
    // TTFB: k6's `waiting` is the time from request sent to first response
    // byte — for SSE that's when the first chunk (or ci's opening narration)
    // arrives, which is what a streaming user perceives as latency.
    chatTtfb.add(response.timings.waiting, { streaming: 'true' });
  }

  // Streaming responses are SSE (text/event-stream): the body is `data: ...`
  // frames, not JSON. Validate by shape, not by JSON.parse.
  const bodyIsSse = response.body && response.body.indexOf('data:') !== -1;

  const success = check(response, {
    'status is 200': (r) => r.status === 200,
    'has response': (r) => r.body && r.body.length > 0,
    'streaming body is SSE': (r) => !useStreaming || bodyIsSse,
    'latency acceptable': () => latency < 10000,
  });

  if (success) {
    successfulChats.add(1);
    if (useStreaming) {
      streamedChats.add(1);
    }

    // Track token usage (non-streaming only — SSE frames carry usage in the
    // final chunk only when the request opts in, so keep this cheap here).
    if (!useStreaming) {
      try {
        const body = JSON.parse(response.body);
        if (body.usage && body.usage.total_tokens) {
          totalTokens.add(body.usage.total_tokens);
        }
      } catch (e) {
        // Ignore parse errors
      }
    }
  } else {
    chatErrorRate.add(1);
  }

  sleep(Math.random() * 3 + 1); // 1-4 seconds think time
}

export function setup() {
  const policy = decideRunPolicy(BASE_URL, STUB_MODE, ALLOW_REAL_COST);

  if (policy === 'ABORT') {
    // k6 aborts the whole test when setup() throws — nothing has been sent.
    throw new Error(
      'COST GUARD: refusing to run. Neither LOADTEST_STUB_MODE=true nor ' +
      'LOADTEST_ALLOW_REAL_COST=true is set. With model=auto this test drives ' +
      'real orchestrated chat requests; if the target deployment talks to real ' +
      'providers this run would incur real third-party billing at load volume ' +
      '(CAPACITY-SCALING-PLAN-10K-USERS.md §3.7). If the deployment IS ' +
      'stub-backed, re-run with -e LOADTEST_STUB_MODE=true.'
    );
  }
  if (policy === 'PROCEED_ACKNOWLEDGED_COST') {
    console.log('⚠️  REAL-PROVIDER RUN ACKNOWLEDGED: requests will incur real ' +
      'third-party billing. Owner sign-off (§3.7 item 4) is assumed to be on record.');
  }

  console.log(`🚀 Starting chat completion load test (policy: ${policy})`);
  console.log(`   Target: ${BASE_URL}`);
  console.log(`   Duration: 10 minutes`);
  console.log(`   Peak VUs: ${CEILING_VUS}${CEILING_VUS === BASE_PEAK_VUS ? '' : ` (LOADTEST_CEILING_VUS; default ramp shape scaled from ${BASE_PEAK_VUS})`}`);
  console.log(`   Model: ${TEST_MODEL} (using dynamic selection)`);
  console.log('');

  // Verify API is accessible
  const healthCheck = http.get(`${BASE_URL}/health`);
  if (healthCheck.status !== 200) {
    throw new Error(`API not healthy: ${healthCheck.status}`);
  }
  console.log('✅ API health check passed');
  console.log('');
}

export function teardown(data) {
  console.log('');
  console.log('✅ Chat completion load test completed');
  console.log('   Review metrics above for performance analysis');
}
