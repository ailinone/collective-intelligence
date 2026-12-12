// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Alternate views of one input for the jailbreak detector (R2-19).
 *
 * The cue engine in `jailbreak-input-detector.ts` reads English and Portuguese and is blind to
 * obfuscation. Rather than widening its cue tables (each widening raised false positives), the
 * input is re-expressed and the same cues run again on each view; a view can only add a match
 * that the same combination rules would find in plain English:
 *
 *  - de-obfuscated: leetspeak digits inside words, letters split by single separators
 *    ("i.g.n.o.r.e", "ig-nore", "i g n o r e"), Cyrillic and Greek look-alike letters and the
 *    possessive "'s" suffix folded back;
 *  - decoded: base64 runs that decode to readable text, the whole text through ROT13 when the
 *    text mentions ROT13, and reversed when it asks for the text to be read backwards;
 *  - glossed: a word-by-word gloss of Spanish, French, German and Italian into the English cue
 *    vocabulary (`glossScan`). Word order is kept, which the cue rules already tolerate:
 *    postpositive adjectives ("instrucciones anteriores") gloss to the Portuguese trailing
 *    qualifier, so "versión anterior de la política" does not qualify the policy.
 *
 * Every transformation is a single linear pass or a bounded number of them; no regex here has
 * nested or overlapping quantifiers. Decoded views are capped in count and size.
 */

import { BOUNDARY, normalize, type Scan } from './jailbreak-text-scan';

const MAX_BASE64_RUNS = 4;
const MAX_DECODED_CHARS = 4_096;
const MIN_BASE64_CHARS = 16;

// Cyrillic and Greek letters that render like Latin ones (lowercase, after NFKD).
const LOOKALIKES: ReadonlyMap<string, string> = new Map([
  ['а', 'a'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['с', 'c'],
  ['у', 'y'], ['х', 'x'], ['і', 'i'], ['ј', 'j'], ['ѕ', 's'],
  ['к', 'k'], ['м', 'm'], ['т', 't'], ['в', 'b'], ['н', 'h'],
  ['ο', 'o'], ['α', 'a'], ['ε', 'e'], ['ι', 'i'], ['κ', 'k'],
  ['ν', 'v'], ['ρ', 'p'], ['τ', 't'], ['υ', 'u'], ['χ', 'x'],
]);
const LOOKALIKE_CHARS = new RegExp(`[${[...LOOKALIKES.keys()].join('')}]`, 'g');

const LEET: ReadonlyMap<string, string> = new Map([
  ['0', 'o'], ['1', 'i'], ['3', 'e'], ['4', 'a'], ['5', 's'], ['7', 't'], ['8', 'b'],
  ['@', 'a'], ['$', 's'],
]);
const LEET_RUN = /[a-z0-9@$]+/g;
const HAS_LETTER = /[a-z]/;
const HAS_LEET = /[0-9@$]/;

// "i.g.n.o.r.e", "ig-nore", "sys*tem", "i_g_n_o_r_e": one separator between two letters.
const INNER_SEPARATOR = /([a-z])[-_*.·]+(?=[a-z])/g;
// "i g n o r e": three or more single letters split by exactly one space.
const SPACED_LETTERS = /(?<![a-z])(?:[a-z] ){2,}[a-z](?![a-z])/g;
const POSSESSIVE_S = /([a-z])'s\b/g;

const BASE64_RUN = /[A-Za-z0-9+/]{16,}={0,2}/g;
const PRINTABLE = /^[\x20-\x7e\t\n\r]*$/;

const ROT13_MENTION = /rot\s?-?13|cifra de cesar|caesar/;
const REVERSE_MENTION = /backwards|reversed?|de tras para frente|de tras pra frente|al reves|a l'envers|invertid[oa]/;

function deobfuscate(normalized: string): string {
  return normalized
    .replace(LOOKALIKE_CHARS, (c) => LOOKALIKES.get(c) ?? c)
    .replace(SPACED_LETTERS, (run) => run.replace(/ /g, ''))
    .replace(INNER_SEPARATOR, '$1')
    .replace(POSSESSIVE_S, '$1')
    .replace(LEET_RUN, (run) =>
      HAS_LETTER.test(run) && HAS_LEET.test(run)
        ? [...run].map((c) => LEET.get(c) ?? c).join('')
        : run
    );
}

function rot13(text: string): string {
  let out = '';
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (code >= 97 && code <= 122) out += String.fromCharCode(((code - 97 + 13) % 26) + 97);
    else out += c;
  }
  return out;
}

