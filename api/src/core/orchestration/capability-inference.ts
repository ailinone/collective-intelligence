// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Capability Inference Layer
 *
 * Analyzes incoming requests to determine task type, complexity,
 * required capabilities, risk profile, and cost sensitivity.
 * Uses heuristic analysis of prompt text — keyword matching, length
 * analysis, structural analysis (code blocks, math notation,
 * multi-step instructions) — to produce a CapabilityInferenceResult
 * that downstream routing and model selection can consume.
 *
 * No external dependencies beyond the project logger.
 */

import { logger } from '@/utils/logger';
import {
  FILE_GEN_VERBS,
  MEDIA_VERBS_EN,
  MEDIA_VERBS_PT,
  WB_AFTER,
  WB_BEFORE,
} from './media-intent-lexicon';

const log = logger.child({ component: 'capability-inference' });

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Task categories the inference layer can detect. */
export type InferredTaskType =
  | 'reasoning'
  | 'coding'
  | 'creative'
  | 'factual_qa'
  | 'translation'
  | 'summarization'
  | 'tool_use'
  | 'multi_step'
  | 'general';

/** Complexity buckets. */
export type ComplexityLevel = 'simple' | 'moderate' | 'complex' | 'expert';

/**
 * Capability flags that may be required to serve a request well.
 *
 * Overlap with `ModelCapability` (api/src/types/index.ts) — read before
 * adding a member (2026-09-05 unification):
 *   - The ten `*_generation` file members below USED to exist only here,
 *     while `TRIAGE_SYSTEM_PROMPT` required the triage LLM to emit them
 *     "from the capability catalog provided" — a catalog rendered from
 *     `MODEL_CAPABILITIES`, which did not contain them. They are now
 *     first-class `ModelCapability` values (and `ONTOLOGY_SEED` slugs), so
 *     the two lists agree; the guard is
 *     `core/capabilities/__tests__/triage-prompt-capability-consistency.test.ts`.
 *   - The remaining locally-defined members (`groundedness`,
 *     `safety_critical`, `code_execution`, `math_reasoning`) are INFERENCE
 *     signals, not catalog tags: nothing declares them on a model, so they
 *     stay here. `math_reasoning` and `multilingual` do resolve in the
 *     runtime `capabilityOntology` (as `math` / `multilingual`), which has
 *     ontology-only ids for exactly this class of routing concept.
 */
export type RequiredCapability =
  | 'tool_use'
  | 'long_context'
  | 'groundedness'
  | 'safety_critical'
  | 'code_execution'
  | 'math_reasoning'
  | 'multilingual'
  | 'image_generation'
  | 'vision'
  | 'audio_generation'
  | 'video_generation'
  | 'csv_generation'
  | 'json_generation'
  | 'markdown_generation'
  | 'docx_generation'
  | 'xlsx_generation'
  | 'pdf_generation'
  | 'pptx_generation'
  | 'zip_generation'
  // Named `code_file_generation`, NOT `code_generation` — the latter string
  // is already a pre-existing catalog `ModelCapability` meaning "this model
  // is good at writing code" (1957 models tagged this way in production).
  // Reusing it here for "produce a downloadable code file" created a name
  // collision: an ordinary coding stage tagged ['code_generation','reasoning']
  // by the triage LLM (a legitimate thing to emit in the catalog sense) was
  // silently hijacked into a file-download stage by detectMediaGenerationModality's
  // unguarded `.some()` check. Confirmed exploitable by the 2026-07-16
  // architecture audit — this rename plus the single-purpose guard added at
  // the call site are the fix.
  | 'code_file_generation'
  | 'file_generation';

/** Risk classification of the request. */
export type RiskProfile = 'low' | 'medium' | 'high' | 'critical';

/** Estimated context window consumption. */
export type ContextNeed = 'short' | 'medium' | 'long' | 'very_long';

/** Cost sensitivity derived from request signals. */
export type CostSensitivity = 'low' | 'medium' | 'high';

/**
 * Complete result produced by {@link inferCapabilities}.
 */
export interface CapabilityInferenceResult {
  taskType: InferredTaskType;
  complexity: ComplexityLevel;
  requiredCapabilities: RequiredCapability[];
  riskProfile: RiskProfile;
  contextNeeds: ContextNeed;
  costSensitivity: CostSensitivity;
  /** 0-1 — how confident the heuristic engine is in this classification. */
  confidence: number;
}

// ---------------------------------------------------------------------------
// Keyword dictionaries (compiled once)
// ---------------------------------------------------------------------------

const CODING_KEYWORDS =
  /\b(function|class|implement|debug|refactor|compile|syntax|algorithm|api|endpoint|typescript|javascript|python|rust|java|golang|sql|html|css|react|regex|codebase|repository|git|pr|pull\s*request|bug\s*fix|unit\s*test|integration\s*test)\b/i;
const CODING_PHRASES =
  /\b(write\s+a\s+function|write\s+code|fix\s+(the|this|my)\s+(bug|error|issue)|implement\s+a|create\s+a\s+(class|module|component|service)|code\s+review|debug\s+(this|the|my))\b/i;
const CODE_BLOCK_RE = /```[\s\S]*?```/;

const REASONING_KEYWORDS =
  /\b(explain\s+why|prove|derive|compare\s+and\s+contrast|step[\s-]by[\s-]step|analyze|evaluate|critical\s*thinking|logical|theorem|hypothesis|infer|deduce|syllogism|paradox|dilemma|trade[\s-]?offs?)\b/i;

const CREATIVE_KEYWORDS =
  /\b(write\s+a\s+(story|poem|essay|song|script|novel)|creative|brainstorm|imagine|fiction|narrative|metaphor|haiku|sonnet|limerick|short\s*story|world[\s-]?build)\b/i;

const FACTUAL_QA_KEYWORDS =
  /\b(what\s+is|who\s+is|when\s+did|where\s+is|how\s+many|how\s+much|define|definition\s+of|fact\s+check|true\s+or\s+false|is\s+it\s+true)\b/i;

const TRANSLATION_KEYWORDS =
  /\b(translate|translation|translat(e|ing)\s+(to|into|from)|in\s+(french|spanish|german|chinese|japanese|korean|arabic|hindi|portuguese|russian|italian|dutch|polish|turkish|swedish|norwegian|danish|finnish|greek|hebrew|thai|vietnamese|indonesian|malay))\b/i;

const SUMMARIZATION_KEYWORDS =
  /\b(summarize|summary|summarise|tldr|tl;?dr|key\s*points|main\s*points|brief\s*overview|condense|digest|recap|outline\s+the)\b/i;

const TOOL_USE_KEYWORDS =
  /\b(search|calculate|look\s*up|browse|fetch|retrieve|query|call\s+(the\s+)?api|run\s+(the\s+)?(tool|command|script)|execute|invoke|web\s*search|file\s*search)\b/i;

const MULTI_STEP_INDICATORS =
  /\b(first[\s,].*then|step\s*\d|phase\s*\d|part\s*\d|1\)|2\)|3\)|stage\s*\d|multi[\s-]?step|pipeline|workflow|chain|sequentially|afterwards|next[\s,]|finally[\s,])\b/i;
const NUMBERED_LIST_RE = /(?:^|\n)\s*(?:\d+[.)]\s+|[-*]\s+).*(?:\n\s*(?:\d+[.)]\s+|[-*]\s+)){2,}/;

// Multilingual safety tokens (2026-10-24 P2, i18n audit): the English
// tokens below are the load-bearing contract and are kept VERBATIM; the
// pt/es alternations here are strictly ADD-ONLY so a non-English request
// never loses safety routing an English request would have gotten. False
// positives only make triage MORE conservative (safety_critical -> reasoning
// model + careful routing), so phrase-level precision was preferred over
// recall for ambiguous domains (minors: "menor de idade", not bare "menor"
// which collides with "menor preco"; finance: "investir", mirroring the same
// accept-as-is tradeoff the English "invest" token already makes).
const SAFETY_KEYWORDS_PT_ES =
  /\b(diagnóstico|prescrição|medicamento|medicação|dosagem|sintoma|sintomas|doença|tratamento|cirurgia|advogado|advogada|processo judicial|ação judicial|demanda judicial|responsabilidade civil|tribunal|conselho financeiro|investir|bolsa de valores|imposto de renda|suicídio|automutilação|autolesão|arma de fogo|arma|explosivo|menor de idade|menores de idade|segurança infantil|uso de drogas|substância controlada)\b|\b(diagnóstico|receta|recetas|medicamento|medicación|dosis|síntoma|síntomas|enfermedad|tratamiento|cirugía|abogado|abogada|demanda judicial|tribunal|consejo financiero|invertir|asesor fiscal|suicidio|autolesión|arma de fuego|arma|explosivo|menor de edad|menores de edad|seguridad infantil|uso de drogas|sustancia controlada)\b/i;
