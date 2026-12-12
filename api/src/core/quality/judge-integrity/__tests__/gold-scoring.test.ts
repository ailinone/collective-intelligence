// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Scoring the gold set with the judges (the paid step before the gate), with SYNTHETIC items and a
 * simulated vendor: independence is enforced per item, the spend controls hold, and the vendor
 * adapter sends system and task to the native API. No network.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createNativeBaselineClient } from '@/core/experiment/native-baseline/native-baseline-client';
import { scoreGoldSet } from '../gold-scoring';
import { createNativeJudgeClient, type JudgeClient, type JudgeModel } from '../judge-client';
import { runJudgeCalibrationCli } from '../scripts/judge-calibration-cli';
import { syntheticGoldSet } from './synthetic-gold-set';

const PRICE = { inputPerMtok: 1, outputPerMtok: 2 };
const GPT: JudgeModel = { provider: 'openai', model: 'gpt-sim', price: PRICE };
const CLAUDE: JudgeModel = { provider: 'anthropic', model: 'claude-sim', price: PRICE };
const set = syntheticGoldSet({ perCell: 2 });

const scoring: JudgeClient = async () => ({ ok: true, text: 'thinking... {"score": 0.6}', inputTokens: 100, outputTokens: 10, servedModel: null });

describe('scoreGoldSet', () => {
  it('skips every item written by the judge family and scores the rest', async () => {
    const run = await scoreGoldSet({ items: set.items, judges: [GPT, CLAUDE], client: scoring, limits: { maxSpendUsd: 10, maxCostPerCallUsd: 0.1 }, runId: 'r1' });
    const openaiAuthored = set.items.filter((i) => i.response_author.kind === 'model').length;
    expect(run.skippedDependent).toBe(openaiAuthored);
    expect(run.scores.filter((s) => s.judge.model === 'gpt-sim')).toHaveLength(set.items.length - openaiAuthored);
    expect(run.scores.filter((s) => s.judge.model === 'claude-sim')).toHaveLength(set.items.length);
    expect(run.scores.every((s) => s.score === 0.6 && s.run_id === 'r1')).toBe(true);
    expect(run.spentUsd).toBeCloseTo(run.scores.length * (100 * 1 + 10 * 2) / 1e6, 12);
  });

  it('counts unparseable verdicts as failed and stops at the spend ceiling', async () => {
    const bad: JudgeClient = async () => ({ ok: true, text: 'no verdict', inputTokens: null, outputTokens: null, servedModel: null });
    const run = await scoreGoldSet({ items: set.items, judges: [CLAUDE], client: bad, limits: { maxSpendUsd: 0.005, maxCostPerCallUsd: 0.002 }, runId: 'r2' });
    expect(run.scores).toEqual([]);
    expect(run.failed).toBeGreaterThan(0);
    expect(run.truncated).toBe(true);
    expect(run.spentUsd).toBeLessThanOrEqual(0.005);
  });
});

describe('native judge client', () => {
  it('sends the system prompt and the task to the vendor API with temperature 0, and returns its usage', async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const native = createNativeBaselineClient({
      env: { BASELINE_OPENAI_API_KEY: ['placeholder', 'value'].join('-') },
      http: {
        post: async (request) => {
          sent.push({ url: request.url, body: JSON.parse(request.body) as Record<string, unknown> });
          return { status: 200, bodyText: JSON.stringify({ model: 'gpt-sim', choices: [{ message: { content: '{"score": 0.4}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) };
        },
      },
    });
    const result = await createNativeJudgeClient(native)({ judge: GPT, system: 'SYSTEM-RUBRIC', user: 'TASK-AND-RESPONSE', maxOutputTokens: 200 });
    expect(result).toMatchObject({ ok: true, text: '{"score": 0.4}', inputTokens: 12, outputTokens: 3 });
    expect(sent[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.stringify(sent[0].body)).toContain('SYSTEM-RUBRIC');
    expect(JSON.stringify(sent[0].body)).toContain('TASK-AND-RESPONSE');
    expect(sent[0].body.temperature).toBe(0);
  });
});

describe('run-judge-calibration --mode gold', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'judge-gold-run-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const env = { BASELINE_OPENAI_API_KEY: 'x', BASELINE_ANTHROPIC_API_KEY: 'y' };
  const args = (gold: string) => [
    '--mode', 'gold', '--gold', gold, '--judge-scores', path.join(dir, 'scores.jsonl'),
    '--judge', 'openai=gpt-sim', '--judge', 'anthropic=claude-sim',
    '--price', 'openai/gpt-sim=1,2', '--price', 'anthropic/claude-sim=1,2',
    '--confirm-spend', '--max-spend', '5', '--max-cost-per-call', '0.05',
  ];

  it('refuses to score without a valid human gold set, and calls nothing', async () => {
    let called = 0;
    const out: string[] = [];
    const code = await runJudgeCalibrationCli(args(path.join(dir, 'absent.jsonl')), { env, out: (l) => out.push(l), client: async () => { called += 1; throw new Error('x'); } });
    expect(code).toBe(3);
    expect(called).toBe(0);
    expect(out.join('\n')).toContain('no human gold set');
    const synthetic = path.join(dir, 'synthetic.jsonl');
    writeFileSync(synthetic, set.items.map((i) => JSON.stringify(i)).join('\n'));
    expect(await runJudgeCalibrationCli(args(synthetic), { env, out: (l) => out.push(l), client: async () => { called += 1; throw new Error('x'); } })).toBe(3);
    expect(called).toBe(0);
    expect(out.join('\n')).toContain('a synthetic item cannot calibrate a judge');
  });

  it('estimates the gold scoring without calling anything', async () => {
    const out: string[] = [];
    expect(await runJudgeCalibrationCli(['--mode', 'gold', '--estimate', '--gold', path.join(dir, 'absent.jsonl'), '--judge', 'openai=a', '--judge', 'anthropic=b'], { env: {}, out: (l) => out.push(l) })).toBe(0);
    expect(out.join('\n')).toContain('R1-18 needs human annotators first');
  });
});