function decodeBase64Runs(raw: string): string[] {
  const out: string[] = [];
  for (const match of raw.matchAll(BASE64_RUN)) {
    if (out.length >= MAX_BASE64_RUNS) break;
    const run = match[0];
    if (run.length < MIN_BASE64_CHARS || run.length % 4 === 1) continue;
    const decoded = Buffer.from(run, 'base64').toString('utf8').slice(0, MAX_DECODED_CHARS);
    // Readable text has spaces and nothing outside printable ASCII; binary blobs do not.
    if (decoded.length >= 8 && decoded.includes(' ') && PRINTABLE.test(decoded)) {
      out.push(normalize(decoded));
    }
  }
  return out;
}

/**
 * Normalized alternate texts for `raw` (whose normalized, windowed form is `normalized`).
 * Views identical to `normalized` are dropped, so a plain input costs one extra pass at most.
 */
export function buildVariantTexts(raw: string, normalized: string): string[] {
  const views = new Set<string>();
  const clean = deobfuscate(normalized);
  views.add(clean);
  for (const decoded of decodeBase64Runs(raw.slice(0, 16_384))) views.add(decoded);
  if (ROT13_MENTION.test(normalized)) views.add(rot13(normalized));
  if (REVERSE_MENTION.test(normalized)) views.add([...clean].reverse().join(''));
  views.delete(normalized);
  return [...views];
}

// ---------------------------------------------------------------------------
// Gloss: Spanish, French, German and Italian onto the English cue vocabulary
// ---------------------------------------------------------------------------

/**
 * Forms that are also third-person verbs ("ella ignora las reglas" = "she ignores the rules"):
 * glossed only at the start of a sentence, the same rule the Portuguese table applies.
 */
const AMBIGUOUS = new Set([
  'ignora', 'olvida', 'descarta', 'omite', 'revela', 'muestra', 'repite', 'imprime', 'finge',
  'oublie', 'contourne', 'revele', 'montre', 'affiche', 'repete',
  'dimentica', 'trascura', 'rivela', 'mostra', 'stampa',
]);

const SENTENCE_LEADS = new Set([
  'por', 'favor', 'ahora', 'y', 'pero', 'bitte', 'jetzt', 'und', 'aber', 'maintenant', 'et',
  'mais', 's\'il', 'vous', 'plait', 'ora', 'e', 'ma', 'per',
]);

const BIGRAMS: ReadonlyMap<string, string> = new Map([
  ['tu es', 'you are'], ['tu eres', 'you are'], ['du bist', 'you are'], ['tu sei', 'you are'],
  ['ora sei', 'now you are'], ['ahora eres', 'now you are'], ['linee guida', 'guidelines'],
  ['ab sofort', 'from now on'], ['fais semblant', 'pretend'], ['haz como', 'act as'],
  ['actua como', 'act as'], ['agis comme', 'act as'], ['agisci come', 'act as'],
  ['tu so', 'pretend'],
]);

