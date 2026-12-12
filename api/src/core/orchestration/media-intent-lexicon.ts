// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-intent-lexicon.ts
 *
 * Single home for the media-intent vocabulary fragments that used to be
 * copy/pasted across the intent-detection layers (capability-inference.ts,
 * triage-service.ts). Each layer keeps its own TUNED composition — the
 * primary layer is precision-tuned, the triage fallback is a broad safety
 * net, and their FP/FN tolerances are deliberately different — but the
 * shared tokens (generation verbs, media nouns per language) now live in
 * exactly one place, so a new verb or language is added once and every
 * layer's next composition picks it up. This is the same structural pattern
 * `buildStandardFileFormatRegex()` established for file formats.
 *
 * Every fragment is an escape-free alternation body meant to be interpolated
 * into a consumer regex. Fragments are plain literal tokens (mutually
 * exclusive alternatives), so alternation ORDER inside a composition does
 * not change the matched language — compositions are therefore free to
 * group by language even where the historical inline order interleaved them.
 */

// Unicode-aware word boundaries. Plain `\b` is ASCII-only (`\w` =
// [A-Za-z0-9_] even under the `u` flag), so it never asserts a boundary
// immediately before a token whose FIRST character is itself an accented
// letter — `\báudio\b` can never match after a space, because space→'á' is
// non-word→non-word under ASCII \b semantics. Found only by execution
// (2026-07-16 architecture audit); use these everywhere a boundary touches
// a possibly-accented token.
export const WB_BEFORE = '(?<![\\p{L}\\p{N}_])';
export const WB_AFTER = '(?![\\p{L}\\p{N}_])';

// ─── Generation verbs ──────────────────────────────────────────────────────

// File-generation layer (capability-inference): base/imperative/infinitive
// only — inflected forms fire on sentences DESCRIBING existing files (see
// the restructuring rationale in capability-inference.ts).
export const FILE_GEN_VERBS_EN = 'generate|create|make|produce|export|write|build';
export const FILE_GEN_VERBS_PT =
  'gere|gerar|crie|criar|faça|fazer|monte|montar|produza|produzir|exporte|exportar|escreva|escrever';
export const FILE_GEN_VERBS = `${WB_BEFORE}(?:${FILE_GEN_VERBS_EN}|${FILE_GEN_VERBS_PT})${WB_AFTER}`;

// Media-generation verb cores shared by the primary audio/video patterns and
// the triage fallback's verb list. Layers add their own extras on top.
export const MEDIA_VERBS_EN = 'generate|create|make|produce';
export const MEDIA_VERBS_PT = 'gere|gerar|crie|criar';

// ─── Media nouns ───────────────────────────────────────────────────────────
// Per-modality, per-language noun fragments. Plural forms are folded into
// the fragment (`videos?`) so a consumer that only wants the singular stems
// composes its own list rather than unwrapping these.

export const VIDEO_NOUNS_EN = 'videos?|clips?|movies?|animations?';
export const VIDEO_NOUNS_PT = 'v[ií]deos?|filmes?|anima[cç][aã]o|anima[cç][oõ]es';

export const IMAGE_NOUNS_EN_CORE = 'images?|pictures?|photos?';
export const IMAGE_NOUNS_EN_ILLUSTRATION = 'illustrations?';
export const IMAGE_NOUNS_EN_DRAWING = 'drawings?';
// pt singular/plural are NOT a bare-s? pair here: "imagem" ends in m,
// "imagens" in ns — the historical literals must stay verbatim.
export const IMAGE_NOUNS_PT = 'imagem|imagens|fotos?';
export const IMAGE_NOUNS_PT_DRAWING = 'desenhos?';
export const IMAGE_NOUNS_PT_ILLUSTRATION = 'ilustra[cç][aã]o|ilustra[cç][oõ]es';
// es: the noun map's Romance-cognate coverage ("video", "image") makes es
// text fire WITHOUT any es verb support, so the es nouns require the matching
// es guards (info-question / reference markers) wherever a noun-only path
// exists. Kept beside the en/pt families so the next language lands here.
export const IMAGE_NOUNS_ES = 'imagen|im[áa]genes';

// es/fr/de families for the planner gate, which scans nouns alone (no verb).
// Only tokens that are NOT spelled identically in an earlier family appear
// here (video, clip, photo, image, illustration and animation already live
// above), so a consumer composes every language group together. Left out on
// purpose: es "cartel" and es/pt "gráfico" / de "Grafik" (cartel and chart
// are as common as poster and graphic).
export const IMAGE_NOUNS_ES_ILLUSTRATION = 'ilustraci[oó]n|ilustraciones';
export const IMAGE_NOUNS_ES_POSTER = 'p[óo]ster(?:e?s)?|afiches?';
export const IMAGE_NOUNS_FR = 'affiches?';
export const IMAGE_NOUNS_DE = 'bild(?:er)?|illustrationen|plakate?';

