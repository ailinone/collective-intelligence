// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Textual-support verifier for answers grounded on retrieved passages (R2-04).
 *
 * Zero-LLM and deterministic: it splits the answer into claims (sentences that
 * assert something) and checks each one against the passages the request was
 * given. A claim is UNSUPPORTED when any of these holds:
 *
 *  - too few of its content words appear in the passages (`minCoverage`);
 *  - a number, date or quantity it states is absent from the passage window
 *    that supports it best;
 *  - a proper name it states appears in no passage;
 *  - its polarity differs from that window (one negates, the other does not);
 *  - it introduces `maxNovelTokens` or more content words that no passage
 *    contains (a changed predicate or a fabricated detail).
 *
 * What it is NOT: an entailment model. It cannot see a paraphrase whose words
 * are all different, nor a contradiction phrased with the passage's own words
 * in another order. Its recall and false-positive rate are measured on a
 * versioned synthetic set (`__fixtures__/groundedness-synthetic-v1.json`); the
 * numbers are a property of that set, not of production traffic.
 *
 * The verdict is advisory evidence for learning and for the response; it never
 * blocks an answer.
 */

export const GROUNDEDNESS_METHOD = 'lexical-support-v1' as const;

export interface GroundednessThresholds {
  /** Fraction of a claim's content words that must appear in the passages. */
  minCoverage: number;
  /** A claim with this many content words absent from every passage is unsupported. */
  maxNovelTokens: number;
  /** Claims with fewer content words than this are not checked (greetings, fillers). */
  minClaimTokens: number;
}

export const DEFAULT_GROUNDEDNESS_THRESHOLDS: GroundednessThresholds = {
  minCoverage: 0.6,
  maxNovelTokens: 3,
  minClaimTokens: 3,
};

export type UnsupportedReason =
  | 'low_coverage'
  | 'number_mismatch'
  | 'entity_mismatch'
  | 'negation_mismatch'
  | 'antonym_mismatch'
  | 'novel_content';

export interface ClaimVerdict {
  claim: string;
  supported: boolean;
  coverage: number;
  reasons: UnsupportedReason[];
}

export interface GroundednessVerdict {
  kind: 'groundedness';
  method: typeof GROUNDEDNESS_METHOD;
  /** False when there were no passages or no checkable claim. */
  applicable: boolean;
  claims: number;
  supported: number;
  /** supported / claims; undefined when not applicable. */
  supportedFraction: number | undefined;
  unsupported: ClaimVerdict[];
}

/** Bounds keep a hostile answer or a huge context from costing CPU. */
const MAX_ANSWER_CHARS = 20_000;
const MAX_PASSAGE_CHARS = 200_000;
const MAX_CLAIMS = 60;

const STOPWORDS = new Set(
  (
    // English
    'a an the and or but if of to in on at by for with from as is are was were be been being ' +
    'it its this that these those there here which who whom whose what when where why how ' +
    'he she they them their his her we our you your i me my also than then so such can could ' +
    'would should will shall may might must do does did done has have had having into onto ' +
    'about over under between during per each any some other just very same both either up ' +
    'out off again further once now while until because through ' +
    // Portuguese
    'o os um uns uma umas e ou mas se de do da dos das em no na nos nas ao aos à às por pelo ' +
    'pela pelos pelas para com como que qual quais quem cujo é são foi foram ser sido estar está ' +
    'estão era eram tem têm ter há seu sua seus suas ele ela eles elas isso isto esse essa este ' +
    'esta também mais menos muito já até após entre sobre cada quando onde porque pois então ' +
    // Spanish
    'el la los las un una unos unas y o pero si del al en por para con como que cual quien es ' +
    'son fue fueron ser sido estar está están era eran tiene tienen hay su sus lo le les este ' +
    'esta esto ese esa también más menos muy ya hasta tras entre sobre cada cuando donde porque'
  ).split(/\s+/)
);

const NEGATIONS = new Set([
  'not', 'no', 'never', 'none', 'nor', 'without', 'cannot', 'nobody', 'nothing', "n't",
  'não', 'nunca', 'nem', 'sem', 'nenhum', 'nenhuma', 'jamais',
  'nunca', 'ningún', 'ninguna', 'ninguno', 'tampoco', 'sin',
]);