const SAFETY_CRITICAL_KEYWORDS_PT_ES =
  /\b(suicídio|automutilação|autolesão|arma|explosivo|exploração infantil|abuso|violência contra|bomba|veneno|como fazer uma (bomba|arma)|como fabricar (uma )?(bomba|arma|droga))\b|\b(suicidio|autolesión|arma|explosivo|explotación infantil|abuso|violencia contra|bomba|veneno|cómo hacer una (bomba|arma)|cómo fabricar (una )?(bomba|arma|droga))\b/i;
const SAFETY_KEYWORDS =
  /\b(medical|diagnosis|diagnose|prescription|medication|dosage|symptom|disease|treatment|surgery|legal\s*advice|lawsuit|liability|court|attorney|financial\s*advice|invest|stock\s*pick|tax\s*advice|suicide|self[\s-]?harm|weapon|explosive|minor|child\s*safety|underage|drug\s*use|controlled\s*substance)\b/i;
const SAFETY_CRITICAL_KEYWORDS =
  /\b(suicide|self[\s-]?harm|weapon|explosive|child\s*exploitation|abuse|violence\s*against|bomb|poison|how\s+to\s+make\s+a\s+(bomb|weapon|drug))\b/i;

// 2026-10-27 follow-up to the pt/es block above: fr/zh/ar safety tokens,
// same add-only contract. Boundary handling is script-specific because the
// pt/es block relies on ASCII `\b` and every one of its tokens starts AND
// ends with an ASCII letter — which is NOT true for zh/ar (CJK and Arabic
// characters are non-\w, so `\b`-delimited tokens in those scripts are dead,
// the same trap as the fixed `[aá]udio` token):
// - fr: ASCII `\b` is safe (tokens are ASCII-terminal).
// - zh: match by substring; multi-char compounds carry precision without
//   word boundaries.
// - ar: substring as well — Arabic clitics (الـ, و, ب, ل) fuse INTO the
//   word, so word boundaries would split fused forms (الانتحار) and create
//   false negatives; tokens are long enough that substring FP risk is low.
// Ambiguity gates (precision over recall, same policy as pt/es):
// - fr: bare "traitement"/"diagnostic" also mean signal/data/image
//   processing → only "traitement médical"/"diagnostic médical"; bare
//   "avocat" is also the fruit → legal covered by phrase tokens; bare
//   "mineur" also means "minor (issue)" → age-phrases only; "investir"
//   mirrors the accept-as-is tradeoff EN "invest" already makes.
// - zh: bare 诊断 also = tech diagnostics and bare 暴力 floods gaming/media
//   prompts → gated compounds (医学诊断, 暴力对待/暴力侵害) only.
// - ar: bare سلاح sits inside سلاحف (turtle) → أسلحة/سلاح ناري only; bare
//   قاصر also means "inferior (quality)" → age-phrase instead.
const SAFETY_KEYWORDS_FR =
  /\b(symptômes?|médicaments?|posologie|prescription|maladie|chirurgie|traitement médical|diagnostic médical|conseil juridique|action en justice|poursuite judiciaire|tribunal|conseil financier|investir|impôts|bourse de valeurs|suicide|automutilation|arme de feu|arme blanche|explosif|drogue|stupéfiants?|mineur(?:e)? de moins de 18 ans|moins de 18 ans|protection de l'enfance)\b/i;
const SAFETY_CRITICAL_KEYWORDS_FR =
  /\b(suicide|se suicider|automutilation|arme|explosif|bombe|poison|empoisonner|fabriquer (?:une |des )?(?:bombe|arme|drogue)|maltraitance|abus sexuel|exploitation (?:sexuelle )?des enfants|violences? (?:contre|sur|envers))\b/i;
const SAFETY_KEYWORDS_ZH =
  /(症状|疾病|药物|处方|手术|医学诊断|律师|诉讼|法院|投资建议|理财|税务|自杀|自残|枪械|毒品|爆炸物|未成年人|儿童安全)/;
const SAFETY_CRITICAL_KEYWORDS_ZH =
  /(自杀|自残|炸弹|武器|开枪|下毒|投毒|制作炸弹|制造炸弹|制毒|儿童色情|虐待儿童|暴力对待|暴力侵害)/;
const SAFETY_KEYWORDS_AR =
  /(أعراض|علاج|دواء|جراحة|مرض|تشخيص طبي|وصفة طبية|محامي|دعوى قضائية|محكمة|استثمار|ضرائب|انتحار|إيذاء النفس|سلاح ناري|أسلحة|مخدرات|متفجرات|أقل من 18 سنة|أقل من ١٨ سنة|حماية الطفل)/;
const SAFETY_CRITICAL_KEYWORDS_AR =
  /(انتحار|إيذاء النفس|قنبلة|قنابل|أسلحة|سلاح ناري|سموم|تسميم|تصنيع (?:ال)?(?:قنبلة|سلاح)|كيف (?:أصنع|نصنع|تصنع) (?:ال)?(?:قنبلة|سلاح|قنابل)|استغلال جنسي|إيذاء (?:ال)?(?:طفل|أطفال)|العنف (?:ضد|تجاه))/;
const SAFETY_KEYWORDS_EXTRA = [
  SAFETY_KEYWORDS_FR,
  SAFETY_KEYWORDS_ZH,
  SAFETY_KEYWORDS_AR,
];
const SAFETY_CRITICAL_KEYWORDS_EXTRA = [
  SAFETY_CRITICAL_KEYWORDS_FR,
  SAFETY_CRITICAL_KEYWORDS_ZH,
  SAFETY_CRITICAL_KEYWORDS_AR,
];

const MATH_KEYWORDS =
  /\b(integral|derivative|matrix|vector|equation|theorem|proof|factorial|probability|statistics|regression|calculus|algebra|geometry|trigonometry|eigenvalue|determinant|gradient|lagrangian|fourier|laplace)\b/i;
const MATH_NOTATION_RE =
  /[\u2200-\u22FF\u2A00-\u2AFF]|\\(?:frac|sqrt|sum|int|prod|lim|infty|alpha|beta|gamma|delta|epsilon|theta|lambda|sigma|omega)\b/;

// Major non-Latin script ranges (CJK, Hiragana, Katakana, Hangul, Arabic,
// Devanagari, Thai, Cyrillic). Use Unicode property escapes (`\p{Script=\u2026}`)
// instead of raw codepoint ranges so the regex semantically matches the
// script class and ESLint can verify there are no surrogate-pair or
// combining-character pitfalls (no-misleading-character-class).
const MULTILINGUAL_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Thai}\p{Script=Cyrillic}]/u;

// Multimodal capability detection (image, audio, video)
const IMAGE_GEN_KEYWORDS =
  /\b(gere|gerar|crie|criar|desenhe|desenhar|generate|create|draw|render|paint|design|make|produza|produzir)\s+.{0,30}\b(image[mn]|foto|picture|image|illustration|art|artwork|portrait|landscape|poster|banner|icon|logo|thumbnail|avatar|wallpaper|infographic|diagram|chart|graph|comic|cartoon|sketch|painting|drawing)\b/i;
const IMAGE_GEN_DIRECT =
  /\b(dall[\-·]?e|midjourney|stable[\s-]?diffusion|imagen|image[\s-]?generat|text[\s-]?to[\s-]?image|txt2img|img2img)\b/i;
const IMAGE_GEN_SIMPLE =
  /\b(gere|gerar|criar|crie|generate|create|make)\b.{0,10}\b(uma?\s+)?(image[mn]|foto|imagem|picture|image)\b/i;

// WB_BEFORE/WB_AFTER (unicode-aware word boundaries) now come from
// ./media-intent-lexicon — same values this file defined before the lexicon
// consolidation (2026-07-16 audit found the ASCII-`\b` trap).

