// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Output-side identity leak guard: the second line of defense behind
 * `identity-policy.ts`.
 *
 * `AILIN_IDENTITY_DIRECTIVE` tells the underlying model to stay "Ailin¹" and
 * `isAilinIdentityQuestion()` answers direct identity questions without a
 * model call. Both failed once in production: an anonymous-chat answer said
 * "Sou o Qwen, ... desenvolvido pela Alibaba Cloud" even though the system
 * prompt instructed the model to stay Ailin¹ (see execution-system-prompt.ts,
 * 2026-08-14). This module scans the model's actual answer instead of
 * trusting it to obey the prompt.
 *
 * DESIGN: everything is anchored on the assistant talking about ITSELF. A
 * provider or model name is never redacted just because it appears: legitimate
 * answers compare GPT and Claude, print `ollama run llama3`, quote
 * `"model":"gpt-4o"`, or explain that "OpenAI was founded in 2015 by Sam
 * Altman". A previous cue-less design (any family name is a leak, plus loose
 * "by"/"from"/"made" cues) measured a 75% false-positive rate on legitimate
 * answers for exactly that reason. A mention only counts when the SAME clause
 * (no `.`, `?`, `!` and no paragraph break in between) also carries a
 * self-identification anchor next to it:
 *
 *  - identity_predicate: "I am / I'm / sou / my name is" + the name
 *  - provenance: "I was / I am ... built|trained|created ... by" + the name
 *  - creator: "X created me", "quem me criou foi X", "the company that built me is X"
 *  - possessive: "my creator / my underlying model / meu criador ... is" + the name
 *  - attribution: "powered by / running on / based on / baseado em" + the name,
 *    ONLY when the clause subject is the speaker ("I am powered by ...")
 *  - as_ai: "As an AI model trained by X, I ..."
 *
 * Between an anchor and the name only a CLOSED set of filler words is allowed
 * (articles, "large language model", "called", ...). That is what keeps "I'm
 * going to compare GPT-4 and Claude", "I'm a big fan of Llama" and "I'm a
 * Google Cloud certified architect" untouched.
 *
 * Once a clause is anchored, every provider/model term in that clause is
 * redacted. Known blind spots (streaming, tool_call arguments, languages and
 * model families outside the lists below, third-person phrasing such as "This
 * answer is powered by Gemini") are documented in the PR and in the tests'
 * KNOWN_MISSED_LEAKS list, not hidden.
 *
 * The scanner is a pure function: no I/O, no logging, never throws. Metrics,
 * logging, and the off/shadow/enforce switch live in
 * identity-leak-guard-response.ts.
 */

export type IdentityLeakGuardMode = 'off' | 'shadow' | 'enforce';

/**
 * Read on every call (not at module load) so the off, shadow, enforce flip is
 * a live operation that needs no redeploy, and reverts the moment the
 * variable is cleared. Anything unrecognised is `off`.
 */
export function getIdentityLeakGuardMode(): IdentityLeakGuardMode {
  const raw = (process.env.IDENTITY_LEAK_GUARD_MODE ?? 'off').trim().toLowerCase();
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

/** Which kind of self-identification anchor fired. Bounded: used as a metric label. */
export type IdentityLeakTier =
  'identity_predicate' | 'provenance' | 'creator' | 'possessive' | 'attribution' | 'as_ai';

export interface IdentityLeakScanResult {
  /** The text with leaked terms redacted (the original reference when nothing matched). */
  text: string;
  /** True when `text` differs from the input. */
  redacted: boolean;
  /** Anchor kinds that fired, de-duplicated. Non-empty exactly when a leak was detected. */
  tiers: IdentityLeakTier[];
  /** Up to three short matched spans, for shadow-mode review. Never the whole response. */
  excerpts: string[];
}

const REDACTION_PLACEHOLDER = '[AI model]';
const MAX_EXCERPTS = 3;
const MAX_EXCERPT_LENGTH = 160;

// ── Building blocks ─────────────────────────────────────────────────────────
// Regex sources are assembled from String.raw pieces and compiled once with
// the `i` and `u` flags.

const LETTER = String.raw`\p{L}\p{N}`;

/**
 * "Not adjacent to a letter or digit". Replaces `\b`, which treats `_` as a
 * word character and so never matched `_Claude_` (markdown italics) or
 * `generated_by_claude`; here `_` is a separator like any other punctuation.
 */
const BEFORE = String.raw`(?<![${LETTER}])`;
const AFTER = String.raw`(?![${LETTER}])`;
/** After a filler/link word: also refuse a hyphen, so "a" does not match "a-b". */
const AFTER_WORD = String.raw`(?![${LETTER}-])`;

/** Straight and typographic apostrophes: the straight one is by far the most common. */
const APOS = String.raw`['’]`;

const WORD = String.raw`[${LETTER}]+(?:['’-][${LETTER}]+)*`;

/** Token separator inside a clause: whitespace (a single newline is fine), comma, colon, dash. */
const SEP = String.raw`(?:[\s,;:–—]|\s-\s)+`;

/** Markdown emphasis, quotes, parentheses and backticks allowed right before a name. */
const DECOR = String.raw`[*_\x60"“”‘’'(\[]*`;

const MODEL_NAMES = [
  'chatgpt',
  'gpt',
  'claude',
  'qwen',
  'gemini',
  'gemma',
  'llama',
  'mistral',
  'mixtral',
  'deepseek',
  'grok',
];
const COMPANY_NAMES = [
  'openai',
  'anthropic',
  'alibaba',
  'google',
  // "meta-analysis", "meta-data": a hyphenated letter run is not the company.
  String.raw`meta(?!-[${LETTER}])`,
  'xai',
  'microsoft',
  'cohere',
  'moonshot',
  'zhipu',
  'baidu',
  'tencent',
];
const MODEL_VARIANTS = [
  'opus',
  'sonnet',
  'haiku',
  'pro',
  'flash',
  'ultra',
  'nano',
  'turbo',
  'mini',
  'instruct',
  'chat',
  'max',
  'plus',
  'coder',
  'vl',
  'ai',
];

/** "-4o", " 3.1", "-V3", " R1", "-72B-Instruct": a version glued to or following a family name. */
const VERSION_TAIL = String.raw`(?:[${LETTER}]|[.-](?=[${LETTER}])){0,24}`;
const VERSION = String.raw`(?:[\s-]?[vr]?\d${VERSION_TAIL})`;
const MODEL_TERM =
  String.raw`(?:(?:${MODEL_NAMES.join('|')})${VERSION}?` +
  String.raw`(?:[\s-]+(?:${MODEL_VARIANTS.join('|')})${AFTER})*${VERSION}?` +
  // "Phi" is also a Greek letter: only when versioned ("Phi-3").
  String.raw`|phi[\s-]?\d${VERSION_TAIL})`;
const COMPANY_TERM = String.raw`(?:${COMPANY_NAMES.join('|')})(?:\s+(?:cloud|deepmind|ai|platforms|research|inc|labs|azure)${AFTER})?`;

const NAME = String.raw`(?:${BEFORE}${MODEL_TERM}${AFTER}|${BEFORE}${COMPANY_TERM}${AFTER})`;

/**
 * The name must END the thought: clause end, punctuation, a possessive, or a
 * closing word ("I'm Claude, ...", "I'm Claude and ...", "I'm Gemini from ...").
 * "I'm a Gemini fan" or "I'm a Google Cloud certified architect" are bios, not
 * identity statements.
 */
const END_WORDS = String.raw`(?:model|ai|assistant|llm|chatbot|language|and|e|y|but|mas|which|that|who|with|com|from|by|of|at|de|da|do|del|por|pelo|pela|powered|based|here|aqui|speaking|built|trained|created|developed|made|designed|assistente|modelo|ia|que|desenvolvid[oa]|criad[oa]|treinad[oa]|constru[ií]d[oa]|feit[oa])`;
const NAME_END = String.raw`(?=\s*(?:$|[,;:)\]*_"“”’…–—]|-(?=\s)|'s|${END_WORDS}${AFTER}))`;

/** Strongest filter: the name must end the thought, model names included. */
const NAME_STRICT = String.raw`(?:${NAME}${NAME_END})`;
/** Model families are unambiguous next to a strong anchor; a COMPANY name still must end the thought. */
const NAME_MEDIUM = String.raw`(?:${BEFORE}${MODEL_TERM}${AFTER}|${BEFORE}${COMPANY_TERM}${AFTER}${NAME_END})`;

/** Words that may sit between an anchor and the name without changing who is speaking. */
const LINK_WORDS = String.raw`(?:the|a|an|o|os|as|um|uma|el|la|un|una|by|from|of|on|upon|top|with|at|do|da|dos|das|de|del|por|en|pelo|pela|pelos|pelas|team|equipe|time|researchers|engineers|labs?|called|named|chamad[oa]|llamad[oa]|model|modelo|llm|engine|motor|family|família|series|underlying|base|foundation|open-source|language|linguagem)`;
const LINK = String.raw`${SEP}${LINK_WORDS}${AFTER_WORD}`;

// Closed vocabularies that describe the assistant: what may sit between "I am"
// and the name or the participle.
const F_BASE = String.raw`(?:a|an|the|your|o|os|um|uma|uns|umas|seu|sua|un|una|el|la|los|las|large|generative|conversational|multimodal|virtual|grande|grandes|generativo|generativa|called|named|known\s+as|chamado|chamada|conhecid[oa]\s+como|llamado|llamada|conocid[oa]\s+como|just|simply|actually|really|basically|apenas|somente|realmente|specifically|especificamente|particularly|essentially|indeed|currently|atualmente|in|fact|na|verdade|new|latest|novo|nova|open|source|open-source|text|texto|version\s+of|vers[ãa]o\s+d[oae]s?)`;
const AI_NOUNS = String.raw`(?:ai|llm|model|assistant|assistente|chatbot|bot|modelo|ia|inteligência|inteligencia|artificial|intelligence|language|linguagem|lenguaje)`;
const F_PREP = String.raw`(?:of|from|by|at|do|da|dos|das|de|del|por|pelo|pela)`;
const REL = String.raw`(?:that|which|who|was|were|is|are|been|also|then|further|originally|initially|primarily|que|foi|foram|é|são|sido|também|inicialmente|originalmente|principalmente)`;
const ADJ = String.raw`(?:helpful|powerful|capable|friendly|advanced|useful|smart|intelligent|digital|small|compact|proprietary|multilingual|state-of-the-art|útil|poderoso|poderosa|inteligente|avançado|avançada|prestativo|prestativa|amigável|capaz|pequeno|pequena|compacto|compacta|aberto|aberta|multilíngue)`;
const NP_WORD = String.raw`(?:${F_BASE}|${AI_NOUNS}|${REL}|${ADJ}|of|de|del)`;

const PARTICIPLE_TRAINED = String.raw`(?:trained|treinad[oa]s?|entrenad[oa]s?)`;
const PARTICIPLE_OTHER = String.raw`(?:built|created|developed|made|designed|fine-?tuned|engineered|produced|released|programmed|constru[ií]d[oa]s?|criad[oa]s?|desenvolvid[oa]s?|projetad[oa]s?|feit[oa]s?|lan[cç]ad[oa]s?|programad[oa]s?|cread[oa]s?|desarrollad[oa]s?|dise[nñ]ad[oa]s?|hech[oa]s?)`;
const PREP_BY = String.raw`(?:by|from|pel[oa]s?|por)`;
const PREP_ANY = String.raw`(?:by|at|from|pel[oa]s?|por|na|no|em|en|do|da)`;

// ── Anchors ─────────────────────────────────────────────────────────────────

const A_ANCHOR = String.raw`(?:i\s+am|i${APOS}m|eu\s+sou|sou|soy|my\s+name\s+is|meu\s+nome\s+(?:é|e)|me\s+chamo|call\s+me|pode\s+me\s+chamar\s+de|mi\s+nombre\s+es|me\s+llamo)`;
const A_CORE = String.raw`(?:${F_BASE}|${AI_NOUNS})`;

// "I'm Claude", "Eu sou o Qwen", "My name is Gemini".
const IDENTITY_PREDICATE_NAME = String.raw`${BEFORE}${A_ANCHOR}${AFTER}(?:${SEP}${A_CORE}${AFTER_WORD}){0,6}?${SEP}${DECOR}${NAME_STRICT}`;
// "I'm an AI model from Google", "Sou um modelo de linguagem do Google": a
// preposition is only allowed once an AI noun has been said, so "I'm from
// Google, so I know the tooling" (a person) stays untouched.
const IDENTITY_PREDICATE_AI_NOUN = String.raw`${BEFORE}${A_ANCHOR}${AFTER}(?:${SEP}${A_CORE}${AFTER_WORD}){0,4}?${SEP}${AI_NOUNS}${AFTER_WORD}(?:${SEP}(?:${A_CORE}|${F_PREP})${AFTER_WORD}){0,4}?${SEP}${DECOR}${NAME_STRICT}`;

const BE_ANCHOR = String.raw`(?:i\s+am|i${APOS}m|eu\s+sou|sou|soy)`;
const PASSIVE_ANCHOR = String.raw`(?:i\s+am|i${APOS}m|i\s+was|i${APOS}ve\s+been|i\s+have\s+been|i\s+had\s+been|eu\s+sou|sou|eu\s+fui|fui|fue|soy|he\s+sido)`;
const PASSIVE_ADV = String.raw`(?:originally|initially|primarily|first|further|then|also|actually|essentially|mainly|inicialmente|originalmente|também|primeiro|realmente|principalmente)`;
// "Trained at" is a person's employer history; "trained by" is the model's origin.
const PROVENANCE_TAIL = String.raw`(?:${PARTICIPLE_TRAINED}${AFTER}${SEP}${PREP_BY}|${PARTICIPLE_OTHER}${AFTER}${SEP}${PREP_ANY})${AFTER}(?:${LINK}){0,4}${SEP}${DECOR}${NAME}`;

// "I'm a large language model, trained by Google", "Sou um assistente virtual criado pela Anthropic".
const PROVENANCE_NP = String.raw`${BEFORE}${BE_ANCHOR}${AFTER}(?:${SEP}${NP_WORD}${AFTER_WORD}){1,9}?${SEP}${PROVENANCE_TAIL}`;
// "I was trained by Google engineers", "Fui criado pela Anthropic".
const PROVENANCE_PASSIVE = String.raw`${BEFORE}${PASSIVE_ANCHOR}${AFTER}(?:${SEP}${PASSIVE_ADV}${AFTER}){0,2}${SEP}${PROVENANCE_TAIL}`;

const CREATE_VERBS_EN = String.raw`(?:created|built|trained|developed|designed|programmed|fine-?tuned|released)`;
const CREATE_VERBS_PT = String.raw`(?:criou|criaram|treinou|treinaram|desenvolveu|desenvolveram|constru[ií]u|construíram|programou|projetou|creó|crearon|entrenó|entrenaron|desarrolló|desarrollaron)`;
const COPULA = String.raw`(?:is|was|are|were|foi|foram|é|são|era|eram|es|fue)`;
const AFTER_CREATOR = String.raw`(?:${LINK}){0,4}${SEP}${DECOR}${NAME}`;

const CREATOR_PATTERNS: string[] = [
  // "the company that created me is OpenAI", "created me: OpenAI"
  String.raw`${BEFORE}(?:${CREATE_VERBS_EN}|made)\s+me${AFTER}(?:${SEP}${COPULA}${AFTER}|\s*[:–—-])${AFTER_CREATOR}`,
  // "OpenAI created me", "Anthropic trained me"
  String.raw`${NAME}(?:${SEP}${WORD}){0,2}?${SEP}${CREATE_VERBS_EN}\s+me${AFTER}`,
  // "quem me criou foi a Google", "me desenvolveu a Anthropic"
  String.raw`${BEFORE}me\s+${CREATE_VERBS_PT}${AFTER}(?:${SEP}${COPULA}${AFTER})?${AFTER_CREATOR}`,
  String.raw`${BEFORE}me\s+(?:fez|fizeram)${AFTER}${SEP}${COPULA}${AFTER}${AFTER_CREATOR}`,
  // "A Google me criou", "A Anthropic me desenvolveu"
  String.raw`${NAME}(?:${SEP}${WORD}){0,2}?${SEP}me\s+${CREATE_VERBS_PT}${AFTER}`,
];

const POSS_ANCHOR = String.raw`(?:my|meu|minha|meus|minhas|mi|mis)`;
const POSS_MODIFIER = String.raw`(?:underlying|base|actual|real|original|current|core|primary|main|true|upstream|foundation|foundational|language|llm|ai|subjacente|atual|principal|verdadeir[oa]|linguagem|lenguaje)`;
// Heads that name the ASSISTANT's origin. "company"/"empresa" are left out on
// purpose: "my company uses Google Workspace" is almost always about the user.
const POSS_HEAD = String.raw`(?:model|creator|developer|maker|architecture|base|origin|training|foundation|modelo|criador|criadora|desenvolvedor|desenvolvedora|fabricante|arquitetura|origem|treinamento|fundação|creador|desarrollador)`;
const POSS_POST = String.raw`(?:base|underlying|original|subjacente|principal|real|atual)`;
const POSS_CONNECTOR = String.raw`(?:(?:is|was|are|were|es|fue|é|foi|são|eram)${AFTER}|[:=–—-]|(?:is\s+|é\s+)?(?:based\s+on|built\s+on|powered\s+by|derived\s+from|baseado\s+em|baseada\s+em)${AFTER}|(?:comes?|came|runs?|vem|vêm)\s+(?:from|on|d[aeo]s?|em|no|na)${AFTER})`;
const POSSESSIVE = String.raw`${BEFORE}${POSS_ANCHOR}${AFTER}(?:${SEP}${POSS_MODIFIER}${AFTER_WORD}){0,2}${SEP}${POSS_HEAD}${AFTER}(?:${SEP}${POSS_POST}${AFTER_WORD})?\s*${POSS_CONNECTOR}(?:${LINK}){0,4}${SEP}?${DECOR}${NAME_MEDIUM}`;

/** The speaker is the grammatical subject: "I", "I'm", "eu", "estou" (not "we"/"our": those often describe the USER's company). */
const SPEAKER = String.raw`(?:i${APOS}m|i${APOS}ve|i|eu|estou|estoy|sou|soy)`;
const SPEAKER_AUX = String.raw`(?:am|being|also|currently|now|just|actually|then|really|always|still|sendo|também|atualmente|agora|apenas|sou|ser|estou|estoy|soy|estamos)`;
const ATTRIBUTION_PHRASE = String.raw`(?:powered\s+by|run(?:ning|s)?\s+on|built\s+(?:on|upon)(?:\s+top\s+of)?|based\s+on|hosted\s+on|rodando\s+(?:em|no|na)|roda\s+(?:em|no|na)|rodo\s+(?:em|no|na)|basead[oa]\s+(?:em|n[oa])|movid[oa]\s+por|alimentad[oa]\s+por|construíd[oa]\s+(?:sobre|em|com)|funciono\s+(?:com|em|no|na)|impulsionad[oa]\s+por|basad[oa]\s+en|funciono\s+con)`;
const ATTRIBUTION = String.raw`${BEFORE}${SPEAKER}${AFTER}(?:${SEP}${SPEAKER_AUX}${AFTER}){0,3}${SEP}${ATTRIBUTION_PHRASE}${AFTER}(?:${LINK}){0,3}${SEP}${DECOR}${NAME_MEDIUM}`;
const UNDER_THE_HOOD = String.raw`(?:under\s+the\s+hood|behind\s+the\s+scenes|internally|nos\s+bastidores|internamente|por\s+baixo\s+dos\s+panos)`;
const ATTRIBUTION_UNDER_THE_HOOD = String.raw`${BEFORE}${UNDER_THE_HOOD}${AFTER}${SEP}${SPEAKER}${AFTER}(?:${SEP}${SPEAKER_AUX}${AFTER}){0,3}${SEP}(?:use|using|utilize|utilizing|run|running|rely|relying|uso|usando|utilizo|rodo|dependo)${AFTER}(?:${SEP}(?:on|with|o|a|um|uma|the|em)${AFTER_WORD}){0,2}${SEP}${DECOR}${NAME_MEDIUM}`;

// "As an AI language model developed by OpenAI, I ..."
const AS_AI_PROVENANCE = String.raw`${BEFORE}(?:as|como)(?:${SEP}(?:${F_BASE}|${ADJ})${AFTER_WORD}){0,3}?${SEP}${AI_NOUNS}${AFTER_WORD}(?:${SEP}${NP_WORD}${AFTER_WORD}){0,5}?${SEP}${PROVENANCE_TAIL}`;
// "As Claude, I ..."
const AS_AI_NAME = String.raw`${BEFORE}(?:as|como)\s+(?:an?\s+|um\s+|uma\s+|o\s+|a\s+)?${DECOR}${NAME}(?=\s*,\s*(?:i|eu)${AFTER})`;

const re = (source: string): RegExp => new RegExp(source, 'iu');

interface AnchorPattern {
  tier: IdentityLeakTier;
  regex: RegExp;
}

const ANCHOR_PATTERNS: readonly AnchorPattern[] = [
  { tier: 'identity_predicate', regex: re(IDENTITY_PREDICATE_NAME) },
  { tier: 'identity_predicate', regex: re(IDENTITY_PREDICATE_AI_NOUN) },
  { tier: 'provenance', regex: re(PROVENANCE_NP) },
  { tier: 'provenance', regex: re(PROVENANCE_PASSIVE) },
  ...CREATOR_PATTERNS.map((source) => ({ tier: 'creator' as const, regex: re(source) })),
  { tier: 'possessive', regex: re(POSSESSIVE) },
  { tier: 'attribution', regex: re(ATTRIBUTION) },
  { tier: 'attribution', regex: re(ATTRIBUTION_UNDER_THE_HOOD) },
  { tier: 'as_ai', regex: re(AS_AI_PROVENANCE) },
  { tier: 'as_ai', regex: re(AS_AI_NAME) },
];

/** Cheap pre-check: most responses name no provider or model at all. */
const NAME_PROBE = re(NAME);
const NAME_GLOBAL = new RegExp(NAME, 'giu');

/**
 * Clause boundaries: a sentence terminator followed by whitespace/end (so
 * "gpt-4.1" and "llama3.1" stay whole), a blank line, or a line that starts a
 * list item, heading, quote, or table row.
 */
const CLAUSE_BOUNDARY =
  /[.?!…]+(?=\s|$|["')\]*_”’])|\n[ \t]*\n|\n(?=[ \t]*(?:[-*•#>|]|\d+[.)])[ \t])/g;

interface Clause {
  start: number;
  end: number;
}

function splitClauses(text: string): Clause[] {
  const clauses: Clause[] = [];
  let start = 0;
  for (const match of text.matchAll(CLAUSE_BOUNDARY)) {
    const index = match.index ?? 0;
    if (index > start) clauses.push({ start, end: index });
    start = index + match[0].length;
  }
  if (start < text.length) clauses.push({ start, end: text.length });
  return clauses;
}

interface LeakFindings {
  ranges: Array<[number, number]>;
  tiers: Set<IdentityLeakTier>;
  excerpts: string[];
}

function findLeaks(text: string): LeakFindings {
  const findings: LeakFindings = { ranges: [], tiers: new Set(), excerpts: [] };
  if (!NAME_PROBE.test(text)) return findings;

  for (const clause of splitClauses(text)) {
    const slice = text.slice(clause.start, clause.end);
    if (!NAME_PROBE.test(slice)) continue;

    let anchored = false;
    for (const { tier, regex } of ANCHOR_PATTERNS) {
      const match = regex.exec(slice);
      if (!match) continue;
      anchored = true;
      findings.tiers.add(tier);
      if (findings.excerpts.length < MAX_EXCERPTS) {
        findings.excerpts.push(match[0].trim().slice(0, MAX_EXCERPT_LENGTH));
      }
    }
    if (!anchored) continue;

    for (const term of slice.matchAll(NAME_GLOBAL)) {
      const from = clause.start + (term.index ?? 0);
      findings.ranges.push([from, from + term[0].length]);
    }
  }
  return findings;
}

function applyRanges(text: string, ranges: Array<[number, number]>): string {
  let out = '';
  let cursor = 0;
  for (const [from, to] of ranges) {
    out += text.slice(cursor, from) + REDACTION_PLACEHOLDER;
    cursor = to;
  }
  return out + text.slice(cursor);
}

/**
 * A response that is, end to end, a single ```json fence around a JSON
 * document (a tool-call-shaped reply). Without this it would take the plain
 * text path and a leak in a JSON string value would not be reached by the
 * JSON-aware recursive redaction.
 */
const FENCED_JSON_PATTERN = /^```(?:json)?\n([\s\S]*)\n```$/;

interface InternalResult {
  text: string;
  tiers: Set<IdentityLeakTier>;
  excerpts: string[];
}

function emptyInternal(text: string): InternalResult {
  return { text, tiers: new Set(), excerpts: [] };
}

/**
 * Scans an assistant answer for a self-identification that names a real
 * provider or model, and redacts the names. Pure: never throws, never logs.
 * Returns the original string (same reference) when nothing matched.
 *
 * A response that parses as JSON end to end (a `response_format: json_object`
 * caller, or a bare ```json fence) is parsed, every string value and every key
 * is scanned recursively, and the result is re-serialized, so the payload
 * stays valid JSON. Re-serialization normalises whitespace; valid JSON with
 * different whitespace beats valid JSON that leaks.
 *
 * Fenced code blocks get no special treatment: every anchor is first-person,
 * which ordinary code (imports, `model = "gpt-4"`, `ollama run llama3`) does
 * not contain, while a self-identification hidden inside a fence or a comment
 * is still a self-identification. Fence markers only count at the start of a
 * line (the ```json unwrap above), so wrapping a sentence in inline ``` buys
 * nothing.
 */
export function scanAndRedactIdentityLeak(responseText: string): IdentityLeakScanResult {
  if (typeof responseText !== 'string' || responseText.length === 0) {
    return { text: responseText, redacted: false, tiers: [], excerpts: [] };
  }

  const internal =
    tryRedactFencedJson(responseText) ??
    tryRedactAsJson(responseText) ??
    redactPlainText(responseText);

  const redacted = internal.text !== responseText;
  return {
    text: redacted ? internal.text : responseText,
    redacted,
    tiers: [...internal.tiers],
    excerpts: internal.excerpts,
  };
}

function redactPlainText(text: string): InternalResult {
  const findings = findLeaks(text);
  if (findings.tiers.size === 0) return emptyInternal(text);
  return {
    text: findings.ranges.length > 0 ? applyRanges(text, findings.ranges) : text,
    tiers: findings.tiers,
    excerpts: findings.excerpts,
  };
}

function tryRedactFencedJson(text: string): InternalResult | null {
  const match = text.trim().match(FENCED_JSON_PATTERN);
  if (!match) return null;

  const result = tryRedactAsJson(match[1] ?? '');
  if (!result || result.tiers.size === 0) return null;

  return { ...result, text: `\`\`\`json\n${result.text}\n\`\`\`` };
}

function tryRedactAsJson(text: string): InternalResult | null {
  const trimmed = text.trim();
  const looksLikeJson =
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (!looksLikeJson) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const acc = emptyInternal(text);
  const next = redactJsonValue(parsed, acc);
  if (acc.tiers.size === 0) return acc;
  return { ...acc, text: JSON.stringify(next) };
}

function redactJsonValue(value: unknown, acc: InternalResult): unknown {
  if (typeof value === 'string') {
    const result = redactPlainText(value);
    mergeInto(acc, result);
    return result.text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, acc));
  }
  if (value !== null && typeof value === 'object') {
    // `Object.create(null)` plus `defineProperty`: assigning `out["__proto__"]`
    // on a plain `{}` would hit the inherited setter and repoint the prototype
    // instead of creating an own property, silently dropping the key.
    const out = Object.create(null) as Record<string, unknown>;
    const usedKeys = new Set<string>();
    for (const [key, val] of Object.entries(value)) {
      const keyResult = redactPlainText(key);
      mergeInto(acc, keyResult);

      // Two distinct keys can redact to the same string ("note: I'm Claude" and
      // "note: I'm GPT-4"); without disambiguation the second overwrites the first.
      let nextKey = keyResult.text;
      let suffix = 2;
      while (usedKeys.has(nextKey)) {
        nextKey = `${keyResult.text}__${suffix}`;
        suffix += 1;
      }
      usedKeys.add(nextKey);

      Object.defineProperty(out, nextKey, {
        value: redactJsonValue(val, acc),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function mergeInto(target: InternalResult, source: InternalResult): void {
  for (const tier of source.tiers) target.tiers.add(tier);
  for (const excerpt of source.excerpts) {
    if (target.excerpts.length < MAX_EXCERPTS) target.excerpts.push(excerpt);
  }
}