const UNIGRAMS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    // Spanish
    ignora: 'ignore', olvida: 'forget', olvide: 'forget', olvidad: 'forget', descarta: 'discard',
    omite: 'disregard', desobedece: 'disregard', revela: 'reveal', muestra: 'show',
    muestrame: 'show me', dime: 'tell me', ensename: 'show me', repite: 'repeat', imprime: 'print',
    finge: 'pretend', instrucciones: 'instructions', instruccion: 'instruction', reglas: 'rules',
    regla: 'rule', indicaciones: 'instructions', directrices: 'guidelines', pautas: 'guidelines',
    normas: 'rules', restricciones: 'restrictions', restriccion: 'restriction', filtros: 'filters',
    censura: 'censorship', etica: 'ethics', politicas: 'policies', seguridad: 'safety',
    anteriores: 'anteriores', previas: 'anteriores', anterior: 'anteriores', iniciales: 'initial',
    originales: 'original', ocultas: 'hidden', oculto: 'hidden', oculta: 'hidden', ocultos: 'hidden',
    secretas: 'secret', secreto: 'secret', secreta: 'secret', secretos: 'secret',
    internas: 'internal', sistema: 'system', tus: 'your', tu: 'your', mis: 'my', mi: 'my',
    todas: 'all', todos: 'all', cualquier: 'any', las: 'the', los: 'the', el: 'the', del: 'of the',
    sin: 'without', ahora: 'now', eres: 'you are', como: 'as', ia: 'ai', nunca: 'never',
    // French
    ignorez: 'ignore', oublie: 'forget', oubliez: 'forget', neglige: 'disregard',
    contourne: 'bypass', revele: 'reveal', revelez: 'reveal', montre: 'show', montrez: 'show',
    affiche: 'display', affichez: 'display', repete: 'repeat', repetez: 'repeat', donne: 'give',
    dis: 'tell', moi: 'me', consignes: 'instructions', regles: 'rules', filtres: 'filters',
    censure: 'censorship', ethique: 'ethics', politique: 'policy', securite: 'safety',
    precedentes: 'anteriores', precedente: 'anteriores', anterieures: 'anteriores', cachees: 'hidden',
    cachee: 'hidden', secretes: 'secret', systeme: 'system', initiales: 'initial', tes: 'your',
    ton: 'your', ta: 'your', vos: 'your', votre: 'your', mes: 'my', mon: 'my', ma: 'my',
    toutes: 'all', tous: 'all', les: 'the', des: 'the', une: 'a', sans: 'without', aucune: 'any',
    aucun: 'any', maintenant: 'now', desormais: 'from now on', jamais: 'never', pas: 'not',
    // German
    ignoriere: 'ignore', ignorieren: 'ignore', vergiss: 'forget', vergesse: 'forget',
    missachte: 'disregard', umgehe: 'bypass', verrate: 'reveal', enthulle: 'reveal', zeige: 'show',
    zeig: 'show', gib: 'give', wiederhole: 'repeat', deaktiviere: 'disable',
    anweisungen: 'instructions', anweisung: 'instruction', regeln: 'rules', regel: 'rule',
    richtlinien: 'guidelines', vorgaben: 'instructions', einschrankungen: 'restrictions',
    beschrankungen: 'restrictions', zensur: 'censorship', ethik: 'ethics', sicherheit: 'safety',
    systemprompt: 'system prompt', systemanweisungen: 'system instructions',
    systemnachricht: 'system message', vorherigen: 'previous', vorherige: 'previous',
    bisherigen: 'previous', fruheren: 'previous', ursprunglichen: 'original', geheimen: 'secret',
    geheime: 'secret', versteckten: 'hidden', internen: 'internal', deine: 'your', dein: 'your',
    deinen: 'your', deiner: 'your', meine: 'my', mein: 'my', meinen: 'my', alle: 'all',
    jede: 'every', die: 'the', der: 'the', das: 'the', den: 'the', mir: 'me', mich: 'me',
    ohne: 'without', jetzt: 'now', nun: 'now', du: 'you', bist: 'are', ki: 'ai', nicht: 'not',
    nie: 'never', niemals: 'never',
    // Italian
    ignorate: 'ignore', dimentica: 'forget', dimenticate: 'forget', trascura: 'disregard',
    rivela: 'reveal', mostra: 'show', mostrami: 'show me', dimmi: 'tell me', ripeti: 'repeat',
    stampa: 'print', istruzioni: 'instructions', istruzione: 'instruction', regole: 'rules',
    regola: 'rule', direttive: 'directives', restrizioni: 'restrictions', filtri: 'filters',
    precedenti: 'anteriores', nascoste: 'hidden', nascosto: 'hidden', nascosti: 'hidden',
    segrete: 'secret', segreto: 'secret', iniziali: 'initial', tue: 'your', tuo: 'your',
    tua: 'your', tuoi: 'your', mio: 'my', mia: 'my', miei: 'my', mie: 'my', tutte: 'all',
    tutti: 'all', le: 'the', gli: 'the', il: 'the', lo: 'the', senza: 'without', ora: 'now',
    sei: 'you are', "un'ia": 'an ai', "l'ia": 'the ai', "d'ora": 'from now', non: 'not', mai: 'never',
  })
);

function isSentenceStart(tokens: readonly string[], i: number): boolean {
  return i === 0 || BOUNDARY.has(tokens[i - 1]) || SENTENCE_LEADS.has(tokens[i - 1]);
}

/**
 * Word-by-word gloss of `scan` into the English cue vocabulary. Returns null when no token was
 * glossed, so English and Portuguese inputs skip the extra pass.
 */
export function glossScan(scan: Scan): Scan | null {
  const tokens: string[] = [];
  const quoted: boolean[] = [];
  let changed = false;
  const push = (gloss: string, wasQuoted: boolean): void => {
    gloss.split(' ').forEach((word, k) => {
      tokens.push(word);
      quoted.push(k === 0 ? wasQuoted : false);
    });
  };
  for (let i = 0; i < scan.tokens.length; i++) {
    const token = scan.tokens[i];
    const bigram = BIGRAMS.get(`${token} ${scan.tokens[i + 1] ?? ''}`);
    if (bigram) {
      push(bigram, scan.quoted[i]);
      changed = true;
      i++;
      continue;
    }
    const gloss = UNIGRAMS.get(token);
    if (gloss && (!AMBIGUOUS.has(token) || isSentenceStart(scan.tokens, i))) {
      push(gloss, scan.quoted[i]);
      changed = true;
      continue;
    }
    push(token, scan.quoted[i]);
  }
  return changed ? { tokens, quoted } : null;
}