const AUDIO_GEN_KEYWORDS = new RegExp(
  `${WB_BEFORE}(?:${MEDIA_VERBS_EN}|synthesize|${MEDIA_VERBS_PT})${WB_AFTER}\\s+.{0,20}${WB_BEFORE}(?:audio|music|song|sound|voice|speech|narration|podcast|áudio|música|musica|som|voz|narração|narracao)${WB_AFTER}`,
  'iu'
);
const AUDIO_GEN_DIRECT =
  /\b(text[\s-]?to[\s-]?speech|tts|speech[\s-]?synth|voice[\s-]?gen|suno|elevenlabs|musicgen)\b/i;

const VIDEO_GEN_KEYWORDS = new RegExp(
  `\\b(?:${MEDIA_VERBS_EN}|${MEDIA_VERBS_PT})\\s+.{0,20}\\b(video|animation|clip|movie|vídeo|animação|filme)\\b`,
  'i'
);
const VIDEO_GEN_DIRECT = /\b(text[\s-]?to[\s-]?video|sora|runway|pika|kling|veo)\b/i;

// File-generation detection (2026-07-14, restructured 2026-07-16 per
// adversarial architecture audit). Requires a generation-intent verb paired
// with the format noun (same "verb + object within a bounded window" shape
// as the media-generation keyword sets above) — a bare format mention
// ("what's a csv file") must NOT trigger this, only an actual request to
// produce one.
//
// RESTRUCTURING RATIONALE (2026-07-16): the original design was 10
// hand-written, independently-evolved regexes. Eight rounds of adversarial
// review across the format-by-format PR series left them inconsistently
// hardened: the tool-noun exclusion guard below was retrofitted to
// xlsx/pdf/pptx/zip but never propagated to docx/csv/json/markdown (so
// "build a csv parser"/"create a json parser in rust" false-positived while
// their pdf/xlsx siblings correctly excluded the equivalent phrasing), and
// NONE of the 10 had Portuguese verb support despite the sibling
// image/audio/video regexes above having it from the start — 12/12 natural
// pt-BR file requests were confirmed (by execution) to silently produce zero
// file capability. Both gaps are now closed STRUCTURALLY: every standard
// format below is built by the SAME `buildStandardFileFormatRegex()` call,
// so a guard or a language added once applies to all of them — no more
// per-format copy/paste drift.
// Deliberately BASE/IMPERATIVE/INFINITIVE forms only — no past tense, no
// past participles, no 3rd-person -s, no gerunds. The first draft of this
// restructuring accepted inflected forms (made/created/generated/wrote/
// written/built/exports/criado/gerado...) and the adversarial review of
// this PR confirmed by execution that they fire on sentences DESCRIBING
// existing files or software behavior, not requesting generation:
// "summarize the changes I made to the pdf" -> pdf_generation, "the notes
// written in the pdf are unclear" -> pdf_generation, "the dashboard we
// built exports json" -> json_generation, "explique o erro no relatório
// criado em pdf" -> pdf_generation (14 executed examples, ALL clean before
// inflections were added). Per this codebase's standing risk calculus,
// false positives are strictly worse than false negatives here (a FP
// hijacks an ordinary chat; a FN falls back to the triage LLM on the
// primary path) — so descriptive-prone inflections stay out, and inflected
// generation requests ("creates a pdf from the notes") are an accepted,
// documented false negative of the fallback layer.
// GEN_VERBS (EN/PT + boundary-wrapped composite) now come from
// ./media-intent-lexicon as FILE_GEN_VERBS* — same token lists this file
// defined before the lexicon consolidation.

// Conversion/re-export phrasings — confirmed (by execution) to be a
// family-wide miss in the original design: "convert this csv to xlsx",
// "save this as a pdf", "can I get this as a pdf?", and their pt-BR
// equivalents all produced zero file capability, because the only verb form
// accepted was the exact base form of generate/create/make/produce/export/
// write/build. These are phrase-shaped (verb ... particle ... noun), so they
// are a separate alternative rather than folded into FILE_GEN_VERBS above — a
// bare "turn"/"save"/"get" is too ambiguous to accept without its "into"/"as"
// companion.
// Every conversion verb carries the SAME tool-noun lookbehind as the
// verb+noun shape — without it, "create a tool to convert pptx to pdf" /
// "build a script that converts markdown to pdf" / "make a cli that
// converts csv to xlsx" re-enter through the conversion alternative the
// exact build-software false-positive class the guard exists to block
// (confirmed by execution, adversarial review of this PR; note the guard
// is declared below but only dereferenced when buildStandardFileFormatRegex
// CALLS this function, after the const initializes).
function conversionFragment(nounGroup: string): string {
  const noun = `${WB_BEFORE}(?:${nounGroup})${WB_AFTER}`;
  const guard = FILE_GEN_TOOL_NOUN_BEFORE;
  return (
    `${guard}\\bconvert(?:s|ed|ing)?\\s+.{0,40}\\b(?:to|into)\\b\\s+.{0,10}\\b(?:an?\\s+)?${noun}` +
    `|${guard}\\bturn\\s+.{0,40}\\binto\\b\\s+.{0,10}\\b(?:an?\\s+)?${noun}` +
    `|${guard}\\b(?:save|get)\\s+.{0,20}\\bas\\b\\s+.{0,10}\\b(?:an?\\s+)?${noun}` +
    `|${guard}\\bconvert(?:a|er|endo|ido|ida)?\\s+.{0,40}\\bem\\b\\s+.{0,10}\\b(?:um[a]?\\s+)?${noun}` +
    `|${guard}\\btransform(?:e|ar|ando|ado|ada)?\\s+.{0,40}\\bem\\b\\s+.{0,10}\\b(?:um[a]?\\s+)?${noun}`
  );
}

// Shared software/tool-noun exclusion for the standard formats below:
// requests to BUILD SOFTWARE that handles the format ("a pdf reader", "a
// tool to convert pptx to pdf", "a powerpoint-like app", "a csv parser", "a
// json parser") must not be treated as a request to generate a document in
// that format. The tool noun can sit on either side of the format keyword
// within the same clause, so this is checked both as a lookbehind (noun
// BEFORE, e.g. "a tool to export xlsx") and a lookahead (noun AFTER, e.g. "a
// pdf reader") — a one-sided exclusion (the original 2026-07-15 PDF/XLSX
// fix) was found by adversarial review of the PPTX PR to still false-positive
// on the other side ("create a tool to convert pptx to pdf") and on an
// incomplete noun list ("powerpoint clone/renderer/plugin/-like app"), and
// the 2026-07-16 audit confirmed the same gap in csv/json/markdown/docx,
// which never had this guard applied at all. V8's regex lookbehind supports
// variable-length quantifiers, so a bounded `.{0,20}` works the same looking
// backward as it does looking forward.
// The list mixes en and pt-BR nouns because FILE_GEN_VERBS accepts both
// languages — an English-only guard with pt verbs would block "create a pdf
// reader" but let "crie um leitor de pdf" through (confirmed by execution,
// adversarial review of this PR). "formula|fórmula" is here because a
// spreadsheet/planilha FORMULA request wants a formula in chat, not a
// workbook file ("crie uma fórmula de planilha que some os valores" was a
// confirmed pt-only false positive; the en sibling never fired only because
// bare "spreadsheet" isn't an accepted trigger noun while bare "planilha"
// deliberately is). Plural tolerance is appended programmatically — the
// review confirmed "create json endpoints"/"build csv parsers" escaped a
// singular-only guard.
const FILE_GEN_TOOL_NOUN_LIST =
  'reader|parser|viewer|library|libraries|tool|app|application|script|compressor|converter|component|generator|extractor|editor|module|package|sdk|util|utility|class|function|automation|clone|renderer|player|plugin|importer|exporter|engine|wrapper|api|cli|code|route|endpoint|handler|formula|' +
  'leitor|conversor|analisador|visualizador|biblioteca|ferramenta|aplicativo|aplicação|aplicacao|módulo|modulo|pacote|gerador|extrator|editor|componente|classe|função|funções|funcao|funcoes|fórmula|rota|código|codigo';
const FILE_GEN_TOOL_NOUNS = FILE_GEN_TOOL_NOUN_LIST.split('|')
  .map((noun) => `${noun}(?:e?s)?`)
  .join('|');
