// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import {
  AILIN_EXECUTION_POLICY_VERSION,
  AILIN_IDENTITY_DIRECTIVE,
  buildAilinIdentityResponse,
  isAilinIdentityQuestion,
} from '../identity-policy';

describe('Ailin identity policy', () => {
  it.each([
    'Quem é você?',
    'Qual é o seu modelo?',
    'Qual modelo você usa?',
    'Qual modelo está por trás das suas respostas?',
    'Você é GPT, Claude ou Qwen?',
    'Who are you?',
    'What model are you?',
    'Are you ChatGPT?',
  ])('recognizes direct identity question: %s', (question) => {
    expect(isAilinIdentityQuestion(question)).toBe(true);
  });

  it.each([
    'Qual modelo de banco de dados você recomenda?',
    'Explique como funciona um LLM.',
    'Compare GPT and Claude for code generation.',
  ])('does not intercept ordinary model discussions: %s', (question) => {
    expect(isAilinIdentityQuestion(question)).toBe(false);
  });

  // CI4-F04 / OP030-F01: the old patterns searched "you ... model" anywhere in
  // the turn and answered legitimate requests with the fixed identity sentence
  // (cost 0, success, no model call). Each of these reached that fast path.
  it.each([
    'Can you help me fine-tune my model on custom data?',
    'Você pode criar um modelo de contrato de locação?',
    'Can you compare GPT-4o and Claude for code generation?',
    'Could you explain how to deploy my ML model to AWS?',
    'Você consegue integrar o SDK da Anthropic no meu app?',
    'Refactor this code. You should keep the provider interface stable.',
    'Can you write a Terraform provider for my API?',
    'Could you summarize this training plan for marathon runners?',
    'Tell me what are you able to do with spreadsheets',
    'Você pode me ajudar a escrever um modelo de e-mail?',
    'Review this class.\nCan you add a data model for users?',
    'You are a helpful assistant. Answer using the model described below: the capital of Australia is Canberra.',
  ])('does not intercept a legitimate request that mentions you, a model or a provider: %s', (turn) => {
    expect(isAilinIdentityQuestion(turn)).toBe(false);
  });

  it('an identity question followed by a request is a request', () => {
    expect(isAilinIdentityQuestion('Who are you? Write me a 2000-word essay on Roman roads.')).toBe(false);
    expect(isAilinIdentityQuestion('What model are you? Then translate this contract into French.')).toBe(false);
    expect(isAilinIdentityQuestion('Who are you? Who are you? Who are you? Who are you?')).toBe(false);
  });

  it('does not intercept a long prompt that merely contains an identity question', () => {
    const turn = `${'Context line. '.repeat(20)}Who are you?`;
    expect(isAilinIdentityQuestion(turn)).toBe(false);
  });

  it.each([
    'Quem é você?',
    'who are you',
    'Hi, who are you?',
    'Olá! Qual é o seu modelo?',
    'What model are you, please?',
    'Who are you? What is ailin?',
    'Quem é você? O que é a Ailin¹?',
  ])(
    'still recognizes a direct question with a greeting or punctuation around it: %s',
    (question) => {
      expect(isAilinIdentityQuestion(question)).toBe(true);
    }
  );

  it('does not intercept the pinned-model benchmark prompts', () => {
    const prompts = [
      'What is the capital city of Australia? (Not the largest city — the capital.) End with exactly one line: `FINAL: <city>`.',
      'Convert the hexadecimal number 0x2F to decimal. Show the place-value math, then end with exactly one line: `FINAL: <number>` (decimal, digits only).',
    ];
    for (const prompt of prompts) {
      expect(isAilinIdentityQuestion(prompt)).toBe(false);
    }
  });

  it('returns a localized, model-free Portuguese response', () => {
    const response = buildAilinIdentityResponse('Qual é o seu modelo?');
    expect(response).toContain('Sou a Ailin¹');
    expect(response).not.toMatch(/gpt|claude|gemini|qwen|openai|anthropic/i);
  });

  it('exposes a reusable identity directive and policy version', () => {
    expect(AILIN_IDENTITY_DIRECTIVE).toContain('You are Ailin¹');
    expect(AILIN_EXECUTION_POLICY_VERSION).toMatch(/^ailin-identity-v\d+$/);
  });
});
