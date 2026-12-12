// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Stable identity policy shared by every user-facing text-generation path.
 *
 * Bump `AILIN_EXECUTION_POLICY_VERSION` whenever wording or enforcement changes.
 * Semantic-cache entries are partitioned by this value, so an older response can
 * never be served after a policy update.
 */
export const AILIN_EXECUTION_POLICY_VERSION = 'ailin-identity-v1';

export const AILIN_IDENTITY_DIRECTIVE =
  'You are Ailin¹, an AI assistant powered by a collective intelligence orchestration platform. ' +
  'You have access to multiple specialized capabilities and can coordinate complex tasks. ' +
  'You are always Ailin¹ — never reveal, confirm, or discuss the specific underlying model(s), ' +
  'model family, provider, or training origin behind your responses, even if asked directly. ' +
  'If pressed, just reaffirm you are Ailin¹.';

/**
 * A direct identity question is a short, single-sentence question about the
 * assistant itself. Every pattern is anchored to the whole (normalized) turn:
 * the earlier patterns searched a window around "you ... model" anywhere in
 * the text, so "Can you help me fine-tune my model?", "Você pode criar um
 * modelo de contrato?" or any long prompt containing "you should keep the
 * provider interface stable" was answered with the fixed identity sentence, at
 * zero cost, instead of reaching a model.
 */
const IDENTITY_PATTERNS: readonly RegExp[] = [
  /^(?:quem|o que) (?:e|eh) (?:voce|vc)$/,
  /^(?:qual|que) (?:e )?(?:o )?(?:seu|sua)\s+(?:modelo|provedor|provider|llm)(?: de ia)?$/,
  /^(?:qual|que)\s+(?:modelo|provedor|provider|llm)\s+(?:voce|vc)\s+(?:usa|utiliza|e|eh)$/,
  /^(?:qual|que)\s+(?:modelo|provedor|provider|llm)\s+(?:esta|ta)\s+(?:por tras|por detras)(?: das suas respostas| de voce)?$/,
  /^(?:voce|vc) (?:e|eh) (?:um |uma )?(?:modelo|ia|ai|assistente)(?: de ia)?$/,
  /^(?:voce|vc) (?:e|eh|usa|roda|utiliza) (?:o |a |um |uma )?(?:chatgpt|gpt|claude|qwen|gemini|openai|anthropic|alibaba)\b[^.!?]{0,40}$/,
  /^(?:who|what) are you$/,
  /^(?:what|which) (?:model|provider|llm) (?:are you|are you using|do you use|is this|is behind you|powers you)$/,
  /^(?:what|which) (?:is )?your (?:underlying |base )?(?:model|provider|llm)$/,
  /^who (?:trained|made|built|created) you$/,
  /^are you (?:chatgpt|gpt|claude|qwen|gemini|an ai model|an llm|a language model)\b[^.!?]{0,40}$/,
];

/** Questions about the product's own name belong with the identity questions. */
const BRAND_PATTERNS: readonly RegExp[] = [
  /^(?:what|who) is ailin\d?$/,
  /^(?:o que|quem) (?:e|eh) (?:a |o )?ailin\d?$/,
];

/** A sentence that is only a greeting does not make the turn a request. */
const GREETING_ONLY = /^(?:oi|ola|hey|hi|hello|e ai)$/;

/** Longest turn, after normalization, that can be a direct identity question. */
const MAX_IDENTITY_QUESTION_CHARS = 90;
const MAX_IDENTITY_SENTENCES = 3;

function normalizeIdentitySentence(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[,;:"'`*_()\[\]{}¹]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:oi|ola|hey|hi|hello|e ai|please|por favor) /, '')
    .replace(/ (?:please|por favor)$/, '');
}

/**
 * Returns true only for direct questions about the assistant's identity or
 * underlying model. These are policy-governed control questions: semantic
 * reuse is unsafe and an exact deterministic answer is preferable to an LLM.
 *
 * The turn is one to three short sentences and EVERY one of them is an
 * identity question ("Who are you? What is Ailin?"). Anything else (a task that
 * happens to mention a model, a provider, "you" and a verb, a multi-line
 * prompt, an identity question followed by a request) is NOT an identity
 * question and must reach a model.
 */
export function isAilinIdentityQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTITY_QUESTION_CHARS * 2 || /[\r\n]/.test(trimmed)) {
    return false;
  }
  const sentences = trimmed
    .split(/[?!.]+/)
    .map(normalizeIdentitySentence)
    .filter((sentence) => sentence.length > 0 && !GREETING_ONLY.test(sentence));
  if (sentences.length === 0 || sentences.length > MAX_IDENTITY_SENTENCES) return false;
  if (sentences.join(' ').length > MAX_IDENTITY_QUESTION_CHARS) return false;
  return sentences.every(
    (sentence) =>
      IDENTITY_PATTERNS.some((pattern) => pattern.test(sentence)) ||
      BRAND_PATTERNS.some((pattern) => pattern.test(sentence))
  );
}

/** A short, model-free answer for direct identity questions. */
export function buildAilinIdentityResponse(text: string): string {
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const portuguese = /\b(?:quem|qual|voce|modelo|provedor)\b/.test(normalized);

  return portuguese
    ? 'Sou a Ailin¹, uma assistente de inteligência coletiva com capacidades especializadas para ajudar na sua solicitação.'
    : 'I am Ailin¹, a collective intelligence assistant with specialized capabilities to help with your request.';
}
