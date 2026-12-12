// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Vendor family of a model, and the independence rule of a judge (R1-18).
 *
 * A judge of the same family as the author of the text it grades shares the author's blind spots
 * and prefers its own style, so its verdict is not evidence. The family is the lab that trained the
 * weights, not the host that serves them: `openrouter/anthropic/claude-x` and `claude-x` on Bedrock
 * are both Anthropic. Detection is by model id first (an aggregator's id names the lab), then by a
 * first-party provider name.
 *
 * An id can name more than one lab (a distilled `deepseek-r1-distill-llama`): every family it
 * names counts, so independence needs the two sets to be disjoint. A judge whose family cannot be
 * resolved is never independent: the rule fails closed on the side the platform controls.
 */

export interface ModelRef {
  id: string;
  provider?: string | null;
}

/** Lab patterns, matched against the lower-cased model id. */
const MODEL_FAMILY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[/:_.-])(?:gpt|chatgpt|davinci|babbage|o[1-9](?:-|$)|codex|dall-e|whisper)/, 'openai'],
  [/(?:^|[/:_.-])(?:openai)(?:[/:_.-]|$)/, 'openai'],
  [/claude|anthropic/, 'anthropic'],
  [/gemini|gemma|palm-?2|bison|google/, 'google'],
  [/grok|x-ai|(?:^|\/)xai(?:\/|$)/, 'xai'],
  [/deepseek/, 'deepseek'],
  [/llama|meta-/, 'meta'],
  [/mistral|mixtral|codestral|ministral|magistral|devstral|pixtral/, 'mistral'],
  [/qwen|qwq/, 'alibaba'],
  [/(?:^|[/:_.-])(?:glm|chatglm|zhipu|z-ai)/, 'zhipu'],
  [/kimi|moonshot/, 'moonshot'],
  [/(?:^|[/:_.-])command(?:-|$)|cohere|(?:^|[/:_.-])aya(?:-|$)/, 'cohere'],
  [/(?:^|[/:_.-])phi-?[0-9]|microsoft/, 'microsoft'],
  [/(?:^|[/:_.-])nova-(?:pro|lite|micro|premier)|amazon/, 'amazon'],
  [/minimax|abab/, 'minimax'],
  [/nemotron|nvidia/, 'nvidia'],
  [/jamba|ai21/, 'ai21'],
  [/(?:^|[/:_.-])sonar(?:-|$)|perplexity/, 'perplexity'],
  [/ernie|baidu/, 'baidu'],
  [/doubao|bytedance|seed-/, 'bytedance'],
  [/hunyuan|tencent/, 'tencent'],
  [/(?:^|[/:_.-])yi-|01-ai/, '01ai'],
];

/** Providers that only serve their own lab's models. Aggregators and clouds are absent on purpose. */
const FIRST_PARTY_PROVIDERS: Readonly<Record<string, string>> = {
  openai: 'openai',
  'azure-openai': 'openai',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  'google-ai': 'google',
  vertex: 'google',
  xai: 'xai',
  'x-ai': 'xai',
  grok: 'xai',
  deepseek: 'deepseek',
  'deepseek-native': 'deepseek',
  mistral: 'mistral',
  cohere: 'cohere',
  moonshot: 'moonshot',
  zhipu: 'zhipu',
  minimax: 'minimax',
  perplexity: 'perplexity',
  ai21: 'ai21',
};

/** Every lab family the reference names; empty when none can be resolved. */
export function modelFamilies(model: ModelRef): ReadonlySet<string> {
  const id = model.id.trim().toLowerCase();
  const families = new Set<string>();
  for (const [pattern, family] of MODEL_FAMILY_PATTERNS) {
    if (pattern.test(id)) families.add(family);
  }
  if (families.size === 0 && model.provider) {
    const family = FIRST_PARTY_PROVIDERS[model.provider.trim().toLowerCase()];
    if (family) families.add(family);
  }
  return families;
}

/**
 * Identity keys of an author: its families, or, when none resolves, its provider and id. An author
 * the platform cannot classify still excludes a judge served by the same provider or with the same id.
 */
function authorKeys(author: ModelRef): ReadonlySet<string> {
  const families = modelFamilies(author);
  if (families.size > 0) return families;
  const keys = new Set<string>([`id:${author.id.trim().toLowerCase()}`]);
  if (author.provider) keys.add(`provider:${author.provider.trim().toLowerCase()}`);
  return keys;
}

function judgeKeys(judge: ModelRef): ReadonlySet<string> {
  const keys = new Set<string>(modelFamilies(judge));
  keys.add(`id:${judge.id.trim().toLowerCase()}`);
  if (judge.provider) keys.add(`provider:${judge.provider.trim().toLowerCase()}`);
  return keys;
}

export type IndependenceVerdict =
  | { independent: true }
  | { independent: false; reason: 'judge_family_unknown' | 'same_family' | 'no_author'; detail: string };

/**
 * Whether `judge` may grade text written by `authors`. Strict mode (the gold-set gate and the
 * calibration harness) also refuses an author whose family is unknown.
 */
export function judgeIndependence(
  judge: ModelRef,
  authors: readonly ModelRef[],
  options: { strictAuthors?: boolean } = {}
): IndependenceVerdict {
  if (modelFamilies(judge).size === 0) {
    return { independent: false, reason: 'judge_family_unknown', detail: `the family of judge ${judge.id} is unknown` };
  }
  if (authors.length === 0) {
    return { independent: false, reason: 'no_author', detail: 'the authors of the graded text are unknown' };
  }
  const mine = judgeKeys(judge);
  for (const author of authors) {
    if (options.strictAuthors && modelFamilies(author).size === 0) {
      return { independent: false, reason: 'no_author', detail: `the family of author ${author.id} is unknown` };
    }
    const shared = [...authorKeys(author)].filter((key) => mine.has(key));
    if (shared.length > 0) {
      return { independent: false, reason: 'same_family', detail: `judge ${judge.id} and author ${author.id} share ${shared.join(', ')}` };
    }
  }
  return { independent: true };
}

export class JudgeIndependenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JudgeIndependenceError';
  }
}

/** Throws unless the verdict of `judge` on text by `authors` is independent. */
export function assertJudgeIndependent(judge: ModelRef, authors: readonly ModelRef[], options: { strictAuthors?: boolean } = {}): void {
  const verdict = judgeIndependence(judge, authors, options);
  if (!verdict.independent) throw new JudgeIndependenceError(verdict.detail);
}
