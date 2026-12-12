// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Semantic end of turn (R3-17): does the transcript read as a finished
 * utterance? Silence alone cuts people off mid-sentence ("I want to book a
 * flight to... "), and waiting long on every pause makes the assistant slow.
 * The transcript says which case it is.
 *
 *   incomplete  ends with a comma, a colon, a dash or an ellipsis, or its last
 *               word is a connective, an article, a preposition or a filler
 *               (English and Portuguese): the speaker is mid-thought;
 *   complete    ends with terminal punctuation (. ? !), or otherwise does not
 *               read as unfinished (speech-to-text without punctuation).
 *
 * Deterministic and cheap: it runs on every turn, inside the latency budget.
 */

type TurnCompleteness = 'complete' | 'incomplete';

const TRAILING_CONTINUATIONS = new Set([
  // English
  'and',
  'or',
  'but',
  'so',
  'because',
  'cause',
  'if',
  'when',
  'then',
  'that',
  'which',
  'who',
  'the',
  'a',
  'an',
  'to',
  'of',
  'with',
  'for',
  'in',
  'on',
  'at',
  'from',
  'by',
  'about',
  'into',
  'my',
  'your',
  'our',
  'their',
  'his',
  'her',
  'its',
  'is',
  'are',
  'was',
  'were',
  'be',
  'um',
  'uh',
  'erm',
  'hmm',
  'like',
  'also',
  'plus',
  'than',
  // Portuguese
  'e',
  'ou',
  'mas',
  'então',
  'entao',
  'porque',
  'pois',
  'que',
  'se',
  'quando',
  'como',
  'o',
  'os',
  'as',
  'um',
  'uma',
  'uns',
  'umas',
  'de',
  'do',
  'da',
  'dos',
  'das',
  'com',
  'para',
  'pra',
  'pro',
  'em',
  'no',
  'na',
  'nos',
  'nas',
  'por',
  'pelo',
  'pela',
  'ao',
  'à',
  'meu',
  'minha',
  'seu',
  'sua',
  'nosso',
  'nossa',
  'é',
  'tipo',
  'hum',
  'éh',
  'ahn',
  'além',
]);

export function assessTurnCompleteness(transcript: string): TurnCompleteness {
  const text = transcript.trim();
  if (text.length === 0) return 'incomplete';
  if (/(?:\.\.\.|…|[,;:\-–—])\s*$/.test(text)) return 'incomplete';
  if (/[.?!]["')\]]?\s*$/.test(text)) return 'complete';
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const last = words[words.length - 1] ?? '';
  return TRAILING_CONTINUATIONS.has(last) ? 'incomplete' : 'complete';
}
