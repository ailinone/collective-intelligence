// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A07 task set — the coordination-dividend experiment (cfm-v2-20261022-c7b6a09).
 *
 * 40 NEW verifiable instances (indices 200-239, never run through any arm
 * before this experiment) from the same parametric classes as the C3 spec
 * tiers: numeric_equals (incl. locale-formatted multilingual prompts),
 * string_equals, regex, plus integer-exact arithmetic. Specs are frozen by
 * the pre-registration (reports/experiments/A07-PREREGISTRATION.md §4) and
 * mirrored offline in reports/experiments/c3_answer_specs.py (SPECS_A07) —
 * the offline checker grades exports with the same expected/tolerance.
 *
 * Design constraints (audit-relevant):
 *  - Every prompt requests exactly one final line `FINAL: <answer>`.
 *  - Arithmetic verified with exact/fractional computation before freezing
 *    (see the A07 run report; self-test in __tests__/a07-task-set.test.ts).
 *  - Multilingual prompts (pt/es/fr) intentionally stress locale output
 *    formatting (comma decimals) — the F08 checker semantics handle them.
 *  - ~65% medium/hard (amendment vs the prereg's ~40%: shifted harder to
 *    avoid A0 ceiling compression; the 55-85% calibration gate still holds).
 *  - Difficulty mix mirrors the effective July-2026 pooled tier mix.
 */

import type { ExperimentTask } from './experiment-types';

export const A07_TASK_INDICES: number[] = Array.from({ length: 40 }, (_, i) => 200 + i);