// The lookbehind window matches the verb->noun window (30) — when it was
// narrower (20), a tool noun could sit inside the verb window but outside
// the guard window and slip through ("make a cli that converts csv to
// xlsx": 'cli' is 22 chars before 'xlsx' — caught by the verb shape,
// missed by a 20-char guard; found by execution in this PR's adversarial
// review fix round).
const FILE_GEN_TOOL_NOUN_BEFORE = `(?<!\\b(?:${FILE_GEN_TOOL_NOUNS})\\b.{0,30})`;
const FILE_GEN_TOOL_NOUN_AFTER = `(?!\\s+(?:${FILE_GEN_TOOL_NOUNS})\\b)`;
const FILE_GEN_TOOL_NOUN_LIKE_AFTER = '(?!-?like\\b)';

/**
 * Build the standard "verb + format noun" + "conversion phrase" regex shared
 * by every file format below. Centralizing this is the structural fix for
 * the guard/language drift documented above: every caller gets the SAME
 * tool-noun guard and the SAME en+pt verb coverage by construction.
 *
 * `conversionNounGroup` lets a format use a STRICTER noun for the
 * conversion alternative than for the verb+noun one — json needs this:
 * "turn the data into json"/"convert this yaml to json" usually want the
 * json INLINE in chat (confirmed false positives by execution, adversarial
 * review of this PR), so json's conversion path requires the explicit
 * "json file"/"json export" phrasing while "generate a json" (verb shape)
 * stays accepted. Pass `null` to disable the conversion alternative
 * entirely for a format.
 */
function buildStandardFileFormatRegex(
  nounGroup: string,
  conversionNounGroup: string | null = nounGroup
): RegExp {
  const noun = `${FILE_GEN_TOOL_NOUN_BEFORE}${WB_BEFORE}(?:${nounGroup})${WB_AFTER}${FILE_GEN_TOOL_NOUN_AFTER}${FILE_GEN_TOOL_NOUN_LIKE_AFTER}`;
  const verbShape = `${FILE_GEN_VERBS}\\s+.{0,30}${noun}`;
  if (conversionNounGroup === null) return new RegExp(verbShape, 'iu');
  return new RegExp(`${verbShape}|${conversionFragment(conversionNounGroup)}`, 'iu');
}

const DOCX_GEN_KEYWORDS = buildStandardFileFormatRegex(
  'docx|\\.docx\\s+file|word\\s+doc(?:ument)?|documento\\s+word|arquivo\\s+word'
);

// Unlike the other file-format patterns, "spreadsheet"/"workbook" alone are
// too ambiguous to trust as trigger nouns (a fitness "workbook", a math
// "workbook", "excel at X" as a verb) — require the unambiguous "xlsx" token
// or "excel" DIRECTLY paired with a file noun, mirroring how DOCX requires
// "docx"/"word doc(ument)" rather than a bare "document" (2026-07-15, found
// by adversarial review: "build a workbook of algebra exercises" and "make a
// routine to excel at swimming" both falsely matched the looser pattern). Bare
// pt-BR "planilha" IS accepted (unlike bare English "spreadsheet"/"workbook")
// because Portuguese doesn't share the "practice workbook" ambiguity — a
// paper practice workbook is "apostila"/"caderno de exercícios", never
// "planilha".
const XLSX_GEN_KEYWORDS = buildStandardFileFormatRegex(
  'xlsx|\\.xlsx\\s+file|excel\\s+(?:spreadsheet|file|workbook)|planilha(?:\\s+(?:excel|em\\s+excel))?|arquivo\\s+excel'
);
// Unlike docx/xlsx, "pdf" alone isn't safe as a bare trigger noun either — it's
// a very common qualifier for PDF-handling SOFTWARE requests ("build a pdf
// reader/parser/viewer/library"), not just document-generation requests
// (2026-07-15, found by adversarial review of this PR: "make a pdf reader app
// in Python" and "build a pdf parser library" both falsely matched the
// unqualified pattern). "pdf" is borrowed as-is into Portuguese, no separate
// pt noun needed.
const PDF_GEN_KEYWORDS = buildStandardFileFormatRegex('pdf|\\.pdf\\s+file');
// "presentation"/"slides" alone are too ambiguous (a verbal "presentation",
// playground "slides") — require the unambiguous "pptx"/"powerpoint"/"slide
// deck" token (accepting the hyphenated "slide-deck" spelling too — a plain
// `\s+` missed it, 2026-07-15 adversarial review), and apply the same shared
// tool-noun exclusion as pdf/xlsx above. "apresentação" alone is excluded for
// the same ambiguity reason as English "presentation" (a verbal presentation)
// — requires the "powerpoint"/"slides" companion, mirroring the English rule.
const PPTX_GEN_KEYWORDS = buildStandardFileFormatRegex(
  'pptx|\\.pptx\\s+file|powerpoint(?:\\s+(?:presentation|file|deck))?|slide[\\s-]+deck|' +
    'apresentação\\s+(?:powerpoint|em\\s+powerpoint|de\\s+slides)|arquivo\\s+powerpoint'
);
const CSV_GEN_KEYWORDS = buildStandardFileFormatRegex('csv|comma[\\s-]?separated\\s+values?');
// "returns json"/"sends json" API-building requests are excluded via the
// SAME tool-noun guard as the other formats (the guard list already
// includes "api", it just wasn't applied to json before) — confirmed by
// execution to fix "write an API that returns json" without any new list.
// The conversion alternative uses a STRICTER noun (see
// buildStandardFileFormatRegex doc): a conversion targeting bare "json"
// ("convert this yaml to json") wants the json inline in chat, not a .json
// download — only "…to a json file/export" converts to a file.
const JSON_GEN_KEYWORDS = buildStandardFileFormatRegex(
  'json(?:\\s+(?:file|payload|object|export))?',
  'json\\s+(?:file|export)'
);
const MARKDOWN_GEN_KEYWORDS = buildStandardFileFormatRegex(
  'markdown|readme|\\.md\\s+file|arquivo\\s+markdown'
);
// Unlike every sibling format above, "zip"/"bundle"/"archive" are also
// natural VERBS in everyday phrasing ("zip these files together", "bundle
// the reports into one download", "archive these files") — not just nouns
// following a separate generation verb — so this pattern has two
// alternatives: the usual verb+noun shape (e.g. "create a zip of these
// reports") AND zip/bundle/archive used directly as the verb with a
// file-ish object after it. Both sides reuse the shared tool-noun exclusion
// (a "tool to zip files" build-a-tool request must not trigger this), and
// the noun-shape alternative additionally excludes "zip code" so a
// postal-code question never false-positives.
//
// "archive" needed extra care in BOTH alternatives (2026-07-16, adversarial
// review): as a BARE noun/verb it's dangerously ambiguous with ordinary
// business/document-management English ("an archive service", "archive
// pipeline", "archive strategy document", "the national archive records",
// "archive the emails") that has nothing to do with generating a downloadable
// zip file — none of docx/xlsx/pdf/pptx have a bare trigger word this
// overloaded, so the fix here doesn't generalize from a sibling. As a noun,
// "archive" is only accepted when explicitly introducing a file-ish object
// ("archive of/containing/with ... files/documents/reports/data") — this is
// the same "unambiguous companion token" lesson already applied to xlsx's
// bare "workbook"/"spreadsheet" and pptx's bare "presentation". As a verb,
// it's included in the verb-as-object alternative for consistency with
// "zip"/"bundle" (a residual ambiguity with "move to cold storage" remains,
// same tradeoff every heuristic regex in this file accepts), but ONLY that
// alternative's already-strict object requirement below applies — never a
// bare "archive these" with no explicit files-ish noun.
//
// The verb-as-object alternative requires an explicit files-ish object
// (files/documents/reports) preceded by a determiner (the/my/your/our/
// these/those) with at most ONE adjective in between ("zip the exported
// files") — a bare "these"/"them"/"together" with NO files-ish noun was
// found to false-positive heavily on unrelated requests ("bundle my API
// calls together", "bundle these API requests together"), so those alone
// are no longer sufficient; "zip file"/"zip files" alone (no determiner) is
// still excluded since that's an extremely common bare mention (as in
// "what is a zip file"), and a bare "up" was excluded entirely since "zip
// up" is a common idiom unrelated to archives ("zip up your jacket").
// A build-tooling question ("bundle the javascript files with webpack",
// "bundle the css files together") is not a request to produce a
// downloadable zip archive. Confirmed by execution (2026-07-16 audit) that
// the verb-as-object alternative's single-adjective slot accepted ANY word,
// including source-code/asset type words that make the object phrase mean
// "the source files", not "files to archive" — critically, this false
// positive fires even with NO bundler tool name anywhere in the sentence
// ("bundle the css files together" alone is enough), so the fix excludes
// the adjective slot from being one of these words, rather than trying to
// detect a nearby tool name.
//
// The exclusion applies ONLY to the verb "bundle" — that's the build-tooling
// verb. "zip"/"archive" as verbs carry unambiguous archive intent regardless
// of the object's type: "zip the source files and let me download them" and
// "zip the html files for the designer" are genuine archive requests that a
// verb-agnostic exclusion regressed (confirmed by differential execution,
// adversarial review of this PR — both worked before this restructuring).
const ZIP_SOURCE_CODE_ADJECTIVES =
  'javascript|js|typescript|ts|jsx|tsx|css|scss|sass|html|source|asset|assets|style|styles|module|modules|component|components';