export const VIDEO_NOUNS_ES = 'pel[ií]culas?|animaci[oó]n|animaciones';
export const VIDEO_NOUNS_FR = 'vid[ée]os?|films?';
export const VIDEO_NOUNS_DE = 'filme?|animationen|videoclips?';

export const AUDIO_NOUNS_EN = 'audio|music|song|sound|voice|speech|narration|soundtrack|podcast';
export const AUDIO_NOUNS_PT = '[aá]udio|m[uú]sica|voz|narra[cç][aã]o|trilha\\s+sonora';

export const FILE_NOUNS_EN = 'document|report|pdf|docx?|spreadsheet';
export const FILE_NOUNS_PT = 'documento|relat[oó]rio|planilha';

// ─── Composite-ask terms (planner gate) ────────────────────────────────────
// Terms that upgrade an already media-shaped request into the multi-capability
// shape ("...and then write a caption", "...and make the background
// transparent"). Neither family is media-generation by itself.
export const TEXT_GEN_TERMS_EN = 'write|draft|caption|tagline|headline|slogan';
export const TEXT_GEN_TERMS_PT = 'escreva|escrever|redija|redigir|legenda';
export const TEXT_GEN_TERMS_ES = 'escribe|escribir|redacta|redactar|leyenda|eslogan';
export const TEXT_GEN_TERMS_FR = '[ée]cris|[ée]crire|r[ée]dige|r[ée]diger|l[ée]gende';
export const TEXT_GEN_TERMS_DE = 'schreibe?|schreiben|verfasse|verfassen|bildunterschrift';

export const IMAGE_EDIT_TERMS_EN =
  'retouch|inpaint|outpaint|upscale|remove the background|transparent background|background to transparent';
export const IMAGE_EDIT_TERMS_PT =
  'edite|editar|retocar|remover o fundo|fundo\\s+(?:ficar\\s+)?transparente';
export const IMAGE_EDIT_TERMS_ES =
  'edita|editar|retoca|retocar|quitar? el fondo|eliminar? el fondo|fondo transparente';
export const IMAGE_EDIT_TERMS_FR =
  '[ée]dite|[ée]diter|retouche|retoucher|retirer? le fond|supprimer? le fond|fond transparent';
export const IMAGE_EDIT_TERMS_DE =
  'bearbeite|bearbeiten|retuschiere|retuschieren|hintergrund\\s+entfernen|entferne\\s+den\\s+hintergrund|transparenten?\\s+hintergrund';

// ─── Conversational image-edit continuations (planner gate) ────────────────
// Follow-ups that edit media already in the conversation and never name it:
// "mude a cor", "now make it darker", "ändere den Hintergrund". A hit needs a
// change verb near a visual target, and no UI/document/code object in the
// same sentence (the same exclusion idea as FILE_GEN_TOOL_NOUN_LIST in
// capability-inference). Explicit edit verbs (retouch, edite, retoca...) are
// NOT here: they are IMAGE_EDIT_TERMS_*, and counting them twice would turn a
// lone edit into a two-capability route. Targets are visual-only on purpose:
// size, style, "bigger" and "into a ..." were dropped as too ambiguous
// ("turn it into a list", "make a style guide").
export const IMAGE_EDIT_VERBS_EN = 'change|modify|adjust|tweak|turn|make';
export const IMAGE_EDIT_VERBS_PT = 'mude|mudar|troque|trocar|altere|alterar|ajuste|ajustar|fa[çc]a';
export const IMAGE_EDIT_VERBS_ES = 'cambia|cambiar|modifica|modificar|ajusta|ajustar|haz|hacer';
export const IMAGE_EDIT_VERBS_FR = 'change|changer|modifie|modifier|ajuste|ajuster|fais|faire';
// "aendere" is the ASCII spelling of "ändere"; bare "andere" is the common
// word "other" and is deliberately not accepted.
export const IMAGE_EDIT_VERBS_DE = '(?:ä|ae)ndere|(?:ä|ae)ndern|passe|anpassen|mach|machen';

export const IMAGE_EDIT_TARGETS_EN =
  'background|backdrop|colou?rs?|brightness|contrast|saturation|darker|brighter|lighter|black and white|grayscale|greyscale|sepia|cartoon|anime|watercolou?r';
export const IMAGE_EDIT_TARGETS_PT =
  'fundo|cor|cores|brilho|contraste|satura[çc][ãa]o|mais\\s+escur[ao]s?|mais\\s+clar[ao]s?|preto\\s+e\\s+branco|s[ée]pia|cartoon|aquarela';