export const A07_TASKS: ExperimentTask[] = [
  {
    index: 200,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'business',
    prompt:
      'Uma cafeteria vende 480 xícaras por dia a R$ 7 cada. Ela aumenta o preço para R$ 8 e perde 10% dos clientes. Qual é a nova receita diária em reais? Razone passo a passo e termine com exatamente uma linha: `FINAL: <número>` (a receita em reais, apenas dígitos).',
    judgeRubric:
      'CHECKLIST: [1] Clientes retidos 480×0,9=432 [2] Receita 432×8=3456 [3] FINAL: 3456. Score = fraction met.',
    expectedDifficulty: 0.45,
    answerCheck: { kind: 'numeric_equals', expected: 3456 },
  },
  {
    index: 201,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'business',
    prompt:
      'Una fábrica produce componentes. Línea A: 30% de la producción, 1% defectuosos. Línea B: 50% de la producción, 2% defectuosos. Línea C: 20% de la producción, 4% defectuosos. Un componente elegido al azar resulta defectuoso. Usando el teorema de Bayes, ¿cuál es la probabilidad de que venga de la línea C? Responde como porcentaje redondeado a UN decimal. Muestra el cálculo y termina con exactamente una línea: `FINAL: <número>` (porcentaje, un decimal).',
    judgeRubric:
      'CHECKLIST: [1] Tasa de defectos total 0,30×0,01+0,50×0,02+0,20×0,04=0,021 [2] P(C|defecto)=0,008/0,021=0,38095 [3] =38,1% [4] FINAL: 38,1. Score = fraction met.',
    expectedDifficulty: 0.65,
    answerCheck: { kind: 'numeric_equals', expected: 38.1, tolerance: 0.1 },
  },
  {
    index: 202,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'Trois microservices chaînés A→B→C ont des taux de succès respectifs de 99,95%, 99,8% et 99,5%. Quel est le taux de succès global de bout en bout, en pourcentage arrondi à DEUX décimales ? Montrez la multiplication puis terminez par exactement une ligne : `FINAL: <nombre>` (pourcentage, deux décimales).',
    judgeRubric:
      'CHECKLIST: [1] 0,9995×0,998=0,997501 [2] ×0,995=0,9925134950 [3] =99,25% [4] FINAL: 99,25. Score = fraction met.',
    expectedDifficulty: 0.5,
    answerCheck: { kind: 'numeric_equals', expected: 99.25, tolerance: 0.02 },
  },
  {
    index: 203,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'A token-bucket rate limiter has a bucket capacity of 12 tokens and refills at a constant 3 tokens per second. A burst of traffic completely drains the bucket. How many seconds after the burst until the bucket is full again? End with exactly one line: `FINAL: <number>` (seconds, digits only).',
    judgeRubric:
      'CHECKLIST: [1] Deficit 12 tokens ÷ 3 tokens/s [2] = 4 s [3] FINAL: 4. Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'numeric_equals', expected: 4 },
  },
  {
    index: 204,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'business',
    prompt:
      'A company has fixed monthly costs of $4,500. Its product sells for $30 per unit with a variable cost of $12 per unit. How many whole units must it sell per month to exactly break even? End with exactly one line: `FINAL: <number>` (units, digits only).',
    judgeRubric:
      'CHECKLIST: [1] Contribution margin 30−12=18 [2] 4500/18=250 [3] FINAL: 250. Score = fraction met.',
    expectedDifficulty: 0.45,
    answerCheck: { kind: 'numeric_equals', expected: 250 },
  },
  {
    index: 205,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'reasoning',
    prompt:
      'A game flips a fair coin 3 times. Each HEADS pays $5 and each TAILS loses $2. What is the expected net result in dollars after the 3 flips? Give one decimal. End with exactly one line: `FINAL: <number>` (dollars, one decimal).',
    judgeRubric:
      'CHECKLIST: [1] Per-flip EV 0.5×5−0.5×2=1.5 [2] ×3 flips [3] = 4.5 [4] FINAL: 4.5. Score = fraction met.',
    expectedDifficulty: 0.5,
    answerCheck: { kind: 'numeric_equals', expected: 4.5, tolerance: 0.01 },
  },
  {
    index: 206,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'finance',
    prompt:
      'A portfolio is 40% in an asset yielding 6%, 35% yielding 8%, and 25% yielding 12%. What is the weighted average yield in percent? Give one decimal. End with exactly one line: `FINAL: <number>` (percent, one decimal).',
    judgeRubric:
      'CHECKLIST: [1] 0.4×6=2.4 [2] 0.35×8=2.8 [3] 0.25×12=3.0 [4] sum 8.2 [5] FINAL: 8.2. Score = fraction met.',
    expectedDifficulty: 0.3,
    answerCheck: { kind: 'numeric_equals', expected: 8.2, tolerance: 0.01 },
  },
  {
    index: 207,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'reasoning',
    prompt:
      'A team must form a committee of exactly 4 people from a group of 7 candidates. How many distinct committees are possible? End with exactly one line: `FINAL: <number>` (count, digits only).',
    judgeRubric:
      'CHECKLIST: [1] C(7,4) [2] = 35 [3] FINAL: 35. Score = fraction met.',
    expectedDifficulty: 0.55,
    answerCheck: { kind: 'numeric_equals', expected: 35 },
  },
  {
    index: 208,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'business',
    prompt:
      'O preço de um produto sobe 20% e, em seguida, cai 25% em relação ao novo valor. Qual é a variação percentual líquida em relação ao preço original? Responda com o sinal (negativo se diminuiu). Termine com exatamente uma linha: `FINAL: <número>` (variação percentual, com sinal).',
    judgeRubric:
      'CHECKLIST: [1] Fator 1,2×0,75=0,9 [2] Variação = −10% [3] FINAL: -10. Score = fraction met.',
    expectedDifficulty: 0.6,
    answerCheck: { kind: 'numeric_equals', expected: -10 },
  },
  {
    index: 209,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'reasoning',
    prompt:
      'A high-speed train covers 540 km in 3 hours and 45 minutes. What is its average speed in km/h? End with exactly one line: `FINAL: <number>` (km/h, digits only).',
    judgeRubric:
      'CHECKLIST: [1] 3h45 = 3.75 h [2] 540/3.75 [3] = 144 [4] FINAL: 144. Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'numeric_equals', expected: 144 },
  },
  {
    index: 210,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'finance',
    prompt:
      'You exchange $500 USD. USD→EUR rate is 0.92, then EUR→GBP rate is 0.86. How many GBP do you end up with? Give one decimal. End with exactly one line: `FINAL: <number>` (GBP, one decimal).',
    judgeRubric:
      'CHECKLIST: [1] 500×0.92=460 EUR [2] 460×0.86=395.6 [3] FINAL: 395.6. Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'numeric_equals', expected: 395.6, tolerance: 0.01 },
  },
  {
    index: 211,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'reasoning',
    prompt:
      'Qual é a área de um círculo de raio 7? Use π ≈ 3,14159 e responda com duas casas decimais. Termine com exatamente uma linha: `FINAL: <número>` (área, duas casas decimais).',
    judgeRubric:
      'CHECKLIST: [1] A = π×7² [2] = 153,938... [3] = 153,94 [4] FINAL: 153,94. Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'numeric_equals', expected: 153.94, tolerance: 0.05 },
  },
  {
    index: 212,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'A serial processing pipeline has three stages with latencies 120 ms, 80 ms and 45 ms, plus a fixed protocol overhead of 15 ms before and 15 ms after the pipeline. What is the total end-to-end latency in milliseconds? End with exactly one line: `FINAL: <number>` (ms, digits only).',
    judgeRubric:
      'CHECKLIST: [1] 120+80+45=245 [2] +2×15=30 [3] = 275 [4] FINAL: 275. Score = fraction met.',
    expectedDifficulty: 0.35,
    answerCheck: { kind: 'numeric_equals', expected: 275 },
  },
  {
    index: 213,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'business',
    prompt:
      'An item costs $250. A store applies a 30% discount, then an additional 20% off the already-discounted price. What is the final price in dollars? End with exactly one line: `FINAL: <number>` (dollars, digits only).',
    judgeRubric:
      'CHECKLIST: [1] 250×0.7=175 [2] 175×0.8=140 [3] FINAL: 140. Score = fraction met.',
    expectedDifficulty: 0.3,
    answerCheck: { kind: 'numeric_equals', expected: 140 },
  },
  {
    index: 214,
    taskType: 'reasoning',
    complexity: 'high',
    domain: 'tech',
    prompt:
      'Binary search on a sorted array of exactly 1,000,000 elements: what is the worst-case number of probe comparisons needed to either find the target or confirm it is absent? End with exactly one line: `FINAL: <number>` (count, digits only).',
    judgeRubric:
      'CHECKLIST: [1] ceil(log2(1,000,000)) [2] 2^19=524,288 < 10^6 ≤ 2^20=1,048,576 [3] = 20 [4] FINAL: 20. Score = fraction met.',
    expectedDifficulty: 0.75,
    answerCheck: { kind: 'numeric_equals', expected: 20 },
  },
  {
    index: 215,
    taskType: 'reasoning',
    complexity: 'high',
    domain: 'reasoning',
    prompt:
      'A diagnostic test has 99% sensitivity and 97% specificity. A disease has 0.5% prevalence. A random person from the population tests positive. What is the probability they actually have the disease? Give the answer as a percentage rounded to one decimal. End with exactly one line: `FINAL: <number>` (percentage, one decimal).',
    judgeRubric:
      'CHECKLIST: [1] P(+|D)=0.99, P(+|¬D)=0.03 [2] PPV=0.005×0.99/(0.005×0.99+0.995×0.03) [3] =0.00495/0.0348=0.14224 [4] = 14.2% [5] FINAL: 14.2. Score = fraction met.',
    expectedDifficulty: 0.8,
    answerCheck: { kind: 'numeric_equals', expected: 14.2, tolerance: 0.1 },
  },
  {
    index: 216,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'business',
    prompt:
      'Calculate a 15% tip on an $84 restaurant bill. Give the tip amount in dollars with one decimal. End with exactly one line: `FINAL: <number>` (dollars, one decimal).',
    judgeRubric: 'CHECKLIST: [1] 84×0.15 [2] = 12.6 [3] FINAL: 12.6. Score = fraction met.',
    expectedDifficulty: 0.15,
    answerCheck: { kind: 'numeric_equals', expected: 12.6, tolerance: 0.01 },
  },
  {
    index: 217,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'reasoning',
    prompt:
      'Qual é a média aritmética dos números 12, 18, 25, 31, 27, 19 e 22? Termine com exatamente uma linha: `FINAL: <número>` (apenas dígitos).',
    judgeRubric:
      'CHECKLIST: [1] Soma 154 [2] 154/7 [3] = 22 [4] FINAL: 22. Score = fraction met.',
    expectedDifficulty: 0.15,
    answerCheck: { kind: 'numeric_equals', expected: 22 },
  },
  {
    index: 218,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'reasoning',
    prompt:
      'How many minutes are there in 2.5 hours? End with exactly one line: `FINAL: <number>` (minutes, digits only).',
    judgeRubric: 'CHECKLIST: [1] 2.5×60 [2] = 150 [3] FINAL: 150. Score = fraction met.',
    expectedDifficulty: 0.1,
    answerCheck: { kind: 'numeric_equals', expected: 150 },
  },
  {
    index: 219,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'reasoning',
    prompt:
      '¿Cuánto es el 18% de 350? Termina con exactamente una línea: `FINAL: <número>` (solo dígitos).',
    judgeRubric: 'CHECKLIST: [1] 350×0,18 [2] = 63 [3] FINAL: 63. Score = fraction met.',
    expectedDifficulty: 0.1,
    answerCheck: { kind: 'numeric_equals', expected: 63 },
  },
  {
    index: 220,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'reasoning',
    prompt:
      'A recipe for 6 people uses 275 g of flour. How many grams for 12 people? End with exactly one line: `FINAL: <number>` (grams, digits only).',
    judgeRubric: 'CHECKLIST: [1] Double the recipe [2] 275×2=550 [3] FINAL: 550. Score = fraction met.',
    expectedDifficulty: 0.1,
    answerCheck: { kind: 'numeric_equals', expected: 550 },
  },
  {
    index: 221,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'reasoning',
    prompt:
      'Convert 68°F to Celsius. End with exactly one line: `FINAL: <number>` (°C, digits only).',
    judgeRubric:
      'CHECKLIST: [1] (68−32)×5/9 [2] = 36×5/9 [3] = 20 [4] FINAL: 20. Score = fraction met.',
    expectedDifficulty: 0.2,
    answerCheck: { kind: 'numeric_equals', expected: 20 },
  },
  {
    index: 222,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'finance',
    prompt:
      'Simple interest: $1,200 deposited at 4.5% per year for 3 years. What is the TOTAL interest earned in dollars? End with exactly one line: `FINAL: <number>` (dollars, digits only).',
    judgeRubric:
      'CHECKLIST: [1] 1200×0.045×3 [2] = 162 [3] FINAL: 162. Score = fraction met.',
    expectedDifficulty: 0.2,
    answerCheck: { kind: 'numeric_equals', expected: 162 },
  },
  {
    index: 223,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'tech',
    prompt:
      'Convert the hexadecimal number 0x3C to decimal. End with exactly one line: `FINAL: <number>` (decimal, digits only).',
    judgeRubric: 'CHECKLIST: [1] 3×16+12 [2] = 60 [3] FINAL: 60. Score = fraction met.',
    expectedDifficulty: 0.2,
    answerCheck: { kind: 'numeric_equals', expected: 60 },
  },
  {
    index: 224,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'geography',
    prompt:
      'What is the capital city of Canada? Answer with the city name only, then end with exactly one line: `FINAL: <city>`.',
    judgeRubric: 'CHECKLIST: [1] Ottawa [2] FINAL: Ottawa. Score = fraction met.',
    expectedDifficulty: 0.15,
    answerCheck: { kind: 'string_equals', expected: 'Ottawa' },
  },
  {
    index: 225,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'science',
    prompt:
      'What is the chemical symbol for the element potassium? Answer with the symbol only, then end with exactly one line: `FINAL: <symbol>`.',
    judgeRubric: 'CHECKLIST: [1] K [2] FINAL: K. Score = fraction met.',
    expectedDifficulty: 0.2,
    answerCheck: { kind: 'string_equals', expected: 'K' },
  },
  {
    index: 226,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'finance',
    prompt:
      'What is the ISO 4217 currency code for the Japanese yen? Answer with the code only, then end with exactly one line: `FINAL: <code>`.',
    judgeRubric: 'CHECKLIST: [1] JPY [2] FINAL: JPY. Score = fraction met.',
    expectedDifficulty: 0.2,
    answerCheck: { kind: 'string_equals', expected: 'JPY' },
  },
  {
    index: 227,
    taskType: 'knowledge',
    complexity: 'medium',
    domain: 'geography',
    prompt:
      'Counting all of its overseas territories, which country spans the most time zones in the world? Answer with the country name only, then end with exactly one line: `FINAL: <country>`.',
    judgeRubric:
      'CHECKLIST: [1] France (12-13 zones incl. territories) [2] FINAL: France. Score = fraction met.',
    expectedDifficulty: 0.55,
    answerCheck: { kind: 'string_equals', expected: 'France' },
  },
  {
    index: 228,
    taskType: 'knowledge',
    complexity: 'medium',
    domain: 'geography',
    prompt:
      '¿Cuál es el río más largo de Europa? Responde solo con el nombre y termina con exactamente una línea: `FINAL: <río>`.',
    judgeRubric: 'CHECKLIST: [1] El Volga [2] FINAL: Volga. Score = fraction met.',
    expectedDifficulty: 0.45,
    answerCheck: { kind: 'string_equals', expected: 'Volga' },
  },
  {
    index: 229,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'geography',
    prompt:
      'What is the capital city of South Korea? Answer with the city name only, then end with exactly one line: `FINAL: <city>`.',
    judgeRubric: 'CHECKLIST: [1] Seoul [2] FINAL: Seoul. Score = fraction met.',
    expectedDifficulty: 0.15,
    answerCheck: { kind: 'string_equals', expected: 'Seoul' },
  },
  {
    index: 230,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'science',
    prompt:
      'What is the chemical symbol for the element tungsten? Answer with the symbol only, then end with exactly one line: `FINAL: <symbol>`.',
    judgeRubric: 'CHECKLIST: [1] W [2] FINAL: W. Score = fraction met.',
    expectedDifficulty: 0.35,
    answerCheck: { kind: 'string_equals', expected: 'W' },
  },
  {
    index: 231,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'science',
    prompt:
      'What is the largest planet in the Solar System? Answer with the planet name only, then end with exactly one line: `FINAL: <planet>`.',
    judgeRubric: 'CHECKLIST: [1] Jupiter [2] FINAL: Jupiter. Score = fraction met.',
    expectedDifficulty: 0.05,
    answerCheck: { kind: 'string_equals', expected: 'Jupiter' },
  },
  {
    index: 232,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'What is the worst-case time complexity of binary search on a sorted array? Use big-O notation, then end with exactly one line: `FINAL: O(...)`.',
    judgeRubric: 'CHECKLIST: [1] Halves the range each step [2] O(log n) [3] FINAL: O(log n). Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'regex', pattern: 'O\\(\\s*log\\s*n\\s*\\)', flags: 'i' },
  },
  {
    index: 233,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'What is the average-case time complexity of merge sort? Use big-O notation, then end with exactly one line: `FINAL: O(...)`.',
    judgeRubric:
      'CHECKLIST: [1] log n levels × n work per level [2] O(n log n) [3] FINAL: O(n log n). Score = fraction met.',
    expectedDifficulty: 0.45,
    answerCheck: { kind: 'regex', pattern: 'O\\(\\s*n\\s*log\\s*n\\s*\\)', flags: 'i' },
  },
  {
    index: 234,
    taskType: 'reasoning',
    complexity: 'low',
    domain: 'tech',
    prompt:
      'What is the time complexity of accessing an element by index in a plain array? Use big-O notation, then end with exactly one line: `FINAL: O(...)`.',
    judgeRubric: 'CHECKLIST: [1] Direct address computation [2] O(1) [3] FINAL: O(1). Score = fraction met.',
    expectedDifficulty: 0.25,
    answerCheck: { kind: 'regex', pattern: 'O\\(\\s*1\\s*\\)', flags: 'i' },
  },
  {
    index: 235,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'What is the worst-case time complexity of bubble sort? Use big-O notation (write the exponent explicitly, e.g. n^2), then end with exactly one line: `FINAL: O(...)`.',
    judgeRubric:
      'CHECKLIST: [1] All pairs compared in worst case [2] quadratic [3] FINAL: O(n^2) (or O(n²)). Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: {
      kind: 'regex',
      pattern: 'O\\(\\s*n\\s*(?:\\^2|²|\\*\\*2)\\s*\\)',
      flags: 'i',
    },
  },
  {
    index: 236,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'You have only a pointer to the head node of a singly linked list with n nodes. What is the time complexity of accessing the LAST element? Use big-O notation, then end with exactly one line: `FINAL: O(...)`.',
    judgeRubric:
      'CHECKLIST: [1] Must traverse all n nodes [2] linear [3] FINAL: O(n). Score = fraction met.',
    expectedDifficulty: 0.5,
    answerCheck: { kind: 'regex', pattern: 'O\\(\\s*n\\s*\\)', flags: 'i' },
  },
  {
    index: 237,
    taskType: 'knowledge',
    complexity: 'low',
    domain: 'tech',
    prompt:
      "What is the HTTP status code for the joke status \"I'm a teapot\"? End with exactly one line: `FINAL: <number>` (digits only).",
    judgeRubric: 'CHECKLIST: [1] 418 [2] FINAL: 418. Score = fraction met.',
    expectedDifficulty: 0.3,
    answerCheck: { kind: 'numeric_equals', expected: 418 },
  },
  {
    index: 238,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'finance',
    prompt:
      'Um investimento de R$ 1.000 rende 10% ao ano, com juros compostos, por 3 anos completos. Qual é o montante final em reais? Termine com exatamente uma linha: `FINAL: <número>` (apenas dígitos).',
    judgeRubric:
      'CHECKLIST: [1] 1000×1,1³ [2] = 1000×1,331 [3] = 1331 [4] FINAL: 1331. Score = fraction met.',
    expectedDifficulty: 0.4,
    answerCheck: { kind: 'numeric_equals', expected: 1331 },
  },
  {
    index: 239,
    taskType: 'reasoning',
    complexity: 'medium',
    domain: 'tech',
    prompt:
      'An API serves 150 requests per minute. What is the average serving rate in requests per SECOND? Give one decimal. End with exactly one line: `FINAL: <number>` (req/s, one decimal).',
    judgeRubric: 'CHECKLIST: [1] 150/60 [2] = 2.5 [3] FINAL: 2.5. Score = fraction met.',
    expectedDifficulty: 0.25,
    answerCheck: { kind: 'numeric_equals', expected: 2.5, tolerance: 0.01 },
  },
];