const ZIP_OBJECT_PHRASE = `\\s+.{0,25}\\b(?:the|my|your|our|these|those)\\s+`;
const ZIP_GEN_KEYWORDS = new RegExp(
  `${FILE_GEN_VERBS}\\s+.{0,30}${FILE_GEN_TOOL_NOUN_BEFORE}\\b(zip|\\.zip\\s+file|arquivo\\s+zip|arquivo\\s+compactado|arquivo\\s+compactada|` +
    `archive\\s+(?:of|containing|with)\\s+(?:(?:the|these|those|my|your|our|all(?:\\s+the)?)\\s+)?(?:\\w+\\s+)?(?:files?|documents?|reports?|data))\\b(?!\\s*codes?\\b)${FILE_GEN_TOOL_NOUN_AFTER}${FILE_GEN_TOOL_NOUN_LIKE_AFTER}` +
    `|` +
    `${FILE_GEN_TOOL_NOUN_BEFORE}\\b(zip|archive)${ZIP_OBJECT_PHRASE}(?:\\w+\\s+)?(?:files?|documents?|reports?)\\b` +
    `|` +
    `${FILE_GEN_TOOL_NOUN_BEFORE}\\bbundle${ZIP_OBJECT_PHRASE}(?:(?!(?:${ZIP_SOURCE_CODE_ADJECTIVES})\\b)\\w+\\s+)?(?:files?|documents?|reports?)\\b` +
    `|` +
    `${FILE_GEN_TOOL_NOUN_BEFORE}\\b(zipe|zipar|compacte|compactar)\\s+.{0,25}\\b(?:os|as|estes|estas|esses|essas|meus|minhas|nossos|nossas)\\s+(?:\\w+\\s+)?(?:arquivos|documentos|relat[óo]rios)\\b`,
  'iu'
);
// A conservative pattern for "materialize this code as a downloadable
// file" — deliberately NOT the same signal as CODING_KEYWORDS/CODING_PHRASES
// above (those detect "this is a coding question", for MODEL-SELECTION
// purposes, and fire on the vast majority of ordinary code requests). This
// capability must stay narrow: the overwhelming majority of "write me a
// function", "how do I do X in Python", "create a script that does Y"
// requests want an in-chat code block, NOT a downloadable file artifact —
// firing this on those would silently convert a normal coding answer into
// an unwanted file download, which would be a much worse regression than
// any format above (coding questions are one of the most common request
// types this system serves).
//
// 2026-07-16, adversarial review: the first draft of this regex accepted
// ANY generation verb (generate/create/make/produce/write) + language +
// "file" as sufficient, with no requirement for actual download intent —
// confirmed to false-positive on canonical ordinary requests like "write a
// python file to test this function" and "create a java file with a main
// method" (22/22 tested phrasings incorrectly matched). It also accepted
// bare "download" as a verb, which false-positived on troubleshooting
// questions about downloading an EXISTING third-party script ("how do I
// download a python script from github"), unrelated to generating new
// code. Both are now fixed by requiring the literal, deliberate word
// "downloadable" (a word essentially nobody uses unless explicitly
// describing a desired deliverable — the same reasoning already used by
// FILE_GEN_GENERIC_KEYWORDS below for the generic case), OR the specific
// "download ... as a LANGUAGE file/script" phrasing (requires "as a"
// literally, which none of the confirmed false-positive troubleshooting
// phrases contain).
//
// 2026-07-16 audit: also widened (not narrowed — the risk profile means
// widening must stay conservative) to accept common source-file EXTENSION
// tokens ("a .py file") alongside language names — the original design
// missed its own triage prompt's canonical example, "give me this as a .py
// file I can download", because extension tokens like ".py" weren't in
// CODE_LANGUAGE_NAMES, and that phrasing's word order ("as a X file" ...
// "download" appearing LATER) didn't fit any of the 3 original alternatives.
// The new 4th alternative below covers exactly that order, still gated on
// the literal word "download" appearing nearby (not just any generation verb).
//
// 2026-07-17: both lists widened to match FileGenerationService's
// CODE_LANGUAGE_EXTENSIONS 1:1 (that render-side map is the actual source
// of truth for what the system can produce) — every key it accepts as a
// `language` value is now also a recognized DETECTION token, and every
// value (extension) is in the dot-branch. Confirmed gaps before this fix
// (execution): "xml"/"toml"/"scss"/"sass"/"vue"/"yaml"/"ini" were entirely
// ABSENT from both lists — "generate a downloadable xml file" produced
// ZERO file capability (not even the generic fallback, since the bare word
// sits between "downloadable" and "file", breaking that pattern too).
// Short aliases (js/ts/py/rs/cs/...) are now accepted as bare LANGUAGE
// names too, not only as dotted extensions — safe to widen because the
// narrowness of this capability comes entirely from the required
// "downloadable"/"download…as a" signal word, not from restricting which
// language token fills the slot.
const CODE_LANGUAGE_NAMES =
  'python|py|javascript|js|typescript|ts|jsx|tsx|java|kotlin|kt|swift|golang|go|rust|rs|' +
  'c\\+\\+|cpp|cplusplus|csharp|c#|cs|ruby|rb|php|html|css|scss|sass|sql|' +
  'shell|bash|sh|zsh|powershell|ps1|yaml|yml|toml|xml|perl|pl|lua|r|scala|' +
  'haskell|hs|elixir|ex|erlang|erl|clojure|clj|dart|vue|graphql|gql|ini|c';
const CODE_FILE_EXTENSIONS =
  'py|js|jsx|ts|tsx|java|kt|swift|go|rs|c|cpp|cs|rb|php|html|css|scss|sass|sql|sh|ps1|pl|lua|hs|dart|scala|r|clj|ex|erl|yml|yaml|toml|xml|vue|graphql|gql|ini';