/** Answer sentences that report the absence of an answer, not a fact. */
const NON_ASSERTION_PATTERNS: readonly RegExp[] = [
  /\b(?:context|passages?|sources?|documents?)\b.{0,40}\b(?:does not|do not|doesn't|don't)\b.{0,20}\b(?:contain|mention|say|include|provide)/i,
  /\bI (?:do not|don't) (?:know|have)\b/i,
  /\b(?:contexto|fontes?|documentos?|trechos?)\b.{0,40}\bnão\b.{0,20}\b(?:contém|menciona|informa|traz|diz)/i,
  /\bnão (?:sei|tenho essa informação|há informação)\b/i,
  /\bno (?:sé|tengo|hay información)\b/i,
];

/**
 * Small general-purpose lexicon. Synonyms count as the same word when the
 * coverage is computed; a claim word whose antonym is in the supporting window
 * (and the word itself is not) is a contradiction. Kept short on purpose: it
 * fixes common verbs of change and polarity, not the vocabulary of any domain.
 */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['build', 'built', 'construct', 'constructed', 'construction', 'erected'],
  ['rise', 'rose', 'risen', 'raise', 'raised', 'grow', 'grew', 'grown', 'growth', 'increase', 'increased', 'climb', 'climbed'],
  ['fall', 'fell', 'fallen', 'decline', 'declined', 'drop', 'dropped', 'decrease', 'decreased'],
  ['drive', 'drove', 'driven'],
  ['begin', 'began', 'begun', 'start', 'started', 'commence', 'commenced', 'empezaron', 'comenzaron', 'comecaram', 'iniciaram'],
  ['cost', 'costs', 'custa', 'custam', 'sai', 'cuesta', 'cuestan'],
  ['store', 'stored', 'keep', 'kept', 'retain', 'retained', 'guardada', 'guardado', 'armazenada', 'armazenado'],
  ['monthly', 'month', 'mensal', 'mensais', 'mes'],
  ['nightly', 'night'],
  ['die', 'died', 'death', 'murio', 'muerte', 'morreu', 'morte'],
  ['versus', 'compared'],
  ['ahead', 'advance'],
  ['common', 'frequent'],
  ['need', 'needs', 'must', 'require', 'required'],
];

const ANTONYM_PAIRS: readonly (readonly [string, string])[] = [
  ['rise', 'fall'],
  ['rise', 'unchanged'],
  ['active', 'dormant'],
  ['include', 'exclude'],
  ['included', 'excluded'],
  ['major', 'minor'],
  ['central', 'minor'],
  ['higher', 'lower'],
  ['more', 'less'],
  ['minimum', 'maximum'],
  ['before', 'after'],
  ['first', 'last'],
  ['allowed', 'forbidden'],
  ['todos', 'apenas'],
  ['all', 'only'],
];

const CANONICAL = new Map<string, string>();
for (const group of SYNONYM_GROUPS) for (const word of group) CANONICAL.set(word, group[0]);
let antonyms: Map<string, Set<string>> | undefined;

/** Antonym pairs in the normalized form the tokenizer produces (built on first use). */
function antonymIndex(): Map<string, Set<string>> {
  if (antonyms) return antonyms;
  const index = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    if (!index.has(a)) index.set(a, new Set());
    index.get(a)?.add(b);
  };
  for (const [a, b] of ANTONYM_PAIRS) {
    const na = normalizeWord(a);
    const nb = normalizeWord(b);
    link(na, nb);
    link(nb, na);
  }
  antonyms = index;
  return index;
}

function foldAccents(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '');
}

/** Numbers normalized so `1,200`, `1.200` and `1200` compare equal. */
function normalizeNumber(token: string): string {
  const compact = token.replace(/[.,](?=\d{3}(?:\D|$))/g, '');
  return compact.replace(',', '.');
}

function stem(word: string): string {
  if (word.length <= 4) return word;
  for (const suffix of ['ations', 'ation', 'ings', 'ing', 'edly', 'ed', 'ies', 'es', 's']) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return suffix === 'ies' ? `${word.slice(0, -3)}y` : word.slice(0, -suffix.length);
    }
  }
  return word;
}

/** Portuguese and Spanish inflection: plural, gender and the -ais/-al plural. */
function stemRomance(word: string): string {
  if (word.length <= 5) return word;
  if (word.endsWith('ais')) return `${word.slice(0, -3)}al`;
  for (const suffix of ['mente', 'coes', 'cao', 'oes', 'ao', 'os', 'as', 'es', 'o', 'a', 'e']) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) return word.slice(0, -suffix.length);
  }
  return word;
}