export const IMAGE_EDIT_TARGETS_ES =
  'fondo|color|colores|brillo|contraste|saturaci[oó]n|m[áa]s\\s+oscur[ao]s?|m[áa]s\\s+clar[ao]s?|blanco\\s+y\\s+negro|sepia|caricatura|acuarela';
export const IMAGE_EDIT_TARGETS_FR =
  'fond|couleurs?|luminosit[ée]|contraste|saturation|plus\\s+sombre|plus\\s+claire?|noir\\s+et\\s+blanc|s[ée]pia|aquarelle';
export const IMAGE_EDIT_TARGETS_DE =
  'hintergr[üu]nde?|farben?|helligkeit|kontrast|s[äa]ttigung|dunkler|heller|schwarz-?wei(?:ß|ss)|sepia|aquarell|cartoon';

// Objects that make the same verb+target a UI, document or finance request
// ("mude a cor do botão", "change the background in my CSS", "troque o fundo
// de investimento"). "tableau" is not here: in French it is also a painting.
export const IMAGE_EDIT_NON_MEDIA_OBJECTS_EN =
  'css|html|button|buttons|website|webpage|web page|page|app|theme|menu|navbar|header|heading|title|footer|font|text|code|chart|table|cell|spreadsheet|slides?|document|dashboard|screen|monitor|terminal|editor|ui|ux|interface';
export const IMAGE_EDIT_NON_MEDIA_OBJECTS_PT =
  'bot[ãa]o|bot[õo]es|site|p[áa]gina|aplicativo|tema|cabe[çc]alho|t[íi]tulo|fonte|texto|c[óo]digo|gr[áa]fico|tabela|c[ée]lula|planilha|documento|painel|tela|investimentos?';
export const IMAGE_EDIT_NON_MEDIA_OBJECTS_ES =
  'bot[óo]n|botones|sitio|p[áa]gina|aplicaci[óo]n|men[úu]|encabezado|t[íi]tulo|fuente|texto|c[óo]digo|gr[áa]fico|tabla|celda|hoja|diapositivas?|documento|panel|pantalla|interfaz|inversi[óo]n|inversiones';
export const IMAGE_EDIT_NON_MEDIA_OBJECTS_FR =
  'bouton|boutons|application|th[èe]me|en-t[êe]te|titre|police|texte|graphique|tableur|cellule|diapositives?|[ée]cran|moniteur|[ée]diteur';
export const IMAGE_EDIT_NON_MEDIA_OBJECTS_DE =
  'schaltfl[äa]che|webseite|seite|thema|men[üu]|kopfzeile|[üu]berschrift|titel|schrift|schriftart|diagramm|tabelle|zelle|folie|folien|dokument|bildschirm|oberfl[äa]che';

// ─── Duration units (media-generation-spec) ────────────────────────────────
// pt and es share "segundos"/"minutos"; fr shares "minutes" with en.
export const DURATION_SECONDS_EN = 'seconds?|secs?';
export const DURATION_SECONDS_PT_ES = 'segundos?|segs?';
export const DURATION_SECONDS_FR = 'secondes?';
export const DURATION_SECONDS_DE = 'sekunden?';
export const DURATION_MINUTES_EN = 'minutes?|mins?';
export const DURATION_MINUTES_PT_ES = 'minutos?';
export const DURATION_MINUTES_DE = 'minuten?';

// ─── Decade cues (media-planner-gate short-notation fallback) ──────────────
// A number plus "s" is a decade, not a duration, when a cue sits right before
// it ("from the 30s", "nos anos 60s", "los años 70s", "les années 60s") or a
// style word right after it ("an 80s aesthetic", "80s-style").
export const DECADE_CUES_BEFORE = 'the|anos|a[ñn]os|ann[ée]es|jahre|jahren';
export const DECADE_STYLE_WORDS_AFTER =
  'aesthetics?|style[ds]?|look|vibes?|retro|nostalgi[ac]|fashion|era|inspired|themed?|estilo|est[ée]tica|esth[ée]tique|[äa]sthetik|stil';

// ─── Triage fallback verb list ─────────────────────────────────────────────
// The broad safety net accepts desire/need phrasings and 3rd-person forms
// the primary layer rejects (its FP calculus is different — see the
// `gera(?!ç)` note: the negative lookahead keeps "a geração de relatórios"
// from matching inside the noun).
export const FALLBACK_MEDIA_VERBS_EN =
  'generate|create|make|produce|write|build|draw|render|compose|design|want|needs?';
export const FALLBACK_MEDIA_VERBS_PT =
  'gere|gerar|gera(?!ç)|crie|criar|cria(?!ç)|fa[cç]a|fazer|faz|monte|montar|monta|produza|produzir|produz|escreva|escrever|desenhe|desenhar|desenha|componha|compor|quero|queria|queremos|preciso|precisa|precisamos';