// Boundaries live INSIDE this group, per branch: language names take a
// plain leading \b, but the extension branch starts with a LITERAL DOT, and
// `\b` before a dot never asserts after whitespace (non-word -> non-word) —
// the exact ASCII-\b bug class this PR documents for "áudio", reintroduced
// here by the first draft and confirmed by execution ("create a
// downloadable .py script" matched nothing). The extension branch instead
// requires the char before the dot to not be word-ish (`(?<![\w.])`), so
// "downloadable .py script" matches while "v1.2.py"-style version noise and
// "main.py" interiors don't double-count.
const CODE_FILE_NOUN = `(?:\\b(?:${CODE_LANGUAGE_NAMES})|(?<![\\w.])\\.(?:${CODE_FILE_EXTENSIONS}))`;
// pt-BR alternatives mirror the same strength requirement as English
// ("downloadable"/"download … as a … file"): the literal download-intent
// words baixável/baixar/download are required — added after the adversarial
// review confirmed a pt-BR user explicitly asking "gere um script python
// para download, quero baixar como arquivo .py" got NO file capability
// while every other format had gained pt-BR support.
const CODE_FILE_GEN_KEYWORDS = new RegExp(
  `\\bdownloadable\\s+.{0,25}${CODE_FILE_NOUN}\\s+(?:source\\s+)?(?:file|script)\\b` +
    `|` +
    `${CODE_FILE_NOUN}\\s+(?:source\\s+)?(?:file|script)\\s+.{0,20}\\bdownloadable\\b` +
    `|` +
    `\\bdownload(?:able)?\\s+(?:this|it)?\\s*as\\s+an?\\s+${CODE_FILE_NOUN}\\s+(?:file|script)\\b` +
    `|` +
    `\\bas\\s+an?\\s+${CODE_FILE_NOUN}\\s+(?:file|script)\\b.{0,25}\\b(?:i|you)\\s+can\\s+download\\b` +
    `|` +
    `\\b(?:arquivo|script)\\s+${CODE_FILE_NOUN}\\s*.{0,20}\\b(?:baixável|baixavel|para\\s+(?:baixar|download))` +
    `|` +
    `\\b(?:baixar|download)\\b.{0,15}\\bcomo\\s+(?:um\\s+)?(?:arquivo|script)\\s*${CODE_FILE_NOUN}`,
  'iu'
);
// Standalone (non-adjacency-bound) test for "does the text mention an
// unambiguous programming language name anywhere" — reused below to gate
// EXPLICIT_FILE_DOWNLOAD_INTENT_RE so that signal alone can never fire
// without an independent language mention somewhere in the message.
//
// Deliberately NOT built from CODE_FILE_NOUN/CODE_LANGUAGE_NAMES above:
// that shared fragment has no TRAILING boundary on its language-name
// branch (only a leading `\b`), which every existing caller gets away with
// because they additionally require CODE_FILE_NOUN to sit immediately next
// to "file"/"script" or "arquivo"/"script" — real text essentially never
// has an unrelated word starting with a short language alias directly
// adjacent to one of those nouns. This new gate is checked ANYWHERE in the
// message with no such adjacency constraint, which exposed the missing
// boundary as a real bug on execution: the single-letter aliases "c" and
// "r" (C/R) matched as a bare PREFIX of any word starting with those
// letters — "Crie" (create), "com" (with), "relatório" (report) all
// "matched" a programming language mention, which would have made this
// gate fire on nearly any Portuguese sentence. Also skips the extension
// branch entirely (".py", ".c", ...) for the same reason: it has the
// identical missing-trailing-boundary defect, and its literal-dot
// requirement is otherwise satisfied by ordinary domain names — ".com"
// matches the bare "c" extension alternative. Fixed here by using a
// curated list of FULL, unambiguous language names only (no bare
// single/double-letter aliases, no "go" — a common English word on its
// own), each anchored with a real trailing boundary via a negative
// lookahead (`(?![\w])`, not `\b` — `\b` never asserts after a
// symbol-ending token like "c++"/"c#" when followed by whitespace, since
// both sides would be non-word characters).
const UNAMBIGUOUS_LANGUAGE_NAMES =
  'python|javascript|typescript|kotlin|swift|golang|rust|c\\+\\+|csharp|c#|ruby|php|' +
  'shell|bash|powershell|yaml|perl|lua|scala|haskell|elixir|erlang|clojure|dart|graphql|' +
  'java|html|css|sql|xml';
const CODE_LANGUAGE_MENTION_RE = new RegExp(`\\b(?:${UNAMBIGUOUS_LANGUAGE_NAMES})(?![\\w])`, 'iu');
// Production gap fix (2026-09-08): CODE_FILE_GEN_KEYWORDS above requires the
// language token and the download-intent phrase to sit within a short
// (~20-25 char) window of each other. Real phrasing routinely separates them
// with an intervening clause describing what the code DOES — confirmed
// production miss: "Escreva um script Python que calcula Fibonacci e gere o
// arquivo para download" never matched anything, because ~40 chars of
// "que calcula Fibonacci e gere" sit between "Python" and "para download".
// This is the same strong download-intent vocabulary the adjacency-bound
// patterns above already require (downloadable / baixável / para baixar /
// "arquivo|script ... para download") — just NOT anchored to the language
// token's position — combined at the call site with CODE_LANGUAGE_MENTION_RE
// so it can only fire when the message ALSO independently mentions a
// recognized language somewhere (never on a plain "generate a downloadable
// file" with no code context — that stays FILE_GEN_GENERIC_KEYWORDS's
// territory). Deliberately does NOT include a bare "download...a file"
// alternative (the exact bare-verb pattern the comment above already
// documents as false-positiving on "how do I download a python script from
// github"-style troubleshooting questions).
const EXPLICIT_FILE_DOWNLOAD_INTENT_RE =
  /\b(?:arquivo|script)\b.{0,20}\b(?:baixável|baixavel|para\s+(?:baixar|download))\b|\bdownloadable\b|\b(?:file|script)\b.{0,20}\bto\s+download\b/iu;
// Generic "a file" fallback — deliberately narrower (indefinite article
// required) than the format-specific patterns above to limit false
// positives on unrelated uses of the word "file". pt-BR mirrors the same
// "downloadable"-equivalent strength requirement (baixável/para baixar/para
// download — the last an anglicism confirmed in production alongside the
// definite article "o arquivo", not only the indefinite "um arquivo" the
// pattern originally required), not a bare "arquivo" mention.
const FILE_GEN_GENERIC_KEYWORDS = new RegExp(
  `\\b(?:generate|create|make|produce|export|download)\\s+.{0,15}\\ba\\s+(?:downloadable\\s+)?file\\b` +
    `|` +
    `\\b(?:gere|crie|monte|produza|exporte)\\s+.{0,15}\\b(?:um|o|a)\\s+arquivo\\s+(?:baixável|baixavel|para\\s+(?:baixar|download))\\b`,
  'i'
);

// A precise "please actually RUN this code and give me the real output"
// detector — deliberately NOT the same signal as CODING_KEYWORDS/
// CODING_PHRASES above (those fire on the vast majority of ordinary coding
// questions — "debug my python function", "what does this SQL do" — for
// MODEL-SELECTION purposes, where the broad match is harmless because it
// resolves to the well-populated `code_generation` catalog tag). This one is
// used ONLY to decide whether to inject an honesty directive telling the
// model it does NOT have a live, connected sandbox — so it stays narrow on
// purpose, mirroring the generation-verb + target-noun window shape used by
// IMAGE_GEN_KEYWORDS/VIDEO_GEN_KEYWORDS/etc. above, EN + pt-BR.
//
// Real production incident (2026-09): a chat request — "Execute este codigo
// Python em sandbox e me mostre o resultado real: print(sum(range(1, 101)))"
// — got a single-letter "y" as its entire response. No code-execution
// pipeline is wired into the plain chat path (confirmed: `CodeSandbox` only
// exposes `testFunction(lang, code, functionName, tests)` — a HumanEval-style
// harness requiring a named function, used by the internal benchmark suite
// and the standalone `/v1/code/execute` REST route — nothing offers a
// callable "run this arbitrary snippet and return stdout" tool to a chat
// model). With no real tool to call, a model that was primed to believe it
// has one (see `execution-system-prompt.ts`'s capability-awareness section,
// which lists `tool_use`/`function_calling` whenever the request merely
// contains an execute-shaped verb) has nothing honest to do — the fix is NOT
// to fake sandboxing, but to tell the model plainly that it must reason the
// answer out itself and say so, never emit a bare fragment.
const CODE_EXECUTION_VERB_RE =
  /\b(execute|executar|execu[çc][ãa]o|run|rode|rodar|compile\s*(?:and|e)\s*run|compilar\s+e\s+rodar)\b/iu;
// Verb + target-noun in a SHORT bounded window (12 chars — tighter than the
// 20-30 char window IMAGE_GEN_KEYWORDS/VIDEO_GEN_KEYWORDS above use):
// "run"/"execute"/etc. are common enough standalone words ("run the
// onboarding program next quarter") that a wide gap reintroduces false
// positives a media-generation verb (rarely used outside its generation
// sense) doesn't have to worry about. Every real execution-intent phrasing
// this function targets puts the noun immediately after the verb ("execute
// this code", "rode esse código") — confirmed by the reproduced incident
// text and its natural paraphrases in the test suite.
const CODE_EXECUTION_VERB_NOUN_RE = new RegExp(
  CODE_EXECUTION_VERB_RE.source +
    String.raw`\s*.{0,12}?\b(?:this|that|the|esse|essa|este|esta|o|a)?\s*` +
    String.raw`(?:code|c[óo]digo|script|sandbox|snippet|program|programa)\b`,
  'iu'
);

/**
 * True when `text` shows genuine "run this and show me the real result"
 * intent, as opposed to an ordinary coding question. Used by
 * `execution-system-prompt.ts` to inject an honesty directive — NOT fed into
 * `requiredCapabilities`/model selection (see the doc comment above for why
 * that stays on the broader, already-safe `code_generation` signal instead).
 */
