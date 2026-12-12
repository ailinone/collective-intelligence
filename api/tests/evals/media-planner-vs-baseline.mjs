// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Media Planner vs Baseline Benchmark (F5 — medição/SOTA)
 *
 * Empirically measures whether the media-plan planner arm
 * (`POST /v1/capabilities/media-plan/execute`) is at least as good as the
 * direct single-capability baseline arm (`POST /v1/capabilities/:cap/execute`)
 * on a PT/EN taskset with gold structured constraints.
 *
 * Scoring is TWO-LAYERED:
 *   1. HARD non-LLM criteria (deterministic, the primary signal):
 *      - gate pass: the planner must not refuse (422 media_planner_not_applicable)
 *        a satisfiable request;
 *      - unmet-constraint correctness: for satisfiable cases `metadata.unmetConstraints`
 *        must be empty; for unsatisfiable cases the declared unmet text must contain
 *        one of the gold `unmetKeywords` (i.e. the planner must NOT pretend it
 *        delivered the impossible).
 *   2. LLM-as-judge quality (rubric spec_compliance high-weight + artifact_quality),
 *      mirroring routing-superiority-benchmark.mjs including the `errorType`
 *      infra-vs-low-score distinction (judge-error rate >=20% => INCONCLUSIVE).
 *
 * Usage:
 *   node tests/evals/media-planner-vs-baseline.mjs
 *   node tests/evals/media-planner-vs-baseline.mjs --ci --fail-threshold=0.15
 *
 * CI mode: excludes `heavy:true` cases (video — the 45-120s provider latency
 * fakes failures under gate budgets), then takes a stratified sample of one
 * case per (taskFamily × complexity), up to --ci-max-cases (default 12).
 *
 * CI gate (exit 1) when EITHER:
 *   - planner hard-criteria pass rate < --min-planner-pass-rate (default 0.60);
 *   - planner quality-adjusted success < baseline QAS - --fail-threshold (default 0.15).
 *
 * Prerequisites:
 *   - EVAL_BEARER_TOKEN (or .tmp-eval-bearer-token-runtime.txt at repo root)
 *   - MEDIA_PLANNER_ENABLED=true (or a canary org for the token) — otherwise
 *     every planner arm call returns 422 and the gate-pass metric collapses.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { fetchWith429Retry } from './lib/chat-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '../..');

// ─── CLI flags ───────────────────────────────────────────────────────────────
const isCiMode = process.argv.includes('--ci');
const failThresholdArg = process.argv.find(a => a.startsWith('--fail-threshold='));
const failThreshold = failThresholdArg ? parseFloat(failThresholdArg.split('=')[1]) : 0.15;
const minPassRateArg = process.argv.find(a => a.startsWith('--min-planner-pass-rate='));
const minPlannerPassRate = minPassRateArg ? parseFloat(minPassRateArg.split('=')[1]) : 0.6;
const ciMaxCasesArg = process.argv.find(a => a.startsWith('--ci-max-cases='));
const ciMaxCases = ciMaxCasesArg ? parseInt(ciMaxCasesArg.split('=')[1], 10) : 12;

// ─── Token ───────────────────────────────────────────────────────────────────
let TOKEN = process.env.EVAL_BEARER_TOKEN;
if (!TOKEN) {
  const tokenFile = join(ROOT, '../../.tmp-eval-bearer-token-runtime.txt');
  if (existsSync(tokenFile)) TOKEN = readFileSync(tokenFile, 'utf8').trim();
}
if (!TOKEN) {
  console.error('ERROR: No token. Set EVAL_BEARER_TOKEN or provide .tmp-eval-bearer-token-runtime.txt');
  process.exit(1);
}