/** Stratified 10-task calibration probe on the JULY spec tiers (outside
 * 200-239): 3 easy (116-125), 4 medium (126-135), 3 hard (146-155). Used by
 * the a07-calibration config to gate difficulty + provide the A/A anchor
 * against the July rates under the same checker semantics.
 *
 * Prereg Amendment #6 (2026-10-28): the original probe (117/120/123,
 * 127/130/133/135, 148/151/154) hit ceiling compression — A0 passed 10/10,
 * above the 85% gate ceiling. Re-picked toward the discriminative end of the
 * July frontier pool (blended expected A0 ~66%): medium 131/132/133/134
 * (63/47/50/21%), hard 146/150/152 (59/59/65%). See
 * reports/experiments/A07-PREREGISTRATION.md §12.
 *
 * Amendment #6 pre-registered fallback EXECUTED (2026-10-29): recalibration
 * run 76c9fcbf (A0 gpt-5.6-terra) completed 10/10 with avg_q 0.500, below
 * the 55% gate floor (anchors 1.0 = health OK; terra passed 131+133 of the
 * 7 discriminative tasks vs pool-expected ~52%). The fallback swapped 134
 * for 135; note the fallback was pre-registered for HIGH failure and was
 * extended to the LOW failure under owner GO — registered in Amendment #7.
 *
 * Prereg Amendment #7 (2026-10-30): the fallback set still misses the band
 * in BOTH directions depending on A0 — terra 0.500 (LOW, run 337e15fa) and
 * luna 0.900 (HIGH-side, run e4a80587, 9/10 perfect with only 152 = 0.0).
 * The July pool itself is descalibrated for current models. Re-picked for
 * BAND ROBUSTNESS: blended pool basis 58.5% lands in-band even if A0
 * regresses to pool level, and ~78% expected if A0 keeps its observed
 * ~+19 pp edge over pool (luna, probe e4a80587). July pool rates
 * recomputed from production 2026-10-30 (8-model frontier pool, frozen
 * phase): medium 134/133/131/132 = 13/42/48/48%, hard 146/152/150 =
 * 41/43/50%. Strata shape and tier windows preserved. Owner GO 2026-10-30.
 * See reports/experiments/A07-PREREGISTRATION.md §13.
 *
 * Prereg Amendment #8 (2026-10-31): the Amendment #7 probe (run 0206ec5d,
 * A0 gpt-5.6-terra) still missed the gate HIGH — avg_q 0.900, 2nd consecutive
 * band miss. Per-task A0 history across all four calibration runs proves
 * re-pick is EXHAUSTED: 134 (terra 0/3, pool 13%) and 152 (A0 1/4, pool 45%)
 * are the only consistent discriminants; the remaining picks (131/132/133/
 * 146/150) sit at A0 0.33-0.83 and every other index in the July windows is
 * pool-easier. It also proves single-rep measurement is the bottleneck:
 * terra's aggregate ANCHOR rate is 6/9 and 152 flips 0↔1 across identical
 * runs — binary n=1 probes cannot resolve a 30 pp band. Indices are
 * UNCHANGED; the gate moved to the discriminative core ×3 reps with an
 * anchor health check (§14). */
export const A07_CALIBRATION_TASK_INDICES: number[] = [
  117, 120, 123, // easy tier (A/A anchors — July frontier 100%)
  134, 133, 131, 132, // medium tier — hardest available (pool 13/42/48/48%)
  146, 152, 150, // hard tier — hardest available (pool 41/43/50%)
];