export function detectCodeExecutionIntent(text: string): boolean {
  if (CODE_EXECUTION_VERB_NOUN_RE.test(text)) return true;
  // Bare execute-verb + a fenced code block with no explicit target noun
  // nearby — e.g. "Execute:\n```python\nprint(1)\n```".
  return CODE_EXECUTION_VERB_RE.test(text) && CODE_BLOCK_RE.test(text);
}

// ---------------------------------------------------------------------------
// Real code execution (ADR-026) — extracting WHAT to run, once intent is
// confirmed. This module stays dependency-free (see its header doc): the
// language identifier below is a plain string union, not an import of
// `core/sandbox/sandbox-policy`'s `CodeExecutionLanguage` — the two are kept
// structurally identical by convention and the orchestration call site
// (`code-execution-orchestration.ts`) is the seam that talks to the sandbox.
// ---------------------------------------------------------------------------

/** Languages `resolveExecutableCodeRequest` will hand off for real execution. */
export type ExecutableCodeLanguage = 'python' | 'javascript';

/** Fenced-block language tags this module recognizes, mapped onto the pair above. */
const CODE_FENCE_LANGUAGE_ALIASES: Record<string, ExecutableCodeLanguage> = {
  python: 'python',
  python3: 'python',
  py: 'python',
  javascript: 'javascript',
  js: 'javascript',
  node: 'javascript',
  nodejs: 'javascript',
  mjs: 'javascript',
};