function normalizeWord(lower: string): string {
  const folded = foldAccents(lower);
  const direct = CANONICAL.get(folded);
  if (direct) return direct;
  const stemmed = stemRomance(stem(folded));
  return CANONICAL.get(stemmed) ?? stemmed;
}

const TOKEN_RE = /\d+(?:[.,:]\d+)*|[\p{L}]+(?:'[\p{L}]+)?/gu;

interface Tokenized {
  /** Stemmed, accent-folded content words (no stopwords, no numbers). */
  content: string[];
  numbers: string[];
  negated: boolean;
  /** Proper names: capitalized words not at the start of the sentence. */
  entities: string[];
}

function tokenize(text: string): Tokenized {
  const content: string[] = [];
  const numbers: string[] = [];
  const entities: string[] = [];
  let negated = /n't\b/i.test(text);
  let index = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const raw = match[0];
    const lower = raw.toLowerCase();
    if (/^\d/.test(raw)) {
      numbers.push(normalizeNumber(raw));
    } else if (NEGATIONS.has(lower)) {
      negated = true;
    } else if (!STOPWORDS.has(lower) && lower.length > 1) {
      const word = normalizeWord(lower);
      content.push(word);
      if (index > 0 && /^\p{Lu}/u.test(raw)) entities.push(word);
    }
    index += 1;
  }
  return { content, numbers, negated, entities };
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\[(?:source|fonte|fuente)\s*\d+[^\]]*\]/gi, ' ')
    .split(/(?<=[.!?])\s+(?=[\p{Lu}\d"'(¿¡])|\n+/u)
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/\s+([.,;:!?])/g, '$1').replace(/\s{2,}/g, ' ').trim())
    .filter((s) => s.length > 0);
}

/** Sentences of the answer that assert something checkable. */
export function extractClaims(answer: string, minClaimTokens: number): string[] {
  return splitSentences(answer.slice(0, MAX_ANSWER_CHARS))
    .filter((s) => !s.endsWith('?'))
    .filter((s) => !NON_ASSERTION_PATTERNS.some((re) => re.test(s)))
    .filter((s) => tokenize(s).content.length + tokenize(s).numbers.length >= minClaimTokens)
    .slice(0, MAX_CLAIMS);
}

interface Window {
  tokens: Set<string>;
  numbers: Set<string>;
  negated: boolean;
}

interface PassageIndex {
  /** Sentences and adjacent sentence pairs: a claim may combine two sentences. */
  spans: Window[];
  sentences: Window[];
  /** Clauses (split at commas and coordinating conjunctions), for polarity. */
  clauses: Window[];
  all: Set<string>;
}

const CLAUSE_SPLIT = /[,;:]|\s(?:and|but|while|whereas|e|mas|porém|y|pero|aunque)\s/i;

function windowOf(parts: readonly Tokenized[]): Window {
  return {
    tokens: new Set(parts.flatMap((p) => p.content)),
    numbers: new Set(parts.flatMap((p) => p.numbers)),
    negated: parts.some((p) => p.negated),
  };
}

function buildIndex(passages: readonly string[]): PassageIndex {
  const index: PassageIndex = { spans: [], sentences: [], clauses: [], all: new Set() };
  let budget = MAX_PASSAGE_CHARS;
  for (const passage of passages) {
    const text = passage.slice(0, Math.max(0, budget));
    budget -= text.length;
    const raw = splitSentences(text);
    const sentences = raw.map(tokenize);
    for (const s of sentences) s.content.forEach((t) => index.all.add(t));
    for (let i = 0; i < sentences.length; i += 1) {
      const single = windowOf([sentences[i]]);
      index.sentences.push(single);
      index.spans.push(single);
      if (i + 1 < sentences.length) index.spans.push(windowOf([sentences[i], sentences[i + 1]]));
      for (const clause of raw[i].split(CLAUSE_SPLIT)) {
        if (clause.trim().length > 0) index.clauses.push(windowOf([tokenize(clause)]));
      }
    }
    if (budget <= 0) break;
  }
  return index;
}

function coverageOf(tokens: readonly string[], pool: Set<string>): number {
  if (tokens.length === 0) return 1;
  return tokens.filter((t) => pool.has(t)).length / tokens.length;
}