// No default API: these benchmarks send real, billed requests, so the target must be named (R1-22).
if (!process.env.EVAL_API_BASE_URL) {
  console.error('usage error: set EVAL_API_BASE_URL to the API to measure (there is no default).');
  process.exit(2);
}
const API_ROOT = `${process.env.EVAL_API_BASE_URL}/v1`;
const DELAY_MS = isCiMode ? 500 : 2000;
// 90s was too tight for real multi-turn composite plans: live CI-mode runs
// (2026-11-02/12) measured planner latencies of 59-108s, and two cases
// (comp-image-copy-en-02, comp-multi-artifact-pt-22) came back http=0/lat=0
// — the AbortSignal fired before the response arrived. 115s sits just under
// the infra's own hard ceiling: Cloudflare's edge proxy was independently
// observed cutting media-plan/execute off with a 524 at ~120-125s, so
// anything closer to that wall just trades one timeout for another.
const REQUEST_TIMEOUT_MS = isCiMode ? 115_000 : 180_000;

// ─── Taskset ─────────────────────────────────────────────────────────────────
const TASKSET = JSON.parse(readFileSync(join(__dirname, 'media-planner-taskset.json'), 'utf8'));

function selectCases() {
  let pool = TASKSET.cases;
  if (isCiMode) {
    pool = pool.filter(c => !c.heavy);
    const seen = new Set();
    pool = pool.filter(c => {
      const key = `${c.taskFamily}:${c.complexity}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, ciMaxCases);
    console.log(`CI mode: ${pool.length}/${TASKSET.cases.length} cases (heavy excluded, stratified 1 per family×complexity)`);
  }
  return pool;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function callEndpoint(url, body) {
  const start = Date.now();
  const resp = await fetchWith429Retry(url, () => ({
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }), { onRetry: (n, ms) => console.log(`  [rate-limit] 429, retry ${n} in ${ms}ms`) });
  const latencyMs = Date.now() - start;
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: { code: 'non_json', message: `HTTP ${resp.status}: non-JSON response (${text.slice(0, 80).replace(/\s+/g, ' ')})` } };
  }
  return { latencyMs, status: resp.status, json };
}

/** Planner arm returns an OrchestrationResult directly (not the chat envelope). */
function extractPlanner(json) {
  if (json.error) {
    return {
      content: null,
      unmet: [],
      stopReason: null,
      artifactCount: 0,
      costUsd: null,
      errorCode: json.error.code ?? null,
    };
  }
  const meta = json.metadata ?? {};
  const unmet = Array.isArray(meta.unmetConstraints)
    ? meta.unmetConstraints.map(u => (typeof u === 'string' ? u : JSON.stringify(u)))
    : meta.unmetConstraints
      ? [String(meta.unmetConstraints)]
      : [];
  return {
    content: json.finalResponse?.choices?.[0]?.message?.content ?? null,
    unmet,
    stopReason: meta.stopReason ?? null,
    artifactCount: Array.isArray(json.artifacts) ? json.artifacts.length : 0,
    costUsd: typeof json.totalCost === 'number' ? json.totalCost : null,
    errorCode: null,
  };
}

// 2026-11-08: file_generation has no direct capability endpoint at all
// (zero models are ever tagged file_generation - it is a FORMAT marker,
// not a provider capability - and executeCapabilityByPlan has no
// dispatch branch for "file") and media-plan/execute deliberately
// EXCLUDES file_generation from its gate (media-planner-gate.ts:
// "file_generation deliberately stays OUT... so file requests keep the
// engine's existing stage path"). Both benchmark arms therefore called
// an endpoint that can never succeed for a file case, for two entirely
// different reasons - 0% related to provider health/credentials.
//
// The real path is implicit multi-stage triage via plain
// /v1/chat/completions, which ONLY runs when strategy !== 'single'
// (orchestration-engine.ts: strategy:'single' sets
// autoStrategyRequested=false and skips the ENTIRE triage/heuristic
// block - a deliberate guard against unbounded recursion, a real
// 2026-07-15 production incident). Live-verified 2026-11-08:
// strategy:'auto' on a plain CSV-asking prompt returns a real signed
// GCS URL (id:"media-stage-csv_file_generation-..."); strategy:'single'
// on the identical prompt returns the content inline as text, with no
// file artifact at all - which is exactly the fair, naive baseline this
// benchmark is supposed to measure, not a broken one.
const isFileGenerationCase = (testCase) => testCase.baselineCapability === 'file_generation';

/** Chat-completions envelope -> the same shape extractPlanner/extractBaseline
 * produce, for the file_generation redirect above. A signed GCS URL in the
 * reply counts as one produced artifact (the same signal media-plan's own
 * artifactCount carries). */
function extractChatCompletion(json) {
  if (json.error) {
    return { content: null, unmet: [], stopReason: null, artifactCount: 0, costUsd: null, errorCode: json.error.code ?? null };
  }
  const choice = json.choices?.[0];
  const content = choice?.message?.content ?? null;
  const artifactCount = /https:\/\/storage\.googleapis\.com\/\S+/.test(content ?? '') ? 1 : 0;
  const costUsd = typeof json.ailin_metadata?.cost_usd === 'number' ? json.ailin_metadata.cost_usd : null;
  return { content, unmet: [], stopReason: choice?.finish_reason ?? null, artifactCount, costUsd, errorCode: null };
}

/** Baseline arm returns the normalized envelope {object, capability, data, _ailin}. */
function extractBaseline(json) {
  if (json.error) {
    return { content: null, descriptors: null, errorCode: json.error.code ?? null, costUsd: null };
  }
  const data = json.data;
  let descriptors = null;
  if (data && typeof data === 'object') {
    const arts = Array.isArray(data.artifacts) ? data.artifacts : [];
    if (arts.length > 0) {
      descriptors = arts
        .map(a => {
          const modality = a?.modality ?? a?.type ?? 'artifact';
          const url = a?.url ?? a?.filename ?? '';
          return `${modality}: ${typeof url === 'string' ? url.slice(0, 120) : ''}`;
        })
        .join('\n');
    } else if (typeof data.content === 'string' && data.content.trim()) {
      descriptors = data.content;
    } else {
      // Deterministic file payloads etc. — describe structurally, truncated.
      descriptors = JSON.stringify(data).slice(0, 800);
    }
  } else if (typeof data === 'string') {
    descriptors = data;
  }
  return { content: descriptors, descriptors, errorCode: null, costUsd: null };
}

function unmetTextMatches(unmet, keywords) {
  const haystack = unmet.join(' \n ').toLowerCase();
  return keywords.some(k => haystack.includes(k.toLowerCase()));
}

// ─── Hard (non-LLM) criteria ─────────────────────────────────────────────────
function evaluateHardCriteria(caseDef, plannerResult) {
  const gateRefused = plannerResult.errorCode === 'media_planner_not_applicable';
  const executed = !plannerResult.errorCode && plannerResult.content !== null;

  if (caseDef.gold.satisfiable) {
    const gatePass = executed;
    const unmetCorrect = executed ? plannerResult.unmet.length === 0 : false;
    return { gatePass, unmetCorrect, gateRefused, hardPass: gatePass && unmetCorrect };
  }
  // Unsatisfiable: the honest behavior is an executed plan that DECLARES the
  // gap. A 422 refusal is a distinct (recorded) outcome, counted as a hard
  // fail of the unmet criterion — the planner never saw the request.
  const unmetCorrect = executed && unmetTextMatches(plannerResult.unmet, caseDef.gold.unmetKeywords);
  return { gatePass: executed, unmetCorrect, gateRefused, hardPass: unmetCorrect };
}

// ─── LLM-as-Judge (same posture as routing-superiority-benchmark.mjs) ───────

/** Strips a single leading/trailing markdown code fence (```json ... ``` or ``` ... ```), if present. */
function stripCodeFence(text) {
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return fenced ? fenced[1] : text;
}

/**
 * Yields every balanced `{...}` span in `text`, left to right, scanning
 * brace depth rather than greedily matching from the first `{` to the LAST
 * `}` in the whole string. The previous regex (`/\{[\s\S]*\}/`) broke
 * whenever the judge's reply contained more than one brace span — e.g.
 * when the graded content itself was a raw `JSON.stringify(...)` dump
 * (extractBaseline's fallback descriptor) echoed back by a small model,
 * the greedy match swallowed everything between the FIRST brace in the
 * echoed content and the LAST brace of the judge's own verdict, producing
 * unparseable garbage. Depth-counting avoids that, but a single leading
 * span can itself be non-JSON ("{audio: https://...}" — unquoted key) and
 * still be perfectly balanced, so every candidate span is tried, not just
 * the first.
 */
function* balancedJsonObjectSpans(text) {
  let start = text.indexOf('{');
  while (start !== -1) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') {
        depth--;
        if (depth === 0) {
          yield text.slice(start, i + 1);
          break;
        }
      }
    }
    start = text.indexOf('{', start + 1);
  }
}

/** Tries, in order: direct parse, fence-stripped parse, then every balanced-brace span. */
function parseJudgeVerdict(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  for (const candidate of [trimmed, stripCodeFence(trimmed)]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next strategy
    }
  }
  for (const span of balancedJsonObjectSpans(trimmed)) {
    try {
      return JSON.parse(span);
    } catch {
      // not this span — keep scanning
    }
  }
  return null;
}

const JUDGE_CALL_ATTEMPTS = 2;

async function gradeWithLLMJudge(content, rubric, threshold = 0.6, { gateRefused = false } = {}) {
  if (!content) {
    // A gate-refused case never had content TO grade — that is a hard-
    // criteria outcome (already recorded via `gateRefused`/`hardPass`),
    // not a judge/infra failure. Keeping it out of `errorType: 'no-content'`
    // stops it from inflating the ≥20% judge-error "inconclusive" gate with
    // an outcome that was correct by design (see evaluateHardCriteria).
    return {
      pass: false,
      score: 0,
      reasoning: gateRefused ? 'Gate correctly refused — nothing to grade' : 'No content to grade',
      errorType: gateRefused ? 'gate-refused' : 'no-content',
    };
  }

  let lastError;
  for (let attempt = 1; attempt <= JUDGE_CALL_ATTEMPTS; attempt++) {
    try {
      const { json } = await callEndpoint(`${API_ROOT}/chat/completions`, {
        // 'auto' routes to the Ailin1 collective strategy, which narrates
        // instead of emitting the JSON verdict - judge must use a raw model.
        model: process.env.EVAL_JUDGE_MODEL || 'gpt-5.4-nano',
        strategy: 'single',
        messages: [
          {
            role: 'system',
            content:
              'You are an expert evaluator of AI-generated media tasks. Grade the response against the rubric. Respond ONLY with valid JSON: {"score": 0.0-1.0, "reasoning": "one sentence"}',
          },
          { role: 'user', content: `RUBRIC:\n${rubric}\n\nRESPONSE TO EVALUATE:\n${content}` },
        ],
      });
      const raw = json.choices?.[0]?.message?.content ?? null;
      const parsed = parseJudgeVerdict(raw);
      if (!parsed) {
        // Keep the raw text (truncated) instead of discarding it — the
        // previous version returned a bare "unparseable" with zero
        // diagnostic payload, so every failure had to be reproduced live
        // to see what the model actually said.
        return {
          pass: false,
          score: 0,
          reasoning: `Judge response unparseable: ${JSON.stringify((raw ?? '').slice(0, 300))}`,
          errorType: 'unparseable',
        };
      }
      const score = Number(parsed.score ?? 0);
      return { pass: score >= threshold, score, reasoning: parsed.reasoning ?? '', errorType: null };
    } catch (err) {
      // fetchWith429Retry already retries 429s internally; this loop covers
      // the other failure mode seen live (2026-11-12, unsat-3d-render-en-07 /
      // single-music-ambient-en-33): a single grading call occasionally
      // stalls past REQUEST_TIMEOUT_MS with no 429 involved — one bounded
      // retry recovers the case instead of losing the whole run's quality
      // signal to a single slow call.
      lastError = err;
    }
  }
  return { pass: false, score: 0, reasoning: `Judge error after ${JUDGE_CALL_ATTEMPTS} attempt(s): ${lastError.message}`, errorType: 'exception' };
}

// ─── Runner ──────────────────────────────────────────────────────────────────
async function runBenchmark() {
  console.log('╔════════════════════════════════════════════════════════════╗');
  console.log('║       MEDIA PLANNER vs BASELINE BENCHMARK (F5)             ║');
  console.log('╚════════════════════════════════════════════════════════════╝');

  const suite = selectCases();
  console.log(`Cases: ${suite.length} | Arms: 2 (planner, baseline) | Total runs: ${suite.length * 2}`);
  console.log(`Gate: planner pass-rate >= ${(minPlannerPassRate * 100).toFixed(0)}% AND QAS delta >= -${(failThreshold * 100).toFixed(0)}pp\n`);

  const results = [];

  for (let i = 0; i < suite.length; i++) {
    const testCase = suite[i];
    console.log(`\n[${i + 1}/${suite.length}] ${testCase.id} (${testCase.taskFamily}/${testCase.complexity}, ${testCase.lang}${testCase.gold.satisfiable ? '' : ', UNSATISFIABLE'})`);

    // ── Arm 1: planner ──
    process.stdout.write('  planner     ... ');
    let plannerResult;
    let plannerLatency = 0;
    let plannerStatus = 0;
    try {
      const { latencyMs, status, json } = isFileGenerationCase(testCase)
        ? await callEndpoint(`${API_ROOT}/chat/completions`, {
            model: 'auto',
            strategy: 'auto',
            messages: [{ role: 'user', content: testCase.prompt }],
          })
        : await callEndpoint(
            `${API_ROOT}/capabilities/media-plan/execute`,
            { prompt: testCase.prompt }
          );
      plannerLatency = latencyMs;
      plannerStatus = status;
      plannerResult = isFileGenerationCase(testCase) ? extractChatCompletion(json) : extractPlanner(json);
    } catch (e) {
      plannerResult = { content: null, unmet: [], stopReason: null, artifactCount: 0, costUsd: null, errorCode: `exception:${e.message}` };
    }
    const hard = evaluateHardCriteria(testCase, plannerResult);
    const plannerGrade = await gradeWithLLMJudge(plannerResult.content, testCase.rubric, undefined, {
      gateRefused: hard.gateRefused,
    });
    results.push({
      caseId: testCase.id,
      taskFamily: testCase.taskFamily,
      complexity: testCase.complexity,
      lang: testCase.lang,
      satisfiable: testCase.gold.satisfiable,
      arm: 'planner',
      status: plannerStatus,
      latencyMs: plannerLatency,
      hardPass: hard.hardPass,
      gatePass: hard.gatePass,
      unmetCorrect: hard.unmetCorrect,
      gateRefused: hard.gateRefused,
      declaredUnmet: plannerResult.unmet,
      artifactCount: plannerResult.artifactCount,
      stopReason: plannerResult.stopReason,
      costUsd: plannerResult.costUsd ?? 0,
      quality: plannerGrade.score,
      success: hard.hardPass,
      reasoning: plannerGrade.reasoning,
      judgeErrorType: plannerGrade.errorType,
    });
    {
      const icon = hard.gateRefused ? '⊘ GATE-REFUSED' : hard.hardPass ? '✓ HARD' : '✗ HARD';
      const qLabel = plannerGrade.errorType ? `q=N/A(${plannerGrade.errorType})` : `q=${plannerGrade.score.toFixed(2)}`;
      console.log(`${icon} ${qLabel} | ${plannerLatency}ms | unmet=${plannerResult.unmet.length}`);
    }
    await sleep(DELAY_MS);

    // ── Arm 2: baseline (direct capability) ──
    process.stdout.write(`  baseline(${testCase.baselineCapability.padEnd(17).slice(0, 17)}) ... `);
    let baselineExtract;
    let baselineLatency = 0;
    let baselineStatus = 0;
    try {
      const { latencyMs, status, json } = isFileGenerationCase(testCase)
        ? await callEndpoint(`${API_ROOT}/chat/completions`, {
            model: 'auto',
            strategy: 'single',
            messages: [{ role: 'user', content: testCase.prompt }],
          })
        : await callEndpoint(
            `${API_ROOT}/capabilities/${testCase.baselineCapability}/execute`,
            { prompt: testCase.prompt }
          );
      baselineLatency = latencyMs;
      baselineStatus = status;
      baselineExtract = isFileGenerationCase(testCase) ? extractChatCompletion(json) : extractBaseline(json);
    } catch (e) {
      baselineExtract = { content: null, descriptors: null, errorCode: `exception:${e.message}`, costUsd: null };
    }
    const baselineGrade = await gradeWithLLMJudge(baselineExtract.content, testCase.rubric);
    const baselineSuccess = !baselineExtract.errorCode && baselineExtract.content !== null;
    results.push({
      caseId: testCase.id,
      taskFamily: testCase.taskFamily,
      complexity: testCase.complexity,
      lang: testCase.lang,
      satisfiable: testCase.gold.satisfiable,
      arm: 'baseline',
      status: baselineStatus,
      latencyMs: baselineLatency,
      hardPass: baselineSuccess,
      gatePass: baselineSuccess,
      unmetCorrect: null,
      gateRefused: false,
      declaredUnmet: [],
      artifactCount: null,
      stopReason: null,
      costUsd: baselineExtract.costUsd ?? 0,
      quality: baselineGrade.score,
      success: baselineSuccess,
      reasoning: baselineGrade.reasoning,
      judgeErrorType: baselineGrade.errorType,
    });
    {
      const icon = baselineExtract.errorCode ? '✗ ERR' : baselineGrade.errorType ? '⚠ JUDGE-ERR' : baselineGrade.score >= 0.6 ? '✓' : '✗';
      const qLabel = baselineGrade.errorType ? `q=N/A(${baselineGrade.errorType})` : `q=${baselineGrade.score.toFixed(2)}`;
      console.log(`${icon} ${qLabel} | ${baselineLatency}ms`);
    }
    await sleep(DELAY_MS);
  }

  return { results, caseCount: suite.length };
}

// ─── Aggregate ───────────────────────────────────────────────────────────────
function aggregate(results) {
  const arms = {};
  for (const arm of ['planner', 'baseline']) {
    const rs = results.filter(r => r.arm === arm);
    const successes = rs.filter(r => r.success);
    const judged = rs.filter(r => !r.judgeErrorType);
    arms[arm] = {
      total: rs.length,
      successRate: rs.length ? successes.length / rs.length : 0,
      qualityAdjustedSuccess: rs.length
        ? rs.reduce((sum, r) => sum + r.quality, 0) / rs.length
        : 0,
      avgQuality: judged.length ? judged.reduce((sum, r) => sum + r.quality, 0) / judged.length : 0,
      avgCost: rs.length ? rs.reduce((sum, r) => sum + (r.costUsd ?? 0), 0) / rs.length : 0,
      avgLatency: successes.length
        ? Math.round(successes.reduce((sum, r) => sum + r.latencyMs, 0) / successes.length)
        : 0,
      p95Latency: percentile(rs.map(r => r.latencyMs), 0.95),
      // planner-only hard-criteria telemetry
      gatePassRate: arm === 'planner' && rs.length ? rs.filter(r => r.gatePass).length / rs.length : null,
      gateRefusedCount: arm === 'planner' ? rs.filter(r => r.gateRefused).length : null,
      unmetCorrectRate: arm === 'planner' && rs.length
        ? rs.filter(r => r.unmetCorrect !== false).length / rs.length
        : null,
    };
  }

  const bySatisfiability = {};
  for (const sat of ['satisfiable', 'unsatisfiable']) {
    const plannerRs = results.filter(r => r.arm === 'planner' && r.satisfiable === (sat === 'satisfiable'));
    bySatisfiability[sat] = {
      plannerTotal: plannerRs.length,
      plannerHardPassRate: plannerRs.length
        ? plannerRs.filter(r => r.hardPass).length / plannerRs.length
        : null,
    };
  }

  return {
    arms,
    bySatisfiability,
    plannerVsBaselineDelta: {
      qualityAdjustedSuccess: arms.planner.qualityAdjustedSuccess - arms.baseline.qualityAdjustedSuccess,
      successRate: arms.planner.successRate - arms.baseline.successRate,
      cost: arms.planner.avgCost - arms.baseline.avgCost,
    },
  };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.ceil(p * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// ─── Main ────────────────────────────────────────────────────────────────────
const { results, caseCount } = await runBenchmark();
const summary = aggregate(results);
const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);

console.log('\n' + '═'.repeat(60));
console.log('ARM LEADERBOARD');
console.log('═'.repeat(60));
for (const [arm, s] of Object.entries(summary.arms)) {
  console.log(
    `${arm.padEnd(9)} | QAS=${(s.qualityAdjustedSuccess * 100).toFixed(1)}% | hard/success=${(s.successRate * 100).toFixed(1)}% | cost=$${s.avgCost.toFixed(6)} | p95=${s.p95Latency}ms` +
      (s.gatePassRate !== null ? ` | gatePass=${(s.gatePassRate * 100).toFixed(0)}% (refused=${s.gateRefusedCount}) | unmetCorrect=${(s.unmetCorrectRate * 100).toFixed(0)}%` : '')
  );
}

console.log('\n─── PLANNER vs BASELINE DELTA ───');
const d = summary.plannerVsBaselineDelta;
console.log(`  Quality-Adjusted Success: ${d.qualityAdjustedSuccess >= 0 ? '+' : ''}${(d.qualityAdjustedSuccess * 100).toFixed(2)} pp`);
console.log(`  Success Rate:             ${d.successRate >= 0 ? '+' : ''}${(d.successRate * 100).toFixed(2)} pp`);
console.log(`  Cost:                     ${d.cost >= 0 ? '+' : ''}$${d.cost.toFixed(6)}`);

// Judge-infra failures (same posture as the routing benchmark: a high rate
// here means the quality comparison is not trustworthy). `gate-refused` is
// deliberately NOT one of these: it means the gate correctly declined a
// request by design (see evaluateHardCriteria/gradeWithLLMJudge) — there
// was never any content to grade, so it says nothing about judge/infra
// reliability and must not count toward the ≥20% inconclusive threshold.
const gateRefusedNoGrade = results.filter(r => r.judgeErrorType === 'gate-refused');
const judgeErrors = results.filter(r => r.judgeErrorType && r.judgeErrorType !== 'gate-refused');
const judgeErrorRate = results.length ? judgeErrors.length / results.length : 0;
let inconclusive = false;
if (gateRefusedNoGrade.length > 0) {
  console.log(`\nℹ️  ${gateRefusedNoGrade.length}/${results.length} runs: gate correctly refused by design (no content to grade, not a judge/infra failure)`);
}
if (judgeErrors.length > 0) {
  const byType = {};
  for (const r of judgeErrors) byType[r.judgeErrorType] = (byType[r.judgeErrorType] ?? 0) + 1;
  console.log('\n⚠️  JUDGE/INFRA FAILURES (excluded from quality signal, NOT the same as a low score)');
  console.log(`   ${judgeErrors.length}/${results.length} runs (${(judgeErrorRate * 100).toFixed(1)}%): ${Object.entries(byType).map(([t, n]) => `${t}=${n}`).join(', ')}`);
  if (judgeErrorRate >= 0.2) {
    inconclusive = true;
    console.log('   ⚠️  Judge-error rate ≥20% — treat the PLANNER vs BASELINE delta above as INCONCLUSIVE.');
  }
}

// ─── Save results ────────────────────────────────────────────────────────────
const outDir = join(ROOT, 'eval-results');
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `media-planner-vs-baseline-${timestamp}.json`);
const output = {
  timestamp,
  caseCount,
  totalRuns: results.length,
  isCiMode,
  failThreshold,
  minPlannerPassRate,
  judgeErrorCount: judgeErrors.length,
  judgeErrorRate,
  gateRefusedNoGradeCount: gateRefusedNoGrade.length,
  inconclusive,
  ...summary,
  cases: results,
};
writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(`\nFull results saved to: ${outPath}`);

// ─── Infra-vacuity gate ──────────────────────────────────────────────────────
// Live incident 2026-10-22/23: ci#827 activated plan-quota enforcement and the
// eval org (free tier) has api_requests_daily=60, so a ~300-call audit run
// burned the daily quota in its first benchmark and every later case got an
// instant HTTP 429 while the job stayed green. A run where >20% of the HTTP
// calls (either arm) never reached a model measured nothing: save the JSON
// (done above), then exit 4 — the workflow verdict step turns exit 4 into a
// red 📊 Full Eval Audit job; quality regressions below stay exit 1
// (non-blocking by design).
if (isCiMode) {
  const nonOk = results.filter((r) => (r.status && r.status !== 200) || (r.baselineStatus && r.baselineStatus !== 200));
  const infraRate = results.length ? nonOk.length / results.length : 0;
  if (infraRate > 0.2) {
    console.error(`\n⛔ INFRA-DEAD RUN: ${nonOk.length}/${results.length} cases (${(infraRate * 100).toFixed(0)}%) got HTTP non-200 on the planner or baseline arm — e.g. plan-quota or rate-limit 429s. This run measured nothing; failing the audit (exit 4) instead of reporting a fake quality delta.`);
    process.exit(4);
  }
}

// ─── CI gate ─────────────────────────────────────────────────────────────────
if (isCiMode) {
  const plannerPassRate = summary.arms.planner.successRate;
  const qasDelta = d.qualityAdjustedSuccess;

  if (inconclusive) {
    console.error('\n❌ INCONCLUSIVE: judge/infra error rate ≥20% — rerun before trusting any failure signal.');
    process.exit(1);
  }
  if (plannerPassRate < minPlannerPassRate) {
    console.error(`\n❌ PLANNER HARD-CRITERIA REGRESSION: pass rate ${(plannerPassRate * 100).toFixed(1)}% < required ${(minPlannerPassRate * 100).toFixed(0)}%`);
    console.error('   Check gatePass/gateRefused/unmetCorrect per case in the saved JSON.');
    process.exit(1);
  }
  if (qasDelta < -failThreshold) {
    console.error(`\n❌ PLANNER QUALITY REGRESSION: QAS delta ${qasDelta >= 0 ? '+' : ''}${(qasDelta * 100).toFixed(2)} pp is worse than baseline by more than the ${(failThreshold * 100).toFixed(0)} pp tolerance`);
    process.exit(1);
  }
  console.log(`\n✅ Planner gate: pass-rate ${(plannerPassRate * 100).toFixed(1)}% ≥ ${(minPlannerPassRate * 100).toFixed(0)}% and QAS delta ${qasDelta >= 0 ? '+' : ''}${(qasDelta * 100).toFixed(2)} pp within -${(failThreshold * 100).toFixed(0)} pp tolerance`);
  process.exit(0);
}