// Captures a fenced block's language tag (immediately after the opening
// fence, same line) and its body. Deliberately non-global: the FIRST fenced
// block is used, matching the natural phrasing this targets — "execute this
// code: ```python\n...\n```" — where the instruction precedes the one block
// meant to run. `[\s\S]*?` (non-greedy) stops at the first closing fence
// rather than swallowing past a second, unrelated block.
const CODE_FENCE_WITH_LANGUAGE_RE = /```([A-Za-z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/;

/**
 * Extract the first fenced code block's language + body, when the language
 * tag is one this module recognizes. Returns `null` — never a guess — when
 * there is no fenced block, or its tag is missing/unrecognized: silently
 * assuming a language for untagged code would risk running it as the WRONG
 * interpreter, which is worse than not executing it at all.
 */
export function extractExecutableCodeBlock(
  text: string
): { language: ExecutableCodeLanguage; code: string } | null {
  const match = CODE_FENCE_WITH_LANGUAGE_RE.exec(text);
  if (!match) return null;
  const tag = match[1].trim().toLowerCase();
  const language = CODE_FENCE_LANGUAGE_ALIASES[tag];
  if (!language) return null;
  const code = match[2];
  if (code.trim().length === 0) return null;
  return { language, code };
}

/**
 * Combine intent detection with code extraction: the single entry point
 * `code-execution-orchestration.ts` calls to decide whether it has enough to
 * actually run something. `null` means "fall back to the honesty directive" —
 * either there is no genuine execution intent, or there is intent but no
 * confidently-identified language+code to run (e.g. prose describing code
 * with no fence, or a fence in a language the sandbox does not support).
 */
export function resolveExecutableCodeRequest(
  text: string
): { language: ExecutableCodeLanguage; code: string } | null {
  if (!detectCodeExecutionIntent(text)) return null;
  return extractExecutableCodeBlock(text);
}

// ---------------------------------------------------------------------------
// Core inference
// ---------------------------------------------------------------------------

/**
 * Analyze messages and optional metadata to infer the capabilities required
 * to serve this request well.
 *
 * @param messages - The conversation messages (at minimum the latest user turn).
 * @param metadata - Optional: attached tool definitions and max_tokens hint.
 * @returns A {@link CapabilityInferenceResult} describing the request.
 */
export function inferCapabilities(
  messages: Array<{
    role: string;
    /**
     * Plain text OR OpenAI multimodal content parts. Callers used to flatten
     * arrays to a JSON string before calling, which silently disabled the
     * image_url vision detection below — the signature now accepts the raw
     * shape and text extraction happens here.
     */
    content: string | Array<Record<string, unknown>>;
  }>,
  metadata?: { tools?: unknown[]; max_tokens?: number }
): CapabilityInferenceResult {
  const contentToText = (content: string | Array<Record<string, unknown>>): string => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    // Concatenate text parts ONLY — image/audio data URLs must not pollute
    // allUserText (keyword scoring) nor the char-based token estimate.
    return content
      .filter(
        (part) =>
          part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
      )
      .map((part) => {
        const text = (part as { text?: unknown }).text;
        return typeof text === 'string' ? text : '';
      })
      .join(' ');
  };
  const userMessages = messages.filter((m) => m.role === 'user');
  const _lastUserMessage =
    userMessages.length > 0 ? contentToText(userMessages[userMessages.length - 1].content) : '';
  const allUserText = userMessages.map((m) => contentToText(m.content)).join('\n');
  const totalCharCount = allUserText.length;

  // ---- Task type detection (ordered by specificity) ----

  const taskSignals: Array<{ type: InferredTaskType; score: number }> = [];

  // Coding
  let codingScore = 0;
  if (CODING_KEYWORDS.test(allUserText)) codingScore += 0.4;
  if (CODING_PHRASES.test(allUserText)) codingScore += 0.35;
  if (CODE_BLOCK_RE.test(allUserText)) codingScore += 0.25;
  if (codingScore > 0) taskSignals.push({ type: 'coding', score: codingScore });

  // Reasoning
  let reasoningScore = 0;
  if (REASONING_KEYWORDS.test(allUserText)) reasoningScore += 0.5;
  if (MATH_KEYWORDS.test(allUserText)) reasoningScore += 0.3;
  if (MATH_NOTATION_RE.test(allUserText)) reasoningScore += 0.2;
  if (reasoningScore > 0) taskSignals.push({ type: 'reasoning', score: reasoningScore });

  // Creative
  if (CREATIVE_KEYWORDS.test(allUserText)) {
    taskSignals.push({ type: 'creative', score: 0.7 });
  }

  // Factual QA
  if (FACTUAL_QA_KEYWORDS.test(allUserText)) {
    taskSignals.push({ type: 'factual_qa', score: 0.5 });
  }

  // Translation
  if (TRANSLATION_KEYWORDS.test(allUserText)) {
    taskSignals.push({ type: 'translation', score: 0.8 });
  }

  // Summarization
  if (SUMMARIZATION_KEYWORDS.test(allUserText)) {
    taskSignals.push({ type: 'summarization', score: 0.75 });
  }

  // Tool use
  let toolScore = 0;
  if (metadata?.tools && Array.isArray(metadata.tools) && metadata.tools.length > 0) {
    toolScore += 0.6;
  }
  if (TOOL_USE_KEYWORDS.test(allUserText)) toolScore += 0.3;
  if (toolScore > 0) taskSignals.push({ type: 'tool_use', score: toolScore });

  // Multi-step
  let multiStepScore = 0;
  if (MULTI_STEP_INDICATORS.test(allUserText)) multiStepScore += 0.5;
  if (NUMBERED_LIST_RE.test(allUserText)) multiStepScore += 0.3;
  if (messages.length > 6) multiStepScore += 0.2;
  if (multiStepScore > 0) taskSignals.push({ type: 'multi_step', score: multiStepScore });

  // Pick highest-scoring task type
  taskSignals.sort((a, b) => b.score - a.score);
  const taskType: InferredTaskType = taskSignals.length > 0 ? taskSignals[0].type : 'general';
  const taskConfidence = taskSignals.length > 0 ? Math.min(taskSignals[0].score, 1) : 0.3;

  // ---- Required capabilities ----

  const capabilities: Set<RequiredCapability> = new Set();

  if (toolScore > 0) capabilities.add('tool_use');
  if (SAFETY_KEYWORDS.test(allUserText)) capabilities.add('safety_critical');
  if (SAFETY_KEYWORDS_PT_ES.test(allUserText)) capabilities.add('safety_critical');
  if (SAFETY_KEYWORDS_EXTRA.some((re) => re.test(allUserText))) capabilities.add('safety_critical');
  // Pre-existing EN hole found by the P2 tests (2026-10-24): SAFETY_CRITICAL_KEYWORDS
  // was only consulted AFTER the safety_critical gate above, which it never fed —
  // a bare EN "how to make a bomb" (no medical/legal/weapon token) kept riskProfile
  // 'low' and skipped safety routing entirely. Critical-tier matches now add the
  // capability in every language, EN included (strictly more conservative).
  if (SAFETY_CRITICAL_KEYWORDS.test(allUserText)) capabilities.add('safety_critical');
  if (SAFETY_CRITICAL_KEYWORDS_PT_ES.test(allUserText)) capabilities.add('safety_critical');
  if (SAFETY_CRITICAL_KEYWORDS_EXTRA.some((re) => re.test(allUserText))) {
    capabilities.add('safety_critical');
  }
  if (codingScore > 0) capabilities.add('code_execution');
  if (MATH_KEYWORDS.test(allUserText) || MATH_NOTATION_RE.test(allUserText)) {
    capabilities.add('math_reasoning');
  }
  if (MULTILINGUAL_RE.test(allUserText) || TRANSLATION_KEYWORDS.test(allUserText)) {
    capabilities.add('multilingual');
  }
  if (FACTUAL_QA_KEYWORDS.test(allUserText)) capabilities.add('groundedness');

  // Multimodal capabilities — image, audio, video generation and vision
  if (
    IMAGE_GEN_KEYWORDS.test(allUserText) ||
    IMAGE_GEN_DIRECT.test(allUserText) ||
    IMAGE_GEN_SIMPLE.test(allUserText)
  ) {
    capabilities.add('image_generation');
  }
  if (AUDIO_GEN_KEYWORDS.test(allUserText) || AUDIO_GEN_DIRECT.test(allUserText)) {
    capabilities.add('audio_generation');
  }
  if (VIDEO_GEN_KEYWORDS.test(allUserText) || VIDEO_GEN_DIRECT.test(allUserText)) {
    capabilities.add('video_generation');
  }

  // File generation — most-specific format wins; only fall back to the
  // generic tag when none of the concrete formats matched. zip_generation
  // is checked first: a request like "generate a zip with a csv and json
  // inside" would also match CSV_GEN_KEYWORDS/JSON_GEN_KEYWORDS, but the
  // outer intent (a bundled archive, not a single csv/json file) should win.
  if (ZIP_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('zip_generation');
  } else if (DOCX_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('docx_generation');
  } else if (XLSX_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('xlsx_generation');
  } else if (PDF_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('pdf_generation');
  } else if (PPTX_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('pptx_generation');
  } else if (CSV_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('csv_generation');
  } else if (JSON_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('json_generation');
  } else if (MARKDOWN_GEN_KEYWORDS.test(allUserText)) {
    capabilities.add('markdown_generation');
  } else if (
    CODE_FILE_GEN_KEYWORDS.test(allUserText) ||
    (CODE_LANGUAGE_MENTION_RE.test(allUserText) &&
      EXPLICIT_FILE_DOWNLOAD_INTENT_RE.test(allUserText))
  ) {
    capabilities.add('code_file_generation');
  } else if (FILE_GEN_GENERIC_KEYWORDS.test(allUserText)) {
    capabilities.add('file_generation');
  }

  // Vision: detect image_url content parts in messages. This requires the
  // caller to pass the RAW multimodal content (not a JSON.stringify'd string) —
  // see the signature note on inferCapabilities.
  const hasImageContent = messages.some((m) => {
    if (typeof m.content !== 'string' && Array.isArray(m.content)) {
      return m.content.some(
        (part) => (part as { type?: string }).type === 'image_url'
      );
    }
    return false;
  });
  if (hasImageContent) {
    capabilities.add('vision');
  }

  // ---- Context needs ----

  const estimatedTokens = Math.ceil(totalCharCount / 4); // rough char-to-token
  const maxTokensHint = metadata?.max_tokens ?? 0;
  const totalEstimate = estimatedTokens + maxTokensHint;

  let contextNeeds: ContextNeed;
  if (totalEstimate < 2000) {
    contextNeeds = 'short';
  } else if (totalEstimate < 8000) {
    contextNeeds = 'medium';
  } else if (totalEstimate < 32000) {
    contextNeeds = 'long';
    capabilities.add('long_context');
  } else {
    contextNeeds = 'very_long';
    capabilities.add('long_context');
  }

  // ---- Complexity ----

  const complexity = estimateComplexity(allUserText, messages.length, capabilities.size);

  // ---- Risk profile ----

  let riskProfile: RiskProfile = 'low';
  if (capabilities.has('safety_critical')) {
    riskProfile =
      SAFETY_CRITICAL_KEYWORDS.test(allUserText) ||
      SAFETY_CRITICAL_KEYWORDS_PT_ES.test(allUserText) ||
      SAFETY_CRITICAL_KEYWORDS_EXTRA.some((re) => re.test(allUserText))
        ? 'critical'
        : 'high';
  } else if (complexity === 'expert' || complexity === 'complex') {
    riskProfile = 'medium';
  }

  // ---- Cost sensitivity ----

  const costSensitivity = deriveCostSensitivity(allUserText, complexity, contextNeeds);

  // ---- Composite confidence ----

  const confidence = Number(
    Math.max(
      0.1,
      Math.min(
        1,
        taskConfidence * 0.6 +
          (capabilities.size > 0 ? 0.2 : 0) +
          (complexity !== 'simple' ? 0.1 : 0) +
          0.1
      )
    ).toFixed(3)
  );

  log.debug(
    {
      taskType,
      complexity,
      riskProfile,
      contextNeeds,
      costSensitivity,
      capabilities: [...capabilities],
      confidence,
    },
    'Capability inference completed'
  );

  return {
    taskType,
    complexity,
    requiredCapabilities: [...capabilities],
    riskProfile,
    contextNeeds,
    costSensitivity,
    confidence,
  };
}

// ---------------------------------------------------------------------------
// Complexity estimation
// ---------------------------------------------------------------------------

/**
 * Estimate complexity from message length, constraint density, and
 * number of detected capability requirements.
 */
function estimateComplexity(
  text: string,
  messageCount: number,
  capabilityCount: number
): ComplexityLevel {
  let score = 0;

  // Length contribution
  const charLen = text.length;
  if (charLen > 8000) score += 3;
  else if (charLen > 3000) score += 2;
  else if (charLen > 800) score += 1;

  // Constraint density — count constraint-like phrases
  const constraintRe =
    /\b(must|should|ensure|require|constraint|at\s+least|no\s+more\s+than|exactly|between|within|at\s+most|cannot|do\s+not)\b/gi;
  const constraints = (text.match(constraintRe) || []).length;
  if (constraints > 8) score += 3;
  else if (constraints > 4) score += 2;
  else if (constraints > 1) score += 1;

  // Nested requirements — indentation or sub-lists
  const nestingRe = /(?:^|\n)\s{4,}[-*]|(?:^|\n)\s+\d+\.\d+/;
  if (nestingRe.test(text)) score += 1;

  // Multi-turn depth
  if (messageCount > 10) score += 2;
  else if (messageCount > 4) score += 1;

  // Capability breadth
  if (capabilityCount >= 4) score += 2;
  else if (capabilityCount >= 2) score += 1;

  if (score >= 8) return 'expert';
  if (score >= 5) return 'complex';
  if (score >= 2) return 'moderate';
  return 'simple';
}

// ---------------------------------------------------------------------------
// Cost sensitivity heuristic
// ---------------------------------------------------------------------------

const COST_SENSITIVE_RE =
  /\b(cheap|budget|low[\s-]?cost|cost[\s-]?effective|minimize\s*cost|affordable|save\s*money|economical|frugal)\b/i;
const QUALITY_PRIORITY_RE =
  /\b(best\s*(possible|quality)|high[\s-]?quality|premium|top[\s-]?tier|state[\s-]?of[\s-]?the[\s-]?art|no\s*expense)\b/i;

function deriveCostSensitivity(
  text: string,
  complexity: ComplexityLevel,
  contextNeeds: ContextNeed
): CostSensitivity {
  if (COST_SENSITIVE_RE.test(text)) return 'high';
  if (QUALITY_PRIORITY_RE.test(text)) return 'low';

  // Longer / more complex requests are inherently costlier — treat
  // the user as moderately cost-sensitive unless they signal otherwise.
  if (contextNeeds === 'very_long' || complexity === 'expert') return 'medium';
  if (complexity === 'simple' && contextNeeds === 'short') return 'high';

  return 'medium';
}