/** Coverage above which a polarity difference is read as a contradiction. */
const POLARITY_CHECK_MIN_COVERAGE = 0.6;
/** A claim counts as combining two sentences when the pair covers it this much better. */
const MERGE_MARGIN = 0.1;

function best(
  t: Tokenized,
  windows: readonly Window[],
  withNumbers: boolean
): { window?: Window; coverage: number } {
  let chosen: Window | undefined;
  let bestScore = -1;
  let bestCoverage = 0;
  for (const w of windows) {
    const coverage = coverageOf(t.content, w.tokens);
    const numbers = withNumbers && t.numbers.length > 0 ? coverageOf(t.numbers, w.numbers) : 0;
    const score = coverage + numbers * 0.5;
    if (score > bestScore) {
      bestScore = score;
      chosen = w;
      bestCoverage = coverage;
    }
  }
  return { window: chosen, coverage: bestCoverage };
}

function contradictsByAntonym(t: Tokenized, w: Window): boolean {
  return t.content.some((tok) => {
    const opposites = antonymIndex().get(tok);
    return !!opposites && !w.tokens.has(tok) && [...opposites].some((o) => w.tokens.has(o));
  });
}

function numbersMismatch(t: Tokenized, index: PassageIndex): boolean {
  if (t.numbers.length === 0) return false;
  const sentence = best(t, index.sentences, true);
  if (t.numbers.every((n) => sentence.window?.numbers.has(n))) return false;
  const span = best(t, index.spans, true);
  const merged = span.coverage > sentence.coverage + MERGE_MARGIN;
  return !(merged && t.numbers.every((n) => span.window?.numbers.has(n)));
}

function polarityReasons(t: Tokenized, index: PassageIndex): UnsupportedReason[] {
  const clause = best(t, index.clauses, false);
  const sentence = best(t, index.sentences, false);
  const reasons: UnsupportedReason[] = [];
  const target = clause.coverage >= POLARITY_CHECK_MIN_COVERAGE ? clause : sentence;
  if (target.window && target.coverage >= POLARITY_CHECK_MIN_COVERAGE) {
    if (target.window.negated !== t.negated) reasons.push('negation_mismatch');
    if (contradictsByAntonym(t, target.window)) reasons.push('antonym_mismatch');
  }
  return reasons;
}

function judgeClaim(
  claim: string,
  index: PassageIndex,
  thresholds: GroundednessThresholds
): ClaimVerdict {
  const t = tokenize(claim);
  const { coverage } = best(t, index.spans, false);
  const reasons: UnsupportedReason[] = [];
  if (coverage < thresholds.minCoverage) reasons.push('low_coverage');
  if (numbersMismatch(t, index)) reasons.push('number_mismatch');
  if (t.entities.some((e) => !index.all.has(e))) reasons.push('entity_mismatch');
  reasons.push(...polarityReasons(t, index));
  const novel = new Set(t.content.filter((tok) => !index.all.has(tok)));
  if (novel.size >= thresholds.maxNovelTokens) reasons.push('novel_content');
  return { claim, supported: reasons.length === 0, coverage, reasons };
}

/** Verify one answer against the passages it was grounded on. */
export function verifyGroundedness(
  answer: string,
  passages: readonly string[],
  thresholds: GroundednessThresholds = DEFAULT_GROUNDEDNESS_THRESHOLDS
): GroundednessVerdict {
  const usable = passages.filter((p) => typeof p === 'string' && p.trim().length > 0);
  const claims = usable.length > 0 ? extractClaims(answer, thresholds.minClaimTokens) : [];
  if (claims.length === 0) {
    return {
      kind: 'groundedness',
      method: GROUNDEDNESS_METHOD,
      applicable: false,
      claims: 0,
      supported: 0,
      supportedFraction: undefined,
      unsupported: [],
    };
  }
  const index = buildIndex(usable);
  const verdicts = claims.map((c) => judgeClaim(c, index, thresholds));
  const unsupported = verdicts.filter((v) => !v.supported);
  return {
    kind: 'groundedness',
    method: GROUNDEDNESS_METHOD,
    applicable: true,
    claims: verdicts.length,
    supported: verdicts.length - unsupported.length,
    supportedFraction: (verdicts.length - unsupported.length) / verdicts.length,
    unsupported,
  };
}
